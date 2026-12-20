package main

import (
	"compress/gzip"
	"encoding/csv"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/netip"
	"os"
	"sort"
)

type ipRange struct {
	first netip.Addr
	last  netip.Addr
}

type regionPolicy struct {
	restricted bool
	local      string
	proxy      netip.Prefix
	ranges     []ipRange
}

func readMainlandRanges(input io.Reader) ([]ipRange, error) {
	reader := csv.NewReader(input)
	reader.FieldsPerRecord = 3
	reader.ReuseRecord = true
	var ranges []ipRange
	for {
		row, err := reader.Read()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		if row[2] != "CN" {
			continue
		}
		first, firstErr := netip.ParseAddr(row[0])
		last, lastErr := netip.ParseAddr(row[1])
		if firstErr != nil || lastErr != nil || first.BitLen() != last.BitLen() || last.Less(first) {
			return nil, fmt.Errorf("invalid CN address range: %v", row)
		}
		ranges = append(ranges, ipRange{first, last})
	}
	if len(ranges) == 0 {
		return nil, fmt.Errorf("no CN ranges found")
	}
	sort.Slice(ranges, func(left, right int) bool { return ranges[left].first.Less(ranges[right].first) })
	for index := 1; index < len(ranges); index++ {
		if !ranges[index-1].last.Less(ranges[index].first) {
			return nil, fmt.Errorf("overlapping CN address ranges")
		}
	}
	return ranges, nil
}

func loadCountryDB(path string) ([]ipRange, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	reader, err := gzip.NewReader(file)
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	return readMainlandRanges(reader)
}

func configuredRegion() regionPolicy {
	policy := regionPolicy{restricted: os.Getenv("NODE_CN_ONLY") != "false", local: os.Getenv("LOCAL_COUNTRY")}
	if value := os.Getenv("NODE_TRUSTED_PROXY"); value != "" {
		proxy, err := netip.ParsePrefix(value)
		if err != nil || proxy.Bits() == 0 {
			log.Fatal("NODE_TRUSTED_PROXY requires a non-default CIDR")
		}
		policy.proxy = proxy
	}
	if policy.restricted {
		path := os.Getenv("NODE_COUNTRY_DB")
		if path != "" || policy.local == "" || policy.proxy.IsValid() {
			ranges, err := loadCountryDB(path)
			if err != nil {
				log.Printf("country database unavailable, denying unclassified downloads: %v", err)
			} else {
				policy.ranges = ranges
			}
		}
	}
	return policy
}

func (policy regionPolicy) client(request *http.Request) (netip.Addr, bool) {
	peer, err := netip.ParseAddrPort(request.RemoteAddr)
	if err != nil {
		return netip.Addr{}, false
	}
	addr := peer.Addr().Unmap()
	if policy.proxy.Contains(addr) {
		values := request.Header.Values("X-Real-IP")
		if len(values) != 1 {
			return netip.Addr{}, false
		}
		original, err := netip.ParseAddr(values[0])
		if err != nil || original.Zone() != "" {
			return netip.Addr{}, false
		}
		addr = original.Unmap()
	} else if addr.IsLoopback() && !policy.proxy.IsValid() && policy.local != "" {
		return addr, !policy.restricted || policy.local == "CN"
	}
	if !policy.restricted {
		return addr, true
	}
	index := sort.Search(len(policy.ranges), func(index int) bool {
		return !policy.ranges[index].last.Less(addr)
	})
	return addr, index < len(policy.ranges) && !addr.Less(policy.ranges[index].first)
}
