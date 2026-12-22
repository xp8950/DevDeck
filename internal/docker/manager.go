package docker

import (
	"context"
	"errors"
	"io"
	"net"
	"path/filepath"
	"strings"
	"sync"
	"syscall"

	"devdeck/internal/store"
)

// LocalServerID 标识本地 Docker Engine 实例。
const LocalServerID = "local"

// Manager 按主机 ID 缓存 Docker 客户端，并处理失效剔除与关闭。
type Manager struct {
	store          *store.Store
	knownHostsPath string

	mu      sync.Mutex
	clients map[string]*Client
	gens    map[string]uint64
}

// NewManager 创建由 st 提供远端 SSH 主机配置的客户端管理器。
func NewManager(st *store.Store) *Manager {
	return &Manager{
		store:          st,
		knownHostsPath: filepath.Join(st.DataDir(), "known_hosts"),
		clients:        make(map[string]*Client),
		gens:           make(map[string]uint64),
	}
}

// GetClient 返回 serverID 对应的缓存 Docker 客户端，未命中时按需建立连接。
func (m *Manager) GetClient(ctx context.Context, serverID string) (*Client, error) {
	m.mu.Lock()
	if c, ok := m.clients[serverID]; ok {
		m.mu.Unlock()
		return c, nil
	}
	gen := m.gens[serverID]
	m.mu.Unlock()

	var client *Client
	if serverID == LocalServerID || serverID == "" {
		client = ConnectLocal()
	} else {
		cfg, err := m.store.Get(serverID)
		if err != nil {
			return nil, err
		}
		client, err = ConnectSSH(ctx, cfg, m.knownHostsPath)
		if err != nil {
			return nil, err
		}
	}

	m.mu.Lock()
	if existing, ok := m.clients[serverID]; ok {
		m.mu.Unlock()
		_ = client.Close()
		return existing, nil
	}
	// 若拨号期间发生 Invalidate（更新或删除主机），丢弃旧连接避免重新缓存脏凭据。
	if m.gens[serverID] != gen {
		m.mu.Unlock()
		_ = client.Close()
		return nil, errors.New("主机配置已变更，请重试")
	}
	m.clients[serverID] = client
	m.mu.Unlock()
	return client, nil
}

// SetClient 注册或替换 serverID 对应的缓存客户端（用于自定义或模拟传输）。
func (m *Manager) SetClient(serverID string, client *Client) {
	m.mu.Lock()
	old, existed := m.clients[serverID]
	m.gens[serverID]++
	if client == nil {
		delete(m.clients, serverID)
	} else {
		m.clients[serverID] = client
	}
	m.mu.Unlock()
	if existed && old != nil && old != client {
		_ = old.Close()
	}
}

// Invalidate 在配置变更、删除或传输失败后关闭并移除缓存客户端。
func (m *Manager) Invalidate(serverID string) {
	m.mu.Lock()
	m.gens[serverID]++
	c, ok := m.clients[serverID]
	delete(m.clients, serverID)
	m.mu.Unlock()
	if ok {
		_ = c.Close()
	}
}

// TestConnection 建立临时 SSH 连接并返回 Docker Engine 信息。
func (m *Manager) TestConnection(ctx context.Context, cfg store.ServerConfig) (ServerInfo, error) {
	c, err := ConnectSSH(ctx, cfg, m.knownHostsPath)
	if err != nil {
		return ServerInfo{}, err
	}
	defer c.Close()
	return c.Info(ctx)
}

// InvalidateIfBroken 当 err 表明传输断开时剔除缓存的远端 SSH 客户端。
func (m *Manager) InvalidateIfBroken(serverID string, err error) {
	if err == nil || serverID == "" || serverID == LocalServerID {
		return
	}
	if errors.Is(err, io.EOF) ||
		errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, net.ErrClosed) ||
		errors.Is(err, syscall.ECONNRESET) ||
		errors.Is(err, syscall.EPIPE) {
		m.Invalidate(serverID)
		return
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "broken pipe") ||
		strings.Contains(msg, "connection reset by peer") ||
		strings.Contains(msg, "unexpected eof") ||
		strings.Contains(msg, "use of closed network connection") ||
		strings.Contains(msg, "connection lost") ||
		strings.Contains(msg, "no connection") ||
		strings.Contains(msg, "ssh: disconnect") ||
		strings.Contains(msg, "ssh: handshake failed") {
		m.Invalidate(serverID)
	}
}

// RunSSHCommand 在已配置的 SSH 主机上执行 shell 命令。
func (m *Manager) RunSSHCommand(ctx context.Context, serverID, cmd string) (string, error) {
	c, err := m.GetClient(ctx, serverID)
	if err != nil {
		return "", err
	}
	out, err := c.RunCommand(ctx, cmd)
	if err != nil {
		m.InvalidateIfBroken(serverID, err)
	}
	return out, err
}

// CloseAll 关闭所有缓存的 Docker 客户端及底层 SSH 会话。
func (m *Manager) CloseAll() {
	m.mu.Lock()
	list := make([]*Client, 0, len(m.clients))
	for id, c := range m.clients {
		list = append(list, c)
		delete(m.clients, id)
	}
	m.mu.Unlock()
	for _, c := range list {
		_ = c.Close()
	}
}
