package docker

import (
	"context"
	"errors"
	"io"
	"net"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"devdeck/internal/store"
)

// LocalServerID 标识本地 Docker Engine 实例。
const LocalServerID = "local"

type dialFlight struct {
	done    chan struct{}
	cancel  context.CancelFunc
	waiters int
	client  *Client
	err     error
}

// Manager 按主机 ID 缓存 Docker 客户端，归并并发拨号并处理失效剔除与关闭。
type Manager struct {
	store          *store.Store
	knownHostsPath string

	mu         sync.Mutex
	closed     bool
	clients    map[string]*Client
	connecting map[string]*dialFlight
	gens       map[string]uint64
}

// NewManager 创建由 st 提供远端 SSH 主机配置的客户端管理器。
func NewManager(st *store.Store) *Manager {
	return &Manager{
		store:          st,
		knownHostsPath: filepath.Join(st.DataDir(), "known_hosts"),
		clients:        make(map[string]*Client),
		connecting:     make(map[string]*dialFlight),
		gens:           make(map[string]uint64),
	}
}

// HasServer 返回指定 serverID 是否为本机 Docker 或仍存在于配置存储中的有效 SSH 主机。
func (m *Manager) HasServer(serverID string) bool {
	id := strings.TrimSpace(serverID)
	if id == "" {
		return false
	}
	if id == LocalServerID {
		return true
	}
	if m == nil || m.store == nil {
		return false
	}
	_, err := m.store.Get(id)
	return err == nil
}

// GetClient 返回 serverID 对应的缓存 Docker 客户端；并发缓存未命中自动归并为单次 SSH 握手。
func (m *Manager) GetClient(ctx context.Context, serverID string) (*Client, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, errors.New("连接管理器已关闭")
	}
	if c, ok := m.clients[serverID]; ok {
		if !c.IsClosed() {
			m.mu.Unlock()
			return c, nil
		}
		delete(m.clients, serverID)
	}
	if fl, busy := m.connecting[serverID]; busy {
		fl.waiters++
		m.mu.Unlock()
		return m.awaitDialFlight(ctx, serverID, fl)
	}

	dialCtx, dialCancel := context.WithTimeout(context.Background(), 30*time.Second)
	fl := &dialFlight{
		done:    make(chan struct{}),
		cancel:  dialCancel,
		waiters: 1,
	}
	m.connecting[serverID] = fl
	gen := m.gens[serverID]
	m.mu.Unlock()

	go func() {
		defer dialCancel()
		var (
			client *Client
			err    error
		)
		if serverID == LocalServerID || serverID == "" {
			client = ConnectLocal()
		} else {
			var cfg store.ServerConfig
			cfg, err = m.store.Get(serverID)
			if err == nil {
				client, err = ConnectSSH(dialCtx, cfg, m.knownHostsPath)
			}
		}

		m.mu.Lock()
		if m.connecting[serverID] == fl {
			delete(m.connecting, serverID)
		}
		if err != nil {
			fl.err = err
			close(fl.done)
			m.mu.Unlock()
			return
		}
		if existing, ok := m.clients[serverID]; ok && !existing.IsClosed() {
			fl.client = existing
			close(fl.done)
			m.mu.Unlock()
			_ = client.Close()
			return
		}
		// 仅当拨号期间管理器已关闭或主机配置/指纹被更新（gens 变化）时丢弃新连接。
		if m.closed || m.gens[serverID] != gen {
			fl.err = errors.New("主机配置已变更，请重试")
			close(fl.done)
			m.mu.Unlock()
			_ = client.Close()
			return
		}
		m.clients[serverID] = client
		fl.client = client
		close(fl.done)
		m.mu.Unlock()
	}()

	return m.awaitDialFlight(ctx, serverID, fl)
}

func (m *Manager) awaitDialFlight(ctx context.Context, serverID string, fl *dialFlight) (*Client, error) {
	select {
	case <-fl.done:
		return fl.client, fl.err
	case <-ctx.Done():
		m.mu.Lock()
		fl.waiters--
		if fl.waiters <= 0 {
			if m.connecting[serverID] == fl {
				delete(m.connecting, serverID)
			}
			if fl.cancel != nil {
				fl.cancel()
			}
		}
		m.mu.Unlock()
		return nil, ctx.Err()
	}
}

// SetClient 注册或替换 serverID 对应的缓存客户端（用于自定义或模拟传输）。
func (m *Manager) SetClient(serverID string, client *Client) {
	m.mu.Lock()
	old, existed := m.clients[serverID]
	m.gens[serverID]++
	if fl, busy := m.connecting[serverID]; busy {
		delete(m.connecting, serverID)
		if fl.cancel != nil {
			fl.cancel()
		}
	}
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

// Invalidate 在配置变更、删除或重置指纹后递增代数、取消在途拨号并关闭缓存客户端。
func (m *Manager) Invalidate(serverID string) {
	m.mu.Lock()
	m.gens[serverID]++
	if fl, busy := m.connecting[serverID]; busy {
		delete(m.connecting, serverID)
		if fl.cancel != nil {
			fl.cancel()
		}
	}
	c, ok := m.clients[serverID]
	delete(m.clients, serverID)
	m.mu.Unlock()
	if ok && c != nil {
		_ = c.Close()
	}
}

func (m *Manager) evictBrokenClient(serverID string, failed *Client) {
	m.mu.Lock()
	cur, ok := m.clients[serverID]
	if !ok || (failed != nil && cur != failed) {
		m.mu.Unlock()
		return
	}
	delete(m.clients, serverID)
	m.mu.Unlock()
	if cur != nil {
		_ = cur.Close()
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

func isBrokenTransportErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, io.EOF) ||
		errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, net.ErrClosed) ||
		errors.Is(err, syscall.ECONNRESET) ||
		errors.Is(err, syscall.EPIPE) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "broken pipe") ||
		strings.Contains(msg, "connection reset by peer") ||
		strings.Contains(msg, "unexpected eof") ||
		strings.Contains(msg, "use of closed network connection") ||
		strings.Contains(msg, "connection lost") ||
		strings.Contains(msg, "no connection") ||
		strings.Contains(msg, "ssh: disconnect") ||
		strings.Contains(msg, "ssh: handshake failed")
}

// InvalidateClientIfBroken 当 err 表明传输断开且缓存实例仍为 failed 时将其安全剔除，避免误杀并发重连的新实例。
func (m *Manager) InvalidateClientIfBroken(serverID string, failed *Client, err error) {
	if err == nil || serverID == "" || serverID == LocalServerID {
		return
	}
	if isBrokenTransportErr(err) {
		m.evictBrokenClient(serverID, failed)
	}
}

// InvalidateIfBroken 当 err 表明传输断开时剔除缓存的远端 SSH 客户端。
func (m *Manager) InvalidateIfBroken(serverID string, err error) {
	m.InvalidateClientIfBroken(serverID, nil, err)
}

// RunSSHCommand 在已配置的 SSH 主机上执行 shell 命令。
func (m *Manager) RunSSHCommand(ctx context.Context, serverID, cmd string) (string, error) {
	c, err := m.GetClient(ctx, serverID)
	if err != nil {
		return "", err
	}
	out, err := c.RunCommand(ctx, cmd)
	if err != nil {
		m.InvalidateClientIfBroken(serverID, c, err)
	}
	return out, err
}

// ResetHostKey 移除已保存主机在本地 known_hosts 中的指纹，并失效所有指向同一 host:port 的缓存连接。
func (m *Manager) ResetHostKey(serverID string) (bool, error) {
	if serverID == "" || serverID == LocalServerID {
		return false, &BadInputError{Message: "本机 Docker 无需重置 SSH 主机指纹"}
	}
	cfg, err := m.store.Get(serverID)
	if err != nil {
		return false, err
	}
	return m.ResetHostKeyByAddr(cfg.Host, cfg.Port)
}

// ResetHostKeyByAddr 按主机地址与端口移除 known_hosts 中的指纹，并失效所有指向该地址的缓存连接。
func (m *Manager) ResetHostKeyByAddr(host string, port int) (bool, error) {
	removed, err := RemoveKnownHost(m.knownHostsPath, host, port)
	if err != nil {
		return false, err
	}
	target := strings.ToLower(net.JoinHostPort(strings.TrimSpace(host), strconv.Itoa(port)))
	for _, srv := range m.store.List() {
		if strings.ToLower(net.JoinHostPort(strings.TrimSpace(srv.Host), strconv.Itoa(srv.Port))) == target {
			m.Invalidate(srv.ID)
		}
	}
	return removed, nil
}

// CloseAll 关闭所有缓存的 Docker 客户端、取消在途拨号并释放底层 SSH 会话。
func (m *Manager) CloseAll() {
	m.mu.Lock()
	m.closed = true
	for id, fl := range m.connecting {
		m.gens[id]++
		delete(m.connecting, id)
		if fl.cancel != nil {
			fl.cancel()
		}
	}
	list := make([]*Client, 0, len(m.clients))
	for id, c := range m.clients {
		m.gens[id]++
		list = append(list, c)
		delete(m.clients, id)
	}
	m.mu.Unlock()
	for _, c := range list {
		_ = c.Close()
	}
}
