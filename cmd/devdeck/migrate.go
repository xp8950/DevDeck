package main

import (
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"devdeck/internal/store"
)

var legacyAppNames = []string{"DockView", "DockScope"}

func samePath(a, b string) bool {
	absA, errA := filepath.Abs(a)
	absB, errB := filepath.Abs(b)
	ca, cb := filepath.Clean(a), filepath.Clean(b)
	if errA == nil && errB == nil {
		ca, cb = filepath.Clean(absA), filepath.Clean(absB)
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

func validateLegacyDir(oldDir string) (keyBytes, serversBytes []byte, ok bool) {
	oldServers := filepath.Join(oldDir, "servers.json")
	if _, err := os.Stat(oldServers); err != nil {
		if !os.IsNotExist(err) {
			log.Printf("检查旧配置目录失败 (%s): %v", oldDir, err)
		}
		return nil, nil, false
	}
	keyBytes, err := os.ReadFile(filepath.Join(oldDir, ".key"))
	if err != nil {
		return nil, nil, false
	}
	if err := store.ValidateKeyFile(keyBytes); err != nil {
		log.Printf("跳过旧配置目录 (%s): 密钥文件无效: %v", oldDir, err)
		return nil, nil, false
	}
	serversBytes, err = os.ReadFile(oldServers)
	var arr []json.RawMessage
	if err != nil || json.Unmarshal(serversBytes, &arr) != nil || arr == nil {
		log.Printf("跳过旧配置目录 (%s): servers.json 无效或非数组", oldDir)
		return nil, nil, false
	}
	return keyBytes, serversBytes, true
}

func stageLegacyFiles(oldDir, dataDir string, keyBytes, serversBytes []byte) error {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return err
	}
	keyTmp := filepath.Join(dataDir, ".key.migrate.tmp")
	serversTmp := filepath.Join(dataDir, "servers.json.migrate.tmp")
	khTmp := filepath.Join(dataDir, "known_hosts.migrate.tmp")
	keyDst := filepath.Join(dataDir, ".key")
	khDst := filepath.Join(dataDir, "known_hosts")
	serversDst := filepath.Join(dataDir, "servers.json")

	var temps []string
	var committed []string
	cleanup := func() {
		for _, p := range temps {
			_ = os.Remove(p)
		}
		for _, p := range committed {
			_ = os.Remove(p)
		}
	}

	if err := os.WriteFile(keyTmp, keyBytes, 0o600); err != nil {
		cleanup()
		return err
	}
	temps = append(temps, keyTmp)

	if err := os.WriteFile(serversTmp, serversBytes, 0o600); err != nil {
		cleanup()
		return err
	}
	temps = append(temps, serversTmp)

	hasKH := false
	if khBytes, err := os.ReadFile(filepath.Join(oldDir, "known_hosts")); err == nil {
		if wErr := os.WriteFile(khTmp, khBytes, 0o600); wErr != nil {
			cleanup()
			return wErr
		}
		temps = append(temps, khTmp)
		hasKH = true
	} else if !os.IsNotExist(err) {
		cleanup()
		return err
	}

	if err := os.Rename(keyTmp, keyDst); err != nil {
		cleanup()
		return err
	}
	committed = append(committed, keyDst)

	if hasKH {
		if err := os.Rename(khTmp, khDst); err != nil {
			cleanup()
			return err
		}
		committed = append(committed, khDst)
	}
	if err := os.Rename(serversTmp, serversDst); err != nil {
		cleanup()
		return err
	}
	return nil
}

// migrateLegacyDataDir 仅在 dataDir 尚未包含 servers.json、.key 或 ai.json 时，原子且非破坏性地从旧版应用名目录
// （DockView / DockScope）复制加密凭据，避免覆盖新生成的密钥导致 ai.json 无法解密。
func migrateLegacyDataDir(dataDir string, legacyDirs []string) (string, error) {
	for _, guard := range []string{"servers.json", ".key", "ai.json"} {
		if _, err := os.Stat(filepath.Join(dataDir, guard)); err == nil {
			return "", nil
		} else if !os.IsNotExist(err) {
			return "", err
		}
	}
	for _, oldDir := range legacyDirs {
		if oldDir == "" || samePath(oldDir, dataDir) {
			continue
		}
		keyBytes, serversBytes, ok := validateLegacyDir(oldDir)
		if !ok {
			continue
		}
		if err := stageLegacyFiles(oldDir, dataDir, keyBytes, serversBytes); err != nil {
			return "", err
		}
		return oldDir, nil
	}
	return "", nil
}

func defaultLegacyDirs() []string {
	cfgDir, err := os.UserConfigDir()
	if err != nil || cfgDir == "" {
		return nil
	}
	dirs := make([]string, 0, len(legacyAppNames))
	for _, name := range legacyAppNames {
		dirs = append(dirs, filepath.Join(cfgDir, name))
	}
	return dirs
}

func maybeMigrateDefaultStore(dataDir string) {
	if !samePath(dataDir, defaultDataDir()) {
		return
	}
	from, err := migrateLegacyDataDir(dataDir, defaultLegacyDirs())
	if err != nil {
		log.Printf("迁移旧版配置失败: %v", err)
		return
	}
	if from != "" {
		log.Printf("已从旧版配置目录自动迁移加密主机数据: %s -> %s", from, dataDir)
	}
}
