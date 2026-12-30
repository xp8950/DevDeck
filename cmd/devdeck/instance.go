package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"devdeck/internal/buildinfo"
)

const (
	instanceFileName = "instance.json"
	maxHealthBytes   = 64 << 10
)

type instanceInfo struct {
	PID     int    `json:"pid"`
	Host    string `json:"host"`
	Port    int    `json:"port"`
	Version string `json:"version"`
}

func instanceFilePath(dataDir string) string {
	return filepath.Join(dataDir, instanceFileName)
}

func normalizeLocalHost(host string) string {
	switch host {
	case "", "0.0.0.0":
		return "127.0.0.1"
	case "::", "[::]":
		return "::1"
	default:
		return host
	}
}

func writeInstanceFile(dataDir string, host string, port int) error {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return err
	}
	info := instanceInfo{
		PID:     os.Getpid(),
		Host:    normalizeLocalHost(host),
		Port:    port,
		Version: buildinfo.Version,
	}
	raw, err := json.MarshalIndent(info, "", "  ")
	if err != nil {
		return err
	}
	dst := instanceFilePath(dataDir)
	f, err := os.CreateTemp(dataDir, "instance-*.tmp")
	if err != nil {
		return err
	}
	tmp := f.Name()
	if _, err := f.Write(raw); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	_ = os.Chmod(tmp, 0o600)
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func removeInstanceFile(dataDir string, pid int) {
	path := instanceFilePath(dataDir)
	raw, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var info instanceInfo
	if err := json.Unmarshal(raw, &info); err != nil || info.PID != pid {
		return
	}
	_ = os.Remove(path)
}

func probeHealthURL(url string, client *http.Client) (string, bool) {
	resp, err := client.Get(url + "/api/health")
	if err != nil {
		return "", false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", false
	}
	var body struct {
		Status  string `json:"status"`
		App     string `json:"app"`
		Version string `json:"version"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxHealthBytes)).Decode(&body); err != nil {
		return "", false
	}
	if body.Status != "ok" || body.App != buildinfo.AppName {
		return "", false
	}
	return body.Version, true
}

func findExistingInstance(dataDir string, probe func(url string) (string, bool)) (string, int, bool) {
	path := instanceFilePath(dataDir)
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", 0, false
	}
	var info instanceInfo
	if err := json.Unmarshal(raw, &info); err != nil || info.PID <= 0 || info.Port <= 0 || info.Port > 65535 {
		_ = os.Remove(path)
		return "", 0, false
	}
	url := fmt.Sprintf("http://%s", net.JoinHostPort(normalizeLocalHost(info.Host), strconv.Itoa(info.Port)))
	for attempt := 0; attempt < 2; attempt++ {
		if ver, ok := probe(url); ok {
			if ver != "" && ver != buildinfo.Version {
				// 运行中的实例版本较旧或不一致，不静默复用。
				return "", 0, false
			}
			return url, info.PID, true
		}
		if attempt == 0 {
			time.Sleep(150 * time.Millisecond)
		}
	}
	_ = os.Remove(path)
	return "", 0, false
}

func defaultHealthProbe(url string) (string, bool) {
	client := &http.Client{
		Timeout: 600 * time.Millisecond,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	return probeHealthURL(url, client)
}
