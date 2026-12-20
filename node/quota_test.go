package main

import (
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type partial struct{}

func (partial) Write(data []byte) (int, error) { return len(data) / 2, io.ErrClosedPipe }
func fresh() *Link {
	return &Link{Size: 1 << 20, idle: 900000, Snapshot: Snapshot{Deadline: time.Now().UnixMilli() + 900000}, save: func(Snapshot) error { return nil }}
}
func TestPartialAndDiskFailure(t *testing.T) {
	link := fresh()
	link.save = func(Snapshot) error { return errors.New("disk full") }
	failed := transfer{link: link, out: io.Discard}
	if sent, err := failed.Write(make([]byte, 1024)); sent != 0 || err == nil || link.Ceiling != 0 {
		t.Fatal("failed open")
	}
	link.save = func(Snapshot) error { return nil }
	stream := transfer{link: link, out: partial{}}
	stream.Write(make([]byte, 1024))
	link.finish(stream.progress)
	if link.Used != 512 || link.held != 0 || link.Ceiling != 512 {
		t.Fatal(link.Snapshot)
	}
}
func TestSharedCap(t *testing.T) {
	link := fresh()
	data := make([]byte, 1<<20)
	var group sync.WaitGroup
	var total atomic.Int64
	for range 128 {
		group.Go(func() {
			stream := transfer{link: link, out: io.Discard}
			sent, _ := stream.Write(data)
			total.Add(int64(sent))
			if stream.started {
				link.finish(stream.progress)
			}
		})
	}
	group.Wait()
	if total.Load() != 3*link.Size || link.held != 0 || link.active != 0 || link.Reason != "exhausted" {
		t.Fatal(total.Load(), link.Snapshot)
	}
}
func TestIdle(t *testing.T) {
	link := fresh()
	link.checkpoint(link.Deadline)
	if link.Reason != "unused" {
		t.Fatal(link.Snapshot)
	}
	link = fresh()
	link.Deadline = time.Now().UnixMilli() + 1000
	old := link.Deadline
	stream := transfer{link: link, out: io.Discard}
	stream.Write([]byte("resume"))
	link.checkpoint(old + 1)
	link.finish(stream.progress)
	link.checkpoint(old + 2)
	if link.Reason != "" {
		t.Fatal("stale timeout")
	}
	link.checkpoint(link.Deadline)
	if link.Reason != "idle" {
		t.Fatal(link.Snapshot)
	}
}
