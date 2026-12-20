package main

import (
	"compress/gzip"
	"encoding/csv"
	"errors"
	"io"
	"net/http"
	"net/netip"
	"os"
	"regexp"
	"sort"
)

var countryCode = regexp.MustCompile(`^[A-Z]{2}$`)

type ipRange struct {
	first, last netip.Addr
}

type regionPolicy struct {
	restricted bool
	proxy      netip.Prefix
	ranges     []ipRange
}

func readRanges(input io.Reader, countries []string) ([]ipRange, error) {
	allowed := make(map[string]bool)
	for _, country := range countries {
		allowed[country] = true
	}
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
		if !allowed[row[2]] {
			continue
		}
		first, firstErr := netip.ParseAddr(row[0])
		last, lastErr := netip.ParseAddr(row[1])
		if firstErr != nil || lastErr != nil || first.BitLen() != last.BitLen() || last.Less(first) || first.Zone() != "" || last.Zone() != "" {
			return nil, errors.New("invalid country address range")
		}
		ranges = append(ranges, ipRange{first, last})
	}
	if len(ranges) == 0 {
		return nil, errors.New("no matching country ranges")
	}
	sort.Slice(ranges, func(left, right int) bool { return ranges[left].first.Less(ranges[right].first) })
	for index := 1; index < len(ranges); index++ {
		if !ranges[index-1].last.Less(ranges[index].first) {
			return nil, errors.New("overlapping address ranges")
		}
	}
	return ranges, nil
}

func loadCountryDB(path string, countries []string) ([]ipRange, error) {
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
	return readRanges(reader, countries)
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
	}
	if !policy.restricted {
		return addr, true
	}
	index := sort.Search(len(policy.ranges), func(index int) bool {
		return !policy.ranges[index].last.Less(addr)
	})
	return addr, index < len(policy.ranges) && !addr.Less(policy.ranges[index].first)
}
