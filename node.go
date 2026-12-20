package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/joho/godotenv"
)

var validDigest = regexp.MustCompile(`^[0-9a-f]{64}$`)

type nodeService struct {
	*nodeStore
	center     string
	id         string
	token      string
	client     *http.Client
	packages   string
	filesMu    sync.RWMutex
	files      map[string]asset
	confirmed  []string
	runtime    atomic.Pointer[runtimeState]
	blocked    atomic.Bool
	applyError string
	syncFailed atomic.Bool
	wake       [3]chan struct{}
}

func runNode() error {
	values, err := godotenv.Read(".env")
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.New("cannot load .env")
	}
	option := func(key string) string {
		if value, ok := os.LookupEnv(key); ok {
			return value
		}
		return values[key]
	}
	center := strings.TrimSuffix(option("CENTER_URL"), "/")
	endpoint, err := url.Parse(center)
	if err != nil || endpoint.Scheme != "https" || endpoint.Hostname() == "" || endpoint.User != nil ||
		endpoint.Path != "" || endpoint.RawQuery != "" || endpoint.Fragment != "" {
		return errors.New("CENTER_URL requires an HTTPS origin")
	}
	token := option("NODE_REGISTER_TOKEN")
	if len(token) < 32 || token == "replace-with-generated-node-secret" {
		return errors.New("invalid NODE_REGISTER_TOKEN")
	}
	packages, data := "packages", "data"
	for _, dir := range []string{packages, data} {
		if err = os.MkdirAll(dir, 0700); err != nil {
			return err
		}
	}
	root, err = os.OpenRoot(packages)
	if err != nil {
		return err
	}
	defer root.Close()
	store, err := openNodeStore(filepath.Join(data, "node.sqlite"), center+"/")
	if err != nil {
		return err
	}
	defer store.db.Close()
	standalone = &nodeService{
		nodeStore: store, center: center, token: token, packages: packages,
		files: make(map[string]asset), confirmed: []string{},
		client: &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}},
	}
	var listener net.Listener
	var files []manifestFile
	for {
		files, err = standalone.bootstrap()
		if err == nil {
			listener, err = net.Listen("tcp", standalone.runtime.Load().Listen)
			if err == nil {
				break
			}
			standalone.notifyFailure("listen")
			standalone.runtime.Store(nil)
		}
		log.Printf("bootstrap: %v; retry in 10s", err)
		time.Sleep(10 * time.Second)
	}
	for index := range standalone.wake {
		standalone.wake[index] = make(chan struct{}, 1)
	}
	record := func(state *runtimeState) int { return state.Record }
	go standalone.repeat(0, record, checkpoints)
	go standalone.repeat(1, record, standalone.report)
	go func() {
		links.Range(func(key, value any) bool {
			link := value.(*Link)
			if err := standalone.syncAsset(link.Version, ""); err != nil {
				log.Printf("restore package %s: %v", link.Version, err)
			}
			return true
		})
		standalone.syncManifest(files)
		standalone.repeat(2, func(state *runtimeState) int { return state.Sync }, standalone.syncFiles)
	}()
	go func() {
		for {
			if err := standalone.heartbeat(); err != nil {
				log.Print(err)
			}
			time.Sleep(time.Duration(standalone.runtime.Load().Heartbeat) * time.Second)
		}
	}()
	server := &http.Server{Handler: http.HandlerFunc(download), ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16384}
	log.Printf("node %s listening on %s", standalone.id, listener.Addr())
	return server.Serve(listener)
}

type centerError struct {
	op     string
	status int
}

func (failure centerError) Error() string {
	return fmt.Sprintf("center %s: HTTP %d", failure.op, failure.status)
}

func (node *nodeService) call(ctx context.Context, op string, body, output any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, "POST", node.center+"/api/node/"+op, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+node.token)
	if node.id != "" {
		request.Header.Set("X-Node-ID", node.id)
	}
	request.Header.Set("X-Node-Instance", node.instance)
	request.Header.Set("Content-Type", "application/json")
	response, err := node.client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		return centerError{op, response.StatusCode}
	}
	if output == nil {
		output = new(any)
	}
	return json.NewDecoder(io.LimitReader(response.Body, 24<<20)).Decode(output)
}

func (node *nodeService) install(item grant) error {
	file, ok := node.ready(item.SHA256)
	if !ok && validDigest.MatchString(item.SHA256) && item.Deadline > time.Now().UnixMilli() {
		if err := node.syncAsset(item.SHA256, ""); err == nil {
			file, ok = node.ready(item.SHA256)
		}
	}
	if !ok || file.Size != item.Size {
		if item.Deadline > time.Now().UnixMilli() {
			return errors.New("package not ready")
		}
		return node.accept(item, 0)
	}
	return node.accept(item, file.Modified)
}

func (node *nodeService) claim(ctx context.Context, id string) int {
	var item grant
	err := node.call(ctx, "claim", map[string]string{"id": id}, &item)
	if err != nil {
		var failure centerError
		if errors.As(err, &failure) && failure.status == 404 {
			return 404
		}
		return 503
	}
	if item.ID != id || node.install(item) != nil {
		return 503
	}
	return 200
}

func (node *nodeService) heartbeat() error {
	changed, err := node.exchange(true)
	if err == nil && changed {
		_, err = node.exchange(false)
	}
	return err
}

func (node *nodeService) exchange(apply bool) (bool, error) {
	node.filesMu.RLock()
	files := make([]asset, 0, len(node.files))
	for _, file := range node.files {
		if file.current(node.packages) {
			files = append(files, file)
		}
	}
	node.filesMu.RUnlock()
	var result struct {
		Grants []grant
		Config *runtimeConfig
	}
	current := node.runtime.Load()
	status := node.applyError
	if status == "" && node.syncFailed.Load() {
		status = "sync"
	}
	err := node.call(context.Background(), "heartbeat", map[string]any{"files": files, "confirmed": node.confirmed,
		"applied": current.Version, "restart": current.restart, "error": status}, &result)
	if err != nil {
		return false, err
	}
	node.confirmed = []string{}
	if apply && result.Config != nil {
		if err := node.apply(*result.Config); err != nil {
			node.blocked.Store(true)
			node.applyError = err.Error()
			log.Print(err)
		}
	}
	for _, item := range result.Grants {
		if err := node.install(item); err != nil {
			log.Print(err)
			continue
		}
		node.confirmed = append(node.confirmed, item.ID)
	}
	return result.Config != nil, nil
}

func (node *nodeService) report() error {
	batch, err := node.pending()
	if err != nil {
		return err
	}
	for _, state := range batch {
		var result struct{ ID string }
		if err := node.call(context.Background(), "settle", state, &result); err != nil {
			log.Print(err)
			continue
		}
		if result.ID != state.ID {
			return errors.New("invalid settlement acknowledgement")
		}
		if _, err := node.db.Exec("UPDATE links SET ack=1 WHERE id=? AND ended>0", state.ID); err != nil {
			return err
		}
		links.Delete(state.ID)
	}
	return nil
}
