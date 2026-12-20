package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestStoreRecovery(t *testing.T) {
	path := filepath.Join(t.TempDir(), "node.sqlite")
	store, err := openNodeStore(path, "east")
	if err != nil {
		t.Fatal(err)
	}
	if other, err := openNodeStore(path, "east"); err == nil {
		other.db.Close()
		t.Fatal("two simultaneous writers")
	}
	id := strings.Repeat("a", 64)
	defer links.Delete(id)
	item := grant{id, strings.Repeat("b", 64), "app.exe", 100, time.Now().Add(time.Minute).UnixMilli()}
	if err := store.accept(item, 100); err != nil {
		t.Fatal(err)
	}
	value, _ := links.Load(id)
	link := value.(*Link)
	if _, err := link.reserve(10, true); err != nil {
		t.Fatal(err)
	}
	store.db.Close()
	links.Delete(id)
	if other, err := openNodeStore(path, "west"); err == nil {
		other.db.Close()
		t.Fatal("database reused with another identity")
	}
	store, err = openNodeStore(path, "east")
	if err != nil {
		t.Fatal(err)
	}
	defer store.db.Close()
	value, _ = links.Load(id)
	link = value.(*Link)
	if link.Lost != 300 || link.remaining() != 0 {
		t.Fatal("crash reservation refunded")
	}
	if err := link.checkpoint(time.Now().UnixMilli()); err != nil {
		t.Fatal(err)
	}
	batch, err := store.pending()
	if err != nil || len(batch) != 1 || batch[0].Reason != "exhausted" {
		t.Fatal(batch, err)
	}
}

type githubFixture func(*http.Request) (*http.Response, error)

func (handler githubFixture) RoundTrip(request *http.Request) (*http.Response, error) {
	return handler(request)
}

func TestNodeSync(t *testing.T) {
	dir := t.TempDir()
	node := &nodeService{packages: dir, files: make(map[string]asset)}
	source := "https://github.com/owner/client/releases/download/v1/client.exe"
	hash := sha256.Sum256([]byte("package"))
	digest := hex.EncodeToString(hash[:])
	body := "corrupt"
	transport := githubClient.Transport
	defer func() { githubClient.Transport = transport }()
	githubClient.Transport = githubFixture(func(request *http.Request) (*http.Response, error) {
		if request.URL.String() != source || request.Header.Get("Authorization") != "" {
			t.Fatal("unexpected asset request")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
	})
	if err := node.syncAsset(digest, source); err == nil {
		t.Fatal("accepted unverified package")
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 0 {
		t.Fatal(files, err)
	}
	body = "package"
	if err := node.syncAsset(digest, source); err != nil {
		t.Fatal(err)
	}
	if file, ok := node.ready(digest); !ok || file.Size != 7 {
		t.Fatal("verified package not available")
	}
	if err := os.Truncate(filepath.Join(dir, digest+".bin"), 1); err != nil {
		t.Fatal(err)
	}
	if _, ok := node.ready(digest); ok {
		t.Fatal("modified package remains available")
	}
}

func TestCloudNode(t *testing.T) {
	center := os.Getenv("TEST_CENTER")
	if center == "" {
		t.Skip("run cloud-smoke.cjs for local workerd integration")
	}
	dir := t.TempDir()
	store, err := openNodeStore(filepath.Join(dir, "node.sqlite"), "east")
	if err != nil {
		t.Fatal(err)
	}
	defer store.db.Close()
	node := &nodeService{nodeStore: store, center: center, client: &http.Client{Timeout: 10 * time.Second},
		id: "east", token: os.Getenv("TEST_TOKEN"), packages: dir, files: make(map[string]asset), confirmed: []string{}}
	if err := node.call(context.Background(), "register", struct{}{}, nil); err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256([]byte("package"))
	digest := hex.EncodeToString(hash[:])
	if err := os.WriteFile(filepath.Join(dir, digest+".bin"), []byte("package"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := node.syncFiles(); err != nil {
		t.Fatal(err)
	}
	if err := node.heartbeat(); err != nil {
		t.Fatal(err)
	}
	request, err := http.NewRequest("POST", center+"/api/public/issue?os=windows&arch=x64&version=1.0.0",
		strings.NewReader(`{"method":"turnstile","token":"east-test","node":"east"}`))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("CF-Connecting-IP", "192.0.2.1")
	request.Header.Set("Content-Type", "application/json")
	response, err := node.client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var issued struct{ URL, Error string }
	if err := json.NewDecoder(response.Body).Decode(&issued); err != nil || response.StatusCode != 200 {
		t.Fatal(response.Status, issued.Error, err)
	}
	target, err := url.Parse(issued.URL)
	if err != nil || target.Host != "east.example.org" {
		t.Fatal(issued)
	}
	root, err = os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	standalone = node
	defer func() { standalone = nil }()
	server := httptest.NewServer(http.HandlerFunc(download))
	defer server.Close()
	for index := 0; index < 4; index++ {
		result, err := node.client.Get(server.URL + target.Path)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := io.ReadAll(result.Body)
		result.Body.Close()
		if err != nil || (index < 3 && (result.StatusCode != 200 || string(raw) != "package")) ||
			(index == 3 && result.StatusCode != 410) {
			t.Fatal(result.Status, string(raw), err)
		}
	}
	if err := node.report(); err != nil {
		t.Fatal(err)
	}
	if batch, err := node.pending(); err != nil || len(batch) != 0 {
		t.Fatal(batch, err)
	}
}
