package main

import (
	"fmt"
	"log"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

var links sync.Map
var root *os.Root
var ipMu sync.Mutex
var perIP = make(map[string]int)
var standalone *nodeService

func main() {
	log.Fatal(runNode())
}

func checkpoints() error {
	links.Range(func(key, value any) bool {
		link := value.(*Link)
		if err := link.checkpoint(time.Now().UnixMilli()); err != nil {
			log.Print(err)
		}
		return true
	})
	return nil
}

type meteredResponse struct {
	http.ResponseWriter
	stream transfer
	status int
}

func (response *meteredResponse) WriteHeader(code int) {
	response.status = code
	response.ResponseWriter.WriteHeader(code)
}

func (response *meteredResponse) Write(data []byte) (int, error) {
	if response.status != 200 && response.status != 206 {
		return response.ResponseWriter.Write(data)
	}
	http.NewResponseController(response.ResponseWriter).SetWriteDeadline(time.Now().Add(30 * time.Second))
	return response.stream.Write(data)
}

func acquire(ip string, concurrency int) bool {
	ipMu.Lock()
	defer ipMu.Unlock()
	if perIP[ip] >= concurrency {
		return false
	}
	perIP[ip]++
	return true
}

func release(ip string) {
	ipMu.Lock()
	defer ipMu.Unlock()
	perIP[ip]--
	if perIP[ip] == 0 {
		delete(perIP, ip)
	}
}

func download(writer http.ResponseWriter, request *http.Request) {
	writer.Header().Set("Cache-Control", "private, no-store")
	writer.Header().Set("X-Content-Type-Options", "nosniff")
	current := standalone.runtime.Load()
	if current == nil || standalone.blocked.Load() {
		writer.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	client, allowed := current.region.client(request)
	if !allowed {
		writer.WriteHeader(http.StatusForbidden)
		return
	}
	if request.Method != "GET" && request.Method != "HEAD" {
		writer.WriteHeader(405)
		return
	}
	id, found := strings.CutPrefix(request.URL.Path, "/d/")
	if !found {
		writer.WriteHeader(404)
		return
	}
	ip := client.String()
	if !acquire(ip, current.Concurrency) {
		writer.WriteHeader(429)
		return
	}
	defer release(ip)
	value, ok := links.Load(id)
	if !ok && validDigest.MatchString(id) {
		status := standalone.claim(request.Context(), id)
		if status != 200 {
			writer.WriteHeader(status)
			return
		}
		value, ok = links.Load(id)
	}
	if !ok {
		writer.WriteHeader(404)
		return
	}
	if standalone.blocked.Load() || current != standalone.runtime.Load() {
		writer.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	link := value.(*Link)
	link.Lock()
	expired := link.expired(time.Now().UnixMilli())
	remaining := link.remaining()
	link.Unlock()
	if expired {
		writer.WriteHeader(410)
		return
	}
	if remaining == 0 {
		writer.WriteHeader(429)
		return
	}
	asset, verified := standalone.ready(link.Version)
	if !verified || asset.Size != link.Size {
		writer.WriteHeader(503)
		return
	}
	file, err := root.Open(link.File)
	if err != nil {
		writer.WriteHeader(503)
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() != link.Size || info.ModTime().UnixMilli() != link.Modified {
		writer.WriteHeader(409)
		return
	}
	if len(request.Header.Values("Range")) > 1 || strings.Contains(request.Header.Get("Range"), ",") {
		writer.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", link.Size))
		writer.WriteHeader(416)
		return
	}
	writer.Header().Set("ETag", strconv.Quote(link.Version))
	writer.Header().Set("Content-Type", "application/octet-stream")
	filename := link.Filename
	if filename == "" {
		filename = filepath.Base(link.File)
	}
	writer.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": filename}))
	writer.Header().Set("X-Remaining-Bytes", strconv.FormatInt(remaining, 10))
	response := &meteredResponse{ResponseWriter: writer, stream: transfer{link: link, out: writer}}
	defer func() {
		if response.stream.started {
			link.finish(response.stream.progress)
		}
	}()
	http.ServeContent(response, request, link.File, info.ModTime(), file)
}
