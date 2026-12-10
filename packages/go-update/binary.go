package update

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Fetch downloads url to dest only if its SHA-256 matches; dest appears complete or not at all.
func Fetch(ctx context.Context, client *http.Client, url, sha string, dest string, maxBytes int64) error {
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Minute}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("download %s: HTTP %d", url, res.StatusCode)
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	tmp := dest + ".part"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	h := sha256.New()
	_, err = io.Copy(io.MultiWriter(f, h), io.LimitReader(res.Body, maxBytes))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(tmp)
		return err
	}
	if got := hex.EncodeToString(h.Sum(nil)); got != strings.ToLower(sha) {
		os.Remove(tmp)
		return fmt.Errorf("checksum mismatch: the file isn't the one the signed manifest names")
	}
	return os.Rename(tmp, dest)
}

// Install replaces path with newFile, keeping the current one as path.prev (Rollback restores it).
func Install(path, newFile string) error {
	if _, err := os.Stat(path); err == nil {
		if err := os.Rename(path, path+".prev"); err != nil {
			return err
		}
	}
	if err := os.Rename(newFile, path); err != nil {
		_ = os.Rename(path+".prev", path)
		return err
	}
	return nil
}

// Rollback puts path.prev back.
func Rollback(path string) error {
	if _, err := os.Stat(path + ".prev"); err != nil {
		return fmt.Errorf("no previous version kept")
	}
	return os.Rename(path+".prev", path)
}
