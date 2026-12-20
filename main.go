package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"log"
	"mime"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type command struct {
	Snapshot
	Op       string
	File     string
	Version  string
	Size     int64
	Modified int64
	Seq      uint64
	OK       bool
}

var links sync.Map
var receipts sync.Map
var serial atomic.Uint64
var output = json.NewEncoder(os.Stdout)
var root *os.Root
var concurrency int
var region regionPolicy
var ipMu sync.Mutex
var perIP = make(map[string]int)
var standalone *nodeService

func save(state Snapshot) error {
	seq := serial.Add(1)
	receipt := make(chan bool, 1)
	receipts.Store(seq, receipt)
	defer receipts.Delete(seq)
	err := send(map[string]any{"op": "save", "seq": seq, "state": state})
	if err != nil {
		return err
	}
	select {
	case ok := <-receipt:
		if ok {
			return nil
		}
	case <-time.After(10 * time.Second):
	}
	return fmt.Errorf("checkpoint failed")
}

var outputMu sync.Mutex

func send(message any) error {
	outputMu.Lock()
	defer outputMu.Unlock()
	return output.Encode(message)
}

func setting(key string) int {
	value, err := strconv.Atoi(os.Getenv(key))
	if err != nil {
		log.Fatal(err)
	}
	return value
}

func main() {
	if os.Getenv("NODE_SIMULATION") != "1" {
		log.Fatal(runNode())
	}
	var err error
	root, err = os.OpenRoot(os.Getenv("PACKAGES"))
	if err != nil {
		log.Fatal(err)
	}
	concurrency = setting("IP_CONCURRENCY")
	region = configuredRegion()
	idle := int64(setting("IDLE_MS"))
	listener, err := net.Listen("tcp4", "127.0.0.1:"+os.Getenv("NODE_PORT"))
	if err != nil {
		log.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(download), ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16384}
	go func() { log.Fatal(server.Serve(listener)) }()
	go checkpoints(time.Duration(setting("INTERVAL_MS")) * time.Millisecond)
	send(map[string]string{"op": "ready"})
	input := bufio.NewScanner(os.Stdin)
	for input.Scan() {
		var msg command
		if err := json.Unmarshal(input.Bytes(), &msg); err != nil {
			log.Fatal(err)
		}
		switch msg.Op {
		case "add":
			link := &Link{Snapshot: msg.Snapshot, File: msg.File, Version: msg.Version, Modified: msg.Modified, Size: msg.Size, idle: idle, save: save}
			links.LoadOrStore(link.ID, link)
			send(map[string]any{"op": "added", "id": link.ID})
		case "drop":
			links.Delete(msg.ID)
		case "inspect":
			go inspect(msg.ID)
		case "ack":
			if pending, ok := receipts.Load(msg.Seq); ok {
				pending.(chan bool) <- msg.OK
			}
		case "stats":
			var mem runtime.MemStats
			runtime.ReadMemStats(&mem)
			send(map[string]any{"op": "stats", "heap": mem.HeapAlloc, "sys": mem.Sys, "routines": runtime.NumGoroutine()})
		}
	}
}

func checkpoints(interval time.Duration) {
	for range time.Tick(interval) {
		links.Range(func(key, value any) bool {
			link := value.(*Link)
			if err := link.checkpoint(time.Now().UnixMilli()); err != nil {
				log.Print(err)
			}
			return true
		})
	}
}

func inspect(id string) {
	var remaining int64
	if value, ok := links.Load(id); ok {
		link := value.(*Link)
		link.Lock()
		if !link.expired(time.Now().UnixMilli()) {
			remaining = link.remaining()
		}
		link.Unlock()
	}
	send(map[string]any{"op": "remaining", "id": id, "remaining": remaining})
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

func acquire(ip string) bool {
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
	client, allowed := region.client(request)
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
	if concurrency > 0 && (request.Method == "GET" || standalone != nil) {
		ip := client.String()
		if !acquire(ip) {
			writer.WriteHeader(429)
			return
		}
		defer release(ip)
	}
	value, ok := links.Load(id)
	if !ok && standalone != nil && validDigest.MatchString(id) {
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
	if standalone != nil {
		asset, verified := standalone.ready(link.Version)
		if !verified || asset.Size != link.Size {
			writer.WriteHeader(503)
			return
		}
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
