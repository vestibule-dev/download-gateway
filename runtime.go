package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/netip"
	"regexp"
	"strings"
	"time"
)

type runtimeConfig struct {
	Version                              int64
	Listen                               string
	Proxy                                *string
	Concurrency, Heartbeat, Sync, Record int
	Regions                              json.RawMessage
	Enabled                              bool
	Products                             []string
}

type runtimeState struct {
	runtimeConfig
	region  regionPolicy
	restart bool
}

type bootstrapResponse struct {
	Node   string
	Config runtimeConfig
	Files  []manifestFile
}

func (node *nodeService) apply(config runtimeConfig) error {
	next := &runtimeState{runtimeConfig: config}
	address, err := netip.ParseAddrPort(config.Listen)
	current := node.runtime.Load()
	if err != nil || address.Addr().Zone() != "" || address.Port() == 0 || config.Proxy == nil ||
		config.Version < 1 || (current != nil && config.Version < current.Version) ||
		config.Concurrency < 1 || config.Concurrency > 1024 || config.Heartbeat < 2 || config.Heartbeat > 3600 ||
		config.Sync < 5 || config.Sync > 86400 || config.Record < 1 || config.Record > 60 {
		return errors.New("invalid-config")
	}
	if *config.Proxy != "" {
		next.region.proxy, err = netip.ParsePrefix(*config.Proxy)
		if err != nil || next.region.proxy.Bits() == 0 {
			return errors.New("invalid-config")
		}
	}
	var countries []string
	if err = json.Unmarshal(config.Regions, &countries); err != nil || len(countries) > 250 {
		return errors.New("invalid-config")
	}
	next.region.restricted = countries != nil
	for _, code := range countries {
		if !countryCode.MatchString(code) {
			return errors.New("invalid-config")
		}
	}
	if len(countries) > 0 {
		next.region.ranges, err = loadCountryDB("data/country.csv.gz", countries)
		if err != nil {
			log.Print(err)
			return errors.New("country-db")
		}
	}
	if current != nil && current.Listen != config.Listen {
		next.Listen = current.Listen
		next.restart = true
	}
	node.runtime.Store(next)
	node.blocked.Store(false)
	node.applyError = ""
	for _, wake := range node.wake {
		select {
		case wake <- struct{}{}:
		default:
		}
	}
	return nil
}

func (node *nodeService) bootstrap() ([]manifestFile, error) {
	var response bootstrapResponse
	node.id = strings.TrimPrefix(node.identity, node.center+"/")
	if err := node.call(context.Background(), "bootstrap", struct{}{}, &response); err != nil {
		return nil, err
	}
	if !regexp.MustCompile(`^[a-z][a-z0-9_-]{0,63}$`).MatchString(response.Node) {
		return nil, errors.New("invalid node identity")
	}
	if err := node.bind(node.center, response.Node); err != nil {
		return nil, err
	}
	node.id = response.Node
	if err := node.apply(response.Config); err != nil {
		node.notifyFailure(err.Error())
		return nil, err
	}
	return response.Files, nil
}

func (node *nodeService) notifyFailure(reason string) {
	err := node.call(context.Background(), "heartbeat", map[string]any{"files": []asset{}, "error": reason}, nil)
	if err != nil {
		log.Print(err)
	}
}

func (node *nodeService) repeat(index int, period func(*runtimeState) int, action func() error) {
	for {
		if err := action(); err != nil {
			log.Print(err)
		}
		timer := time.NewTimer(time.Duration(period(node.runtime.Load())) * time.Second)
		select {
		case <-timer.C:
		case <-node.wake[index]:
			timer.Stop()
		}
	}
}
