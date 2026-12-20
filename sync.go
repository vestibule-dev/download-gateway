package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const maxAssetSize = 2 << 30

type asset struct {
	SHA256   string `json:"sha256"`
	Size     int64  `json:"size"`
	Modified int64  `json:"-"`
}

func (file asset) current(dir string) bool {
	info, err := os.Lstat(filepath.Join(dir, file.SHA256+".bin"))
	return err == nil && info.Mode().IsRegular() && info.Size() == file.Size && info.ModTime().UnixMilli() == file.Modified
}

func (node *nodeService) ready(digest string) (asset, bool) {
	node.filesMu.RLock()
	file, ok := node.files[digest]
	node.filesMu.RUnlock()
	return file, ok && file.current(node.packages)
}

var githubClient = &http.Client{
	Timeout: 30 * time.Minute,
	CheckRedirect: func(request *http.Request, via []*http.Request) error {
		target := request.URL
		if len(via) > 5 || target.Scheme != "https" || target.User != nil ||
			(target.Host != "github.com" && target.Host != "release-assets.githubusercontent.com" &&
				target.Host != "objects.githubusercontent.com" && target.Host != "github-releases.githubusercontent.com") {
			return errors.New("unexpected GitHub redirect")
		}
		return nil
	},
}

func verifyContent(input io.Reader, output io.Writer, digest string) error {
	hash := sha256.New()
	size, err := io.Copy(io.MultiWriter(output, hash), io.LimitReader(input, maxAssetSize+1))
	if err != nil {
		return err
	}
	if size < 1 || size > maxAssetSize {
		return fmt.Errorf("invalid package size: %d bytes", size)
	}
	if actual := hex.EncodeToString(hash.Sum(nil)); actual != digest {
		return fmt.Errorf("SHA-256 mismatch: expected %s, got %s", digest, actual)
	}
	return nil
}

func downloadAsset(dir, path, source, digest string) error {
	location, err := url.Parse(source)
	if err != nil || location.Scheme != "https" || location.Host != "github.com" || location.User != nil ||
		!strings.Contains(location.Path, "/releases/download/") {
		return errors.New("invalid GitHub release URL")
	}
	response, err := githubClient.Get(source)
	if err != nil {
		return errors.New("GitHub download failed")
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		return fmt.Errorf("unexpected GitHub response: %d", response.StatusCode)
	}
	if response.ContentLength > maxAssetSize {
		return fmt.Errorf("package too large: %d bytes", response.ContentLength)
	}
	temp, err := os.CreateTemp(dir, ".sync-*")
	if err != nil {
		return err
	}
	defer os.Remove(temp.Name())
	err = verifyContent(response.Body, temp, digest)
	if err == nil {
		err = temp.Sync()
	}
	closed := temp.Close()
	if err != nil {
		return err
	}
	if closed != nil {
		return closed
	}
	return os.Rename(temp.Name(), path)
}

func (node *nodeService) syncAsset(digest, source string) error {
	if !validDigest.MatchString(digest) {
		return errors.New("invalid asset hash")
	}
	if _, ok := node.ready(digest); ok {
		return nil
	}
	path := filepath.Join(node.packages, digest+".bin")
	verified := false
	if info, err := os.Lstat(path); err == nil && info.Mode().IsRegular() {
		file, err := os.Open(path)
		if err != nil {
			return err
		}
		err = verifyContent(file, io.Discard, digest)
		verified = err == nil
		file.Close()
		if !verified {
			log.Printf("local package %s: %v", digest, err)
		}
	}
	if !verified {
		if err := downloadAsset(node.packages, path, source, digest); err != nil {
			return err
		}
	}
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	node.filesMu.Lock()
	node.files[digest] = asset{digest, info.Size(), info.ModTime().UnixMilli()}
	node.filesMu.Unlock()
	return nil
}

type manifestFile struct{ SHA256, URL string }

func (node *nodeService) syncFiles() error {
	var manifest struct {
		Files []manifestFile
	}
	if err := node.call(context.Background(), "manifest", struct{}{}, &manifest); err != nil {
		return err
	}
	node.syncManifest(manifest.Files)
	return nil
}

func (node *nodeService) syncManifest(files []manifestFile) {
	failed := false
	for _, entry := range files {
		if err := node.syncAsset(entry.SHA256, entry.URL); err != nil {
			log.Printf("sync %s: %v", entry.SHA256, err)
			failed = true
		}
	}
	node.syncFailed.Store(failed)
}
