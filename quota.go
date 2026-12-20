package main

import (
	"errors"
	"io"
	"sync"
	"time"
)

const window int64 = 4 << 20
const chunk = 256 << 10

var errQuota = errors.New("download quota exhausted")

type Snapshot struct {
	ID       string `json:"id"`
	Used     int64  `json:"used"`
	Lost     int64  `json:"lost"`
	Ceiling  int64  `json:"ceiling"`
	Deadline int64  `json:"deadline"`
	Ended    int64  `json:"ended"`
	Reason   string `json:"reason"`
}

type Link struct {
	sync.Mutex
	Snapshot
	File     string
	Filename string
	Version  string
	Modified int64
	Size     int64
	idle     int64
	held     int64
	active   int
	dirty    bool
	save     func(Snapshot) error
}

func (link *Link) persist() error {
	if err := link.save(link.Snapshot); err != nil {
		return err
	}
	link.dirty = false
	return nil
}

func (link *Link) remaining() int64 { return 3*link.Size - link.Used - link.Lost - link.held }

func (link *Link) expired(now int64) bool {
	return link.Reason != "" || (link.active == 0 && now >= link.Deadline) || link.Used+link.Lost >= 3*link.Size
}

func (link *Link) checkpoint(now int64) error {
	link.Lock()
	defer link.Unlock()
	if link.active == 0 && link.Reason == "" && link.expired(now) {
		link.Ended = now
		switch {
		case link.remaining() == 0:
			link.Reason = "exhausted"
		case link.Used+link.Lost == 0:
			link.Reason = "unused"
		default:
			link.Reason = "idle"
		}
		link.dirty = true
	}
	if link.dirty {
		if link.active == 0 {
			link.Ceiling = link.Used + link.Lost
		}
		return link.persist()
	}
	return nil
}

func (link *Link) reserve(request int64, first bool) (int64, error) {
	link.Lock()
	defer link.Unlock()
	if link.expired(time.Now().UnixMilli()) || link.remaining() <= 0 {
		return 0, errQuota
	}
	amount := min(request, link.remaining(), window-link.held)
	if amount <= 0 {
		return 0, errQuota
	}
	total := link.Used + link.Lost + link.held
	if total+amount > link.Ceiling {
		previous := link.Ceiling
		link.Ceiling = min(link.Used+link.Lost+window, 3*link.Size)
		if err := link.persist(); err != nil {
			link.Ceiling = previous
			return 0, err
		}
	}
	if first {
		link.active++
	}
	link.held += amount
	return amount, nil
}

func (link *Link) finish(progress bool) {
	link.Lock()
	link.active--
	if progress {
		link.Deadline = time.Now().UnixMilli() + link.idle
		link.dirty = true
	}
	last := link.active == 0
	link.Unlock()
	if last {
		_ = link.checkpoint(time.Now().UnixMilli())
	}
}

type transfer struct {
	link     *Link
	out      io.Writer
	started  bool
	progress bool
	failed   error
}

func (stream *transfer) Write(data []byte) (int, error) {
	if stream.failed != nil {
		return 0, stream.failed
	}
	sent := 0
	for len(data) > 0 {
		count, err := stream.link.reserve(int64(min(len(data), chunk)), !stream.started)
		if err != nil {
			stream.failed = err
			return sent, err
		}
		stream.started = true
		written, err := stream.out.Write(data[:count])
		stream.link.Lock()
		stream.link.held -= count
		stream.link.Used += int64(written)
		stream.link.dirty = true
		stream.link.Unlock()
		stream.progress = stream.progress || written > 0
		sent += written
		if err == nil && int64(written) != count {
			err = io.ErrShortWrite
		}
		if err != nil {
			stream.failed = err
			return sent, err
		}
		data = data[written:]
	}
	return sent, nil
}
