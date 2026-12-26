package store

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	// AuthPassword 使用用户名和密码进行 SSH 会话认证。
	AuthPassword = "password"
	// AuthPrivateKey 使用 PEM/OpenSSH 私钥进行 SSH 会话认证。
	AuthPrivateKey = "key"
	// DefaultSocketPath 为 Linux 主机上默认的 Docker Engine Unix 套接字路径。
	DefaultSocketPath = "/var/run/docker.sock"

	defaultSSHPort  = 22
	serversFileName = "servers.json"
)

// ErrNotFound 在存储中不存在指定主机 ID 时返回。
var ErrNotFound = errors.New("server not found")

// ErrProxyInUse 在尝试删除仍被其他主机引用的 SSH 跳板机时返回。
var ErrProxyInUse = errors.New("proxy server in use")

type proxyInUseError struct {
	msg string
}

func (e *proxyInUseError) Error() string { return e.msg }
func (e *proxyInUseError) Unwrap() error { return ErrProxyInUse }

// ServerInput 为创建、更新或测试主机时接受的请求体。
type ServerInput struct {
	Name          string `json:"name"`
	Host          string `json:"host"`
	Port          int    `json:"port"`
	User          string `json:"user"`
	AuthType      string `json:"authType"`
	Password      string `json:"password,omitempty"`
	PrivateKey    string `json:"privateKey,omitempty"`
	Passphrase    string `json:"passphrase,omitempty"`
	SocketPath    string `json:"socketPath"`
	ProxyServerID string `json:"proxyServerId,omitempty"`
}

// ServerView 为可安全通过 HTTP API 返回的脱敏主机记录。
type ServerView struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Host          string `json:"host"`
	Port          int    `json:"port"`
	User          string `json:"user"`
	AuthType      string `json:"authType"`
	SocketPath    string `json:"socketPath"`
	ProxyServerID string `json:"proxyServerId,omitempty"`
	HasPassword   bool   `json:"hasPassword"`
	HasPrivateKey bool   `json:"hasPrivateKey"`
	HasPassphrase bool   `json:"hasPassphrase"`
	CreatedAt     string `json:"createdAt"`
	UpdatedAt     string `json:"updatedAt"`
}

// ServerConfig 包含供内部 SSH 连接使用的已解密凭据。
type ServerConfig struct {
	Host          string
	Port          int
	User          string
	AuthType      string
	Password      string
	PrivateKey    string
	Passphrase    string
	SocketPath    string
	ProxyServerID string
}

type storedServer struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Host          string `json:"host"`
	Port          int    `json:"port"`
	User          string `json:"user"`
	AuthType      string `json:"authType"`
	PasswordEnc   string `json:"passwordEnc,omitempty"`
	PrivateKeyEnc string `json:"privateKeyEnc,omitempty"`
	PassphraseEnc string `json:"passphraseEnc,omitempty"`
	SocketPath    string `json:"socketPath"`
	ProxyServerID string `json:"proxyServerId,omitempty"`
	CreatedAt     string `json:"createdAt"`
	UpdatedAt     string `json:"updatedAt"`
}

// Store 将经 AES-256-GCM 加密的 SSH 主机配置持久化到本地目录。
type Store struct {
	mu      sync.RWMutex
	dir     string
	key     []byte
	servers []storedServer
	ai      storedAIWorkspace
	mcp     MCPConfig
	dbConns []storedDBConn
}

func nowUTC() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000000000Z")
}

// Open 初始化或加载位于 dir 的主机配置存储。
func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	key, err := loadOrCreateKey(dir)
	if err != nil {
		return nil, err
	}
	s := &Store{dir: dir, key: key}
	if err := s.load(); err != nil {
		return nil, err
	}
	if err := s.loadAI(); err != nil {
		return nil, err
	}
	if err := s.loadOrInitMCP(); err != nil {
		return nil, err
	}
	if err := s.loadDBConns(); err != nil {
		return nil, err
	}
	return s, nil
}

// DataDir 返回存放加密主机配置与 known_hosts 的目录。
func (s *Store) DataDir() string {
	return s.dir
}

func (s *Store) load() error {
	path := filepath.Join(s.dir, serversFileName)
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			s.servers = nil
			return nil
		}
		return err
	}
	var list []storedServer
	if err := json.Unmarshal(raw, &list); err != nil {
		return fmt.Errorf("parse %s: %w", path, err)
	}
	s.servers = list
	return nil
}

func (s *Store) saveSnapshot(list []storedServer) error {
	return saveJSONFile(filepath.Join(s.dir, serversFileName), list)
}

func normalizeInput(in ServerInput) ServerInput {
	in.Name = strings.TrimSpace(in.Name)
	in.Host = strings.TrimSpace(in.Host)
	in.User = strings.TrimSpace(in.User)
	in.AuthType = strings.TrimSpace(strings.ToLower(in.AuthType))
	in.SocketPath = strings.TrimSpace(in.SocketPath)
	in.ProxyServerID = strings.TrimSpace(in.ProxyServerID)
	if in.Port == 0 {
		in.Port = defaultSSHPort
	}
	if in.SocketPath == "" {
		in.SocketPath = DefaultSocketPath
	}
	if in.AuthType == "" {
		in.AuthType = AuthPassword
	}
	return in
}

func validateProxyLocked(selfID, proxyID string, list []storedServer) error {
	if proxyID == "" {
		return nil
	}
	if proxyID == "local" {
		return errors.New("本机 Docker 不能作为 SSH 跳板机")
	}
	if selfID != "" && proxyID == selfID {
		return errors.New("SSH 跳板机不能选择当前主机自身")
	}
	pIdx := slices.IndexFunc(list, func(r storedServer) bool { return r.ID == proxyID })
	if pIdx == -1 {
		return errors.New("所选 SSH 跳板机不存在")
	}
	if list[pIdx].ProxyServerID != "" {
		return fmt.Errorf("不支持多级跳板嵌套（「%s」本身已配置跳板机）", list[pIdx].Name)
	}
	if selfID != "" {
		for _, r := range list {
			if r.ProxyServerID == selfID {
				return fmt.Errorf("当前主机已被「%s」用作跳板机，不能再为其配置上级跳板机", r.Name)
			}
		}
	}
	return nil
}

func validateInput(in ServerInput, hasExistingPassword, hasExistingKey bool) error {
	if in.Name == "" {
		return errors.New("主机名称不能为空")
	}
	if in.Host == "" {
		return errors.New("主机地址不能为空")
	}
	if strings.ContainsAny(in.Host, " \t\r\n\x00") {
		return errors.New("主机地址不能包含空白或控制字符")
	}
	if strings.ContainsAny(in.SocketPath, "\r\n\x00") {
		return errors.New("Docker Socket 路径不能包含控制字符")
	}
	if in.User == "" {
		return errors.New("SSH 用户名不能为空")
	}
	if in.Port < 1 || in.Port > 65535 {
		return errors.New("SSH 端口必须在 1-65535 之间")
	}
	switch in.AuthType {
	case AuthPassword:
		if in.Password == "" && !hasExistingPassword {
			return errors.New("请输入 SSH 登录密码")
		}
	case AuthPrivateKey:
		if strings.TrimSpace(in.PrivateKey) == "" && !hasExistingKey {
			return errors.New("请提供 SSH 私钥内容")
		}
	default:
		return fmt.Errorf("不支持的认证方式: %s", in.AuthType)
	}
	return nil
}

func toView(rec storedServer) ServerView {
	return ServerView{
		ID:            rec.ID,
		Name:          rec.Name,
		Host:          rec.Host,
		Port:          rec.Port,
		User:          rec.User,
		AuthType:      rec.AuthType,
		SocketPath:    rec.SocketPath,
		ProxyServerID: rec.ProxyServerID,
		HasPassword:   rec.PasswordEnc != "",
		HasPrivateKey: rec.PrivateKeyEnc != "",
		HasPassphrase: rec.PassphraseEnc != "",
		CreatedAt:     rec.CreatedAt,
		UpdatedAt:     rec.UpdatedAt,
	}
}

func generateRandomHex(numBytes int) (string, error) {
	b := make([]byte, numBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

func newID() (string, error) {
	return generateRandomHex(8)
}

// List 返回所有已保存 SSH 主机的脱敏视图。
func (s *Store) List() []ServerView {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]ServerView, len(s.servers))
	for i, rec := range s.servers {
		out[i] = toView(rec)
	}
	return out
}

// Exists 判断指定 ID 的远程主机是否存在（不触发凭据解密）。
func (s *Store) Exists(id string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return slices.ContainsFunc(s.servers, func(r storedServer) bool { return r.ID == id })
}

// DependentServerIDs 返回所有将 proxyID 配置为 SSH 跳板机的下游主机 ID 列表。
func (s *Store) DependentServerIDs(proxyID string) []string {
	if strings.TrimSpace(proxyID) == "" {
		return nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	var ids []string
	for _, r := range s.servers {
		if r.ProxyServerID == proxyID {
			ids = append(ids, r.ID)
		}
	}
	return ids
}

// Get 返回与 id 匹配的主机的已解密配置。
func (s *Store) Get(id string) (ServerConfig, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	idx := slices.IndexFunc(s.servers, func(r storedServer) bool { return r.ID == id })
	if idx == -1 {
		return ServerConfig{}, ErrNotFound
	}
	return s.decryptRecord(s.servers[idx])
}

func (s *Store) decryptRecord(rec storedServer) (ServerConfig, error) {
	pw, err := decryptString(s.key, rec.PasswordEnc)
	if err != nil {
		return ServerConfig{}, fmt.Errorf("decrypt password: %w", err)
	}
	pk, err := decryptString(s.key, rec.PrivateKeyEnc)
	if err != nil {
		return ServerConfig{}, fmt.Errorf("decrypt private key: %w", err)
	}
	pp, err := decryptString(s.key, rec.PassphraseEnc)
	if err != nil {
		return ServerConfig{}, fmt.Errorf("decrypt passphrase: %w", err)
	}
	return ServerConfig{
		Host:          rec.Host,
		Port:          rec.Port,
		User:          rec.User,
		AuthType:      rec.AuthType,
		Password:      pw,
		PrivateKey:    pk,
		Passphrase:    pp,
		SocketPath:    rec.SocketPath,
		ProxyServerID: rec.ProxyServerID,
	}, nil
}

// Create 校验、加密、持久化并返回新的 SSH 主机记录。
func (s *Store) Create(in ServerInput) (ServerView, error) {
	in = normalizeInput(in)
	if err := validateInput(in, false, false); err != nil {
		return ServerView{}, err
	}

	id, err := newID()
	if err != nil {
		return ServerView{}, err
	}
	pwEnc, err := encryptIfSet(s.key, "", in.Password)
	if err != nil {
		return ServerView{}, err
	}
	pkEnc, err := encryptIfSet(s.key, "", in.PrivateKey)
	if err != nil {
		return ServerView{}, err
	}
	ppEnc, err := encryptIfSet(s.key, "", in.Passphrase)
	if err != nil {
		return ServerView{}, err
	}

	now := nowUTC()
	rec := storedServer{
		ID:            id,
		Name:          in.Name,
		Host:          in.Host,
		Port:          in.Port,
		User:          in.User,
		AuthType:      in.AuthType,
		PasswordEnc:   pwEnc,
		PrivateKeyEnc: pkEnc,
		PassphraseEnc: ppEnc,
		SocketPath:    in.SocketPath,
		ProxyServerID: in.ProxyServerID,
		CreatedAt:     now,
		UpdatedAt:     now,
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := validateProxyLocked("", in.ProxyServerID, s.servers); err != nil {
		return ServerView{}, err
	}
	next := append(slices.Clone(s.servers), rec)
	if err := s.saveSnapshot(next); err != nil {
		return ServerView{}, err
	}
	s.servers = next
	return toView(rec), nil
}

// Update 修改已有 SSH 主机配置，并保留未提供的凭据。
func (s *Store) Update(id string, in ServerInput) (ServerView, error) {
	in = normalizeInput(in)

	s.mu.Lock()
	defer s.mu.Unlock()
	idx := slices.IndexFunc(s.servers, func(r storedServer) bool { return r.ID == id })
	if idx == -1 {
		return ServerView{}, ErrNotFound
	}
	rec := s.servers[idx]
	if err := validateInput(in, rec.PasswordEnc != "", rec.PrivateKeyEnc != ""); err != nil {
		return ServerView{}, err
	}
	if err := validateProxyLocked(id, in.ProxyServerID, s.servers); err != nil {
		return ServerView{}, err
	}

	pwEnc, err := encryptIfSet(s.key, rec.PasswordEnc, in.Password)
	if err != nil {
		return ServerView{}, err
	}
	pkEnc, err := encryptIfSet(s.key, rec.PrivateKeyEnc, in.PrivateKey)
	if err != nil {
		return ServerView{}, err
	}
	existingPassEnc := rec.PassphraseEnc
	if strings.TrimSpace(in.PrivateKey) != "" {
		// 更换新私钥时仅采用本次提交的口令（留空即表示新私钥无口令），防止沿用旧私钥口令导致解析失败。
		existingPassEnc = ""
	}
	ppEnc, err := encryptIfSet(s.key, existingPassEnc, in.Passphrase)
	if err != nil {
		return ServerView{}, err
	}

	rec.Name = in.Name
	rec.Host = in.Host
	rec.Port = in.Port
	rec.User = in.User
	rec.AuthType = in.AuthType
	rec.SocketPath = in.SocketPath
	rec.ProxyServerID = in.ProxyServerID
	rec.PasswordEnc = pwEnc
	rec.PrivateKeyEnc = pkEnc
	rec.PassphraseEnc = ppEnc
	// 切换认证方式时清理另一套已不再使用的旧凭据密文。
	if rec.AuthType == AuthPassword {
		rec.PrivateKeyEnc = ""
		rec.PassphraseEnc = ""
	} else {
		rec.PasswordEnc = ""
	}
	rec.UpdatedAt = nowUTC()

	next := slices.Clone(s.servers)
	next[idx] = rec
	if err := s.saveSnapshot(next); err != nil {
		return ServerView{}, err
	}
	s.servers = next
	return toView(rec), nil
}

// Delete 从内存和磁盘中移除与 id 匹配的主机。
func (s *Store) Delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := slices.IndexFunc(s.servers, func(r storedServer) bool { return r.ID == id })
	if idx == -1 {
		return ErrNotFound
	}
	var depNames []string
	for _, r := range s.servers {
		if r.ProxyServerID == id {
			depNames = append(depNames, r.Name)
		}
	}
	if len(depNames) > 0 {
		return &proxyInUseError{
			msg: fmt.Sprintf("该主机正被「%s」用作 SSH 跳板机，请先解除关联后再删除", strings.Join(depNames, "、")),
		}
	}
	next := slices.Delete(slices.Clone(s.servers), idx, idx+1)
	if err := s.saveSnapshot(next); err != nil {
		return err
	}
	s.servers = next
	return nil
}

// MergeForTest 仅在目标主机与端口一致时复用已保存凭据，防止编辑测试把密码或私钥发送到其他主机。
func (s *Store) MergeForTest(id string, in ServerInput) (ServerConfig, error) {
	in = normalizeInput(in)
	var decrypted ServerConfig
	sameTarget := false
	s.mu.RLock()
	if id != "" {
		idx := slices.IndexFunc(s.servers, func(r storedServer) bool { return r.ID == id })
		if idx == -1 {
			s.mu.RUnlock()
			return ServerConfig{}, ErrNotFound
		}
		cfg, err := s.decryptRecord(s.servers[idx])
		if err != nil {
			s.mu.RUnlock()
			return ServerConfig{}, err
		}
		if strings.EqualFold(cfg.Host, in.Host) && cfg.Port == in.Port && cfg.ProxyServerID == in.ProxyServerID {
			decrypted = cfg
			sameTarget = true
		}
	}
	proxyErr := validateProxyLocked(id, in.ProxyServerID, s.servers)
	s.mu.RUnlock()
	if err := validateInput(in, sameTarget && decrypted.Password != "", sameTarget && decrypted.PrivateKey != ""); err != nil {
		return ServerConfig{}, err
	}
	if proxyErr != nil {
		return ServerConfig{}, proxyErr
	}
	cfg := ServerConfig{
		Host:          in.Host,
		Port:          in.Port,
		User:          in.User,
		AuthType:      in.AuthType,
		Password:      in.Password,
		PrivateKey:    in.PrivateKey,
		Passphrase:    in.Passphrase,
		SocketPath:    in.SocketPath,
		ProxyServerID: in.ProxyServerID,
	}
	if sameTarget {
		if cfg.Password == "" {
			cfg.Password = decrypted.Password
		}
		if strings.TrimSpace(in.PrivateKey) == "" {
			if cfg.PrivateKey == "" {
				cfg.PrivateKey = decrypted.PrivateKey
			}
			if cfg.Passphrase == "" {
				cfg.Passphrase = decrypted.Passphrase
			}
		}
	}
	return cfg, nil
}
