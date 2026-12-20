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
	"time"

	"github.com/joho/godotenv"
)

var validDigest = regexp.MustCompile(`^[0-9a-f]{64}$`)

type nodeService struct {
	*nodeStore
	center    string
	id        string
	token     string
	client    *http.Client
	packages  string
	filesMu   sync.RWMutex
	files     map[string]asset
	confirmed []string
}

func option(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func interval(key, fallback string) time.Duration {
	duration, err := time.ParseDuration(option(key, fallback))
	if err != nil || duration < 100*time.Millisecond {
		log.Fatalf("invalid %s", key)
	}
	return duration
}

func runNode() error {
	if err := godotenv.Load(".node.env"); err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.New("cannot load .node.env")
	}
	center := strings.TrimSuffix(os.Getenv("CENTER_URL"), "/")
	endpoint, err := url.Parse(center)
	if err != nil || endpoint.Scheme != "https" || endpoint.Hostname() == "" || endpoint.User != nil ||
		endpoint.Path != "" || endpoint.RawQuery != "" || endpoint.Fragment != "" {
		return errors.New("CENTER_URL requires an HTTPS origin")
	}
	id, token := os.Getenv("NODE_ID"), os.Getenv("NODE_REGISTER_TOKEN")
	if !regexp.MustCompile(`^[a-z][a-z0-9_-]{0,63}$`).MatchString(id) || len(token) < 32 {
		return errors.New("invalid NODE_ID or NODE_REGISTER_TOKEN")
	}
	if os.Getenv("LOCAL_COUNTRY") != "" {
		return errors.New("LOCAL_COUNTRY is only for simulation")
	}
	region = configuredRegion()
	if region.restricted && len(region.ranges) == 0 {
		return errors.New("NODE_CN_ONLY requires NODE_COUNTRY_DB")
	}
	concurrency = 8
	if os.Getenv("IP_CONCURRENCY") != "" {
		concurrency = setting("IP_CONCURRENCY")
		if concurrency < 0 {
			return errors.New("negative IP_CONCURRENCY")
		}
	}
	heartbeat := interval("HEARTBEAT_INTERVAL", "30s")
	syncEvery := interval("SYNC_INTERVAL", "60s")
	record := interval("RECORD_INTERVAL", "1s")
	packages, data := option("PACKAGES", "packages"), option("NODE_DATA", "data")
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
	store, err := openNodeStore(filepath.Join(data, "node.sqlite"), center+"/"+id)
	if err != nil {
		return err
	}
	defer store.db.Close()
	standalone = &nodeService{
		nodeStore: store, center: center, id: id, token: token, packages: packages,
		files: make(map[string]asset), confirmed: []string{},
		client: &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}},
	}
	listener, err := net.Listen("tcp", option("NODE_LISTEN", "127.0.0.1:8801"))
	if err != nil {
		return err
	}
	go checkpoints(record)
	go func() {
		links.Range(func(key, value any) bool {
			link := value.(*Link)
			if err := standalone.syncAsset(link.Version, ""); err != nil {
				log.Printf("restore package %s: %v", link.Version, err)
			}
			return true
		})
		for {
			err := standalone.call(context.Background(), "register", struct{}{}, nil)
			if err == nil {
				break
			}
			log.Print(err)
			time.Sleep(heartbeat)
		}
		log.Printf("node %s registered", id)
		go repeat(syncEvery, standalone.syncFiles)
		go repeat(record, standalone.report)
		repeat(heartbeat, standalone.heartbeat)
	}()
	server := &http.Server{Handler: http.HandlerFunc(download), ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16384}
	log.Printf("node %s listening on %s", id, listener.Addr())
	return server.Serve(listener)
}

func repeat(period time.Duration, action func() error) {
	for {
		if err := action(); err != nil {
			log.Print(err)
		}
		time.Sleep(period)
	}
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
	request.Header.Set("X-Node-ID", node.id)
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
	node.filesMu.RLock()
	files := make([]asset, 0, len(node.files))
	for _, file := range node.files {
		if file.current(node.packages) {
			files = append(files, file)
		}
	}
	node.filesMu.RUnlock()
	var result struct{ Grants []grant }
	err := node.call(context.Background(), "heartbeat", map[string]any{"files": files, "confirmed": node.confirmed}, &result)
	if err != nil {
		return err
	}
	node.confirmed = []string{}
	for _, item := range result.Grants {
		if err := node.install(item); err != nil {
			log.Print(err)
			continue
		}
		node.confirmed = append(node.confirmed, item.ID)
	}
	return nil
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
