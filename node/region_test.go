package main

import (
	"net/http/httptest"
	"net/netip"
	"os"
	"strings"
	"testing"
)

func testPolicy(t *testing.T) regionPolicy {
	t.Helper()
	ranges, err := readRanges(strings.NewReader("2001:db8::1,2001:db8::4,CN\n192.0.2.0,192.0.2.255,CN\n198.51.100.0,198.51.100.255,US\n"), []string{"CN"})
	if err != nil {
		t.Fatal(err)
	}
	return regionPolicy{restricted: true, ranges: ranges}
}

func TestCountryGate(t *testing.T) {
	policy := testPolicy(t)
	request := httptest.NewRequest("GET", "/d/test", nil)
	request.Header.Set("CF-IPCountry", "CN")
	request.Header.Set("X-Real-IP", "192.0.2.10")
	request.Header.Set("X-Forwarded-For", "192.0.2.10")
	for remote, expected := range map[string]bool{
		"192.0.2.0:80": true, "192.0.2.255:80": true, "[::ffff:192.0.2.1]:80": true,
		"[2001:db8::4]:80": true, "[2001:db8::5]:80": false, "198.51.100.10:80": false,
		"203.0.113.1:80": false, "invalid": false,
	} {
		request.RemoteAddr = remote
		if _, allowed := policy.client(request); allowed != expected {
			t.Errorf("%s: allowed=%t", remote, allowed)
		}
	}
	request.RemoteAddr = "127.0.0.1:1000"
	policy.proxy = netip.MustParsePrefix("127.0.0.1/32")
	if client, ok := policy.client(request); !ok || client.String() != "192.0.2.10" {
		t.Fatal("trusted proxy did not use original address")
	}
	request.Header.Add("X-Real-IP", "192.0.2.10")
	if _, ok := policy.client(request); ok {
		t.Fatal("duplicate proxy address")
	}
	request.Header.Del("X-Real-IP")
	if _, ok := policy.client(request); ok {
		t.Fatal("missing proxy address")
	}
	request.Header.Set("X-Real-IP", "198.51.100.1")
	if _, ok := policy.client(request); ok {
		t.Fatal("foreign client through proxy")
	}
	policy.restricted = false
	if _, ok := policy.client(request); !ok {
		t.Fatal("switch did not disable restriction")
	}
}

func TestForbiddenBeforeTransfer(t *testing.T) {
	previous := standalone
	standalone = &nodeService{}
	standalone.runtime.Store(&runtimeState{region: testPolicy(t)})
	t.Cleanup(func() { standalone = previous; links.Delete("valid") })
	link := fresh()
	links.Store("valid", link)
	before := link.Snapshot
	for _, method := range []string{"GET", "HEAD"} {
		request := httptest.NewRequest(method, "/d/valid", nil)
		request.RemoteAddr = "198.51.100.1:9999"
		request.Header.Set("Range", "bytes=0-500")
		response := httptest.NewRecorder()
		download(response, request)
		if response.Code != 403 || response.Body.Len() != 0 || before != link.Snapshot || link.active != 0 {
			t.Fatalf("unexpected response: %d, state: %+v", response.Code, link.Snapshot)
		}
	}
}

func TestRealCountryDB(t *testing.T) {
	path := os.Getenv("TEST_COUNTRY_DB")
	if path == "" {
		t.Skip("optional DB-IP database not provided")
	}
	ranges, err := loadCountryDB(path, []string{"CN"})
	if err != nil {
		t.Fatal(err)
	}
	policy := regionPolicy{restricted: true, ranges: ranges}
	request := httptest.NewRequest("GET", "/", nil)
	for ip, want := range map[string]bool{"1.0.1.1:80": true, "1.0.0.1:80": false, "[2400:3200::1]:443": true, "[2606:4700:4700::1111]:443": false} {
		request.RemoteAddr = ip
		if _, allowed := policy.client(request); allowed != want {
			t.Errorf("%s: allowed=%t", ip, allowed)
		}
	}
	t.Logf("loaded %d mainland IP ranges", len(ranges))
}
