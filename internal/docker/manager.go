package docker

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"devdeck/internal/store"

	"golang.org/x/crypto/ssh"
)

// LocalServerID 标识本地 Docker Engine 实例。
const LocalServerID = "local"

type dialFlight struct {
	done   chan struct{}
	cancel context.CancelFunc
	client *Client
	err    error
}

type jumpDialFlight struct {
	done   chan struct{}
	cancel context.CancelFunc
	client *JumpSSHClient
	err    error
}

// Manager 按主机 ID 缓存 Docker 客户端与纯 SSH 跳板连接，归并并发拨号并处理失效剔除与关闭。
type Manager struct {
	store          *store.Store
	knownHostsPath string

	mu             sync.Mutex
	closed         bool
	clients        map[string]*Client
	connecting     map[string]*dialFlight
	jumps          map[string]*JumpSSHClient
	jumpConnecting map[string]*jumpDialFlight
	gens           map[string]uint64
}

// NewManager 创建由 st 提供远端 SSH 主机配置的客户端管理器。
func NewManager(st *store.Store) *Manager {
	return &Manager{
		store:          st,
		knownHostsPath: filepath.Join(st.DataDir(), "known_hosts"),
		clients:        make(map[string]*Client),
		connecting:     make(map[string]*dialFlight),
		jumps:          make(map[string]*JumpSSHClient),
		jumpConnecting: make(map[string]*jumpDialFlight),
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
	return m.store.Exists(id)
}

// GetClient 返回 serverID 对应的缓存 Docker 客户端；并发缓存未命中自动归并为单次 SSH 握手。
func (m *Manager) GetClient(ctx context.Context, serverID string) (*Client, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	var staleClosed *Client
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, errors.New("连接管理器已关闭")
	}
	if c, ok := m.clients[serverID]; ok {
		if !c.IsClosed() {
			c.touch()
			m.mu.Unlock()
			return c, nil
		}
		staleClosed = c
		delete(m.clients, serverID)
	}
	if fl, busy := m.connecting[serverID]; busy {
		m.mu.Unlock()
		if staleClosed != nil {
			_ = staleClosed.Close()
			m.cleanupUpstreamJumps(staleClosed.proxyServerID)
		}
		return m.awaitDialFlight(ctx, fl)
	}

	dialCtx, dialCancel := context.WithTimeout(context.Background(), 45*time.Second)
	fl := &dialFlight{
		done:   make(chan struct{}),
		cancel: dialCancel,
	}
	m.connecting[serverID] = fl
	gen := m.gens[serverID]
	m.mu.Unlock()

	if staleClosed != nil {
		_ = staleClosed.Close()
		m.cleanupUpstreamJumps(staleClosed.proxyServerID)
	}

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
				client, err = m.dialServer(dialCtx, serverID, cfg)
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
			m.cleanupUpstreamJumps("")
			return
		}
		if existing, ok := m.clients[serverID]; ok && !existing.IsClosed() {
			fl.client = existing
			close(fl.done)
			m.mu.Unlock()
			_ = client.Close()
			m.cleanupUpstreamJumps("")
			return
		}
		if m.closed || m.gens[serverID] != gen {
			fl.err = errors.New("主机配置已变更，请重试")
			close(fl.done)
			m.mu.Unlock()
			_ = client.Close()
			m.cleanupUpstreamJumps("")
			return
		}
		client.touch()
		m.clients[serverID] = client
		fl.client = client
		close(fl.done)
		m.mu.Unlock()
	}()

	return m.awaitDialFlight(ctx, fl)
}

func (m *Manager) awaitDialFlight(ctx context.Context, fl *dialFlight) (*Client, error) {
	select {
	case <-fl.done:
		return fl.client, fl.err
	case <-ctx.Done():
		// 短超时轮询请求退出时不强杀后台首次冷启动拨号，避免双跳高延迟握手被 10s 监控轮询反复打断。
		return nil, ctx.Err()
	}
}

func (m *Manager) getJumpClient(ctx context.Context, proxyID string, jumpCfg store.ServerConfig) (*JumpSSHClient, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, errors.New("连接管理器已关闭")
	}
	if jc, ok := m.jumps[proxyID]; ok {
		if !jc.IsClosed() {
			m.mu.Unlock()
			return jc, nil
		}
		delete(m.jumps, proxyID)
	}
	if fl, busy := m.jumpConnecting[proxyID]; busy {
		m.mu.Unlock()
		select {
		case <-fl.done:
			return fl.client, fl.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}

	dialCtx, dialCancel := context.WithTimeout(context.Background(), 20*time.Second)
	fl := &jumpDialFlight{
		done:   make(chan struct{}),
		cancel: dialCancel,
	}
	m.jumpConnecting[proxyID] = fl
	gen := m.gens[proxyID]
	m.mu.Unlock()

	go func() {
		defer dialCancel()
		jc, err := ConnectJumpSSH(dialCtx, jumpCfg, m.knownHostsPath)

		m.mu.Lock()
		if m.jumpConnecting[proxyID] == fl {
			delete(m.jumpConnecting, proxyID)
		}
		if err != nil {
			fl.err = err
			close(fl.done)
			m.mu.Unlock()
			return
		}
		if existing, ok := m.jumps[proxyID]; ok && !existing.IsClosed() {
			fl.client = existing
			close(fl.done)
			m.mu.Unlock()
			_ = jc.Close()
			return
		}
		if m.closed || m.gens[proxyID] != gen {
			fl.err = errors.New("跳板机配置已变更，请重试")
			close(fl.done)
			m.mu.Unlock()
			_ = jc.Close()
			return
		}
		m.jumps[proxyID] = jc
		fl.client = jc
		close(fl.done)
		m.mu.Unlock()
		// 立即复查一次引用关系，当场回收握手期间下游已取消或已删除留下的孤儿跳板连接。
		m.cleanupUpstreamJumps("")
	}()

	select {
	case <-fl.done:
		return fl.client, fl.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (m *Manager) evictBrokenJump(proxyID string, failed *JumpSSHClient) {
	m.mu.Lock()
	cur, ok := m.jumps[proxyID]
	if !ok || (failed != nil && cur != failed) {
		m.mu.Unlock()
		return
	}
	delete(m.jumps, proxyID)
	m.mu.Unlock()
	if cur != nil {
		_ = cur.Close()
	}
	if m.store != nil && proxyID != LocalServerID {
		for _, depID := range m.store.DependentServerIDs(proxyID) {
			m.evictBrokenClient(depID, nil)
		}
	}
}

func (m *Manager) probeJumpAlive(jc *JumpSSHClient) bool {
	if jc == nil || jc.IsClosed() || jc.sshClient == nil {
		return false
	}
	errCh := make(chan error, 1)
	go func() {
		_, _, err := jc.sshClient.SendRequest("keepalive@openssh.com", true, nil)
		errCh <- err
	}()
	timer := time.NewTimer(2 * time.Second)
	defer timer.Stop()
	select {
	case err := <-errCh:
		return err == nil
	case <-timer.C:
		return false
	}
}

func (m *Manager) cleanupUpstreamJumps(suspectProxyID string) {
	if m == nil {
		return
	}
	referenced := make(map[string]bool)
	m.mu.Lock()
	for srvID, c := range m.clients {
		if c == nil || c.IsClosed() {
			continue
		}
		if m.store != nil && srvID != LocalServerID && !m.store.Exists(srvID) {
			continue
		}
		if c.proxyServerID != "" {
			referenced[c.proxyServerID] = true
		}
	}
	for srvID := range m.connecting {
		if m.store != nil && srvID != LocalServerID {
			if cfg, err := m.store.Get(srvID); err == nil {
				if pid := strings.TrimSpace(cfg.ProxyServerID); pid != "" {
					referenced[pid] = true
				}
			}
		}
	}

	var toClose []*JumpSSHClient
	for jid, jc := range m.jumps {
		if jc == nil || jc.IsClosed() || !referenced[jid] {
			delete(m.jumps, jid)
			if jc != nil {
				toClose = append(toClose, jc)
			}
		}
	}
	var suspectJC *JumpSSHClient
	if suspectProxyID != "" {
		suspectJC = m.jumps[suspectProxyID]
	}
	m.mu.Unlock()

	for _, jc := range toClose {
		_ = jc.Close()
	}
	if suspectJC != nil && !m.probeJumpAlive(suspectJC) {
		m.evictBrokenJump(suspectProxyID, suspectJC)
	}
}

func (m *Manager) validateProxyJumpConfig(selfID string, cfg store.ServerConfig) (string, store.ServerConfig, error) {
	proxyID := strings.TrimSpace(cfg.ProxyServerID)
	if proxyID == "" {
		return "", store.ServerConfig{}, nil
	}
	if proxyID == LocalServerID || (selfID != "" && proxyID == selfID) {
		return "", store.ServerConfig{}, &BadInputError{Message: "SSH 跳板机配置无效"}
	}
	if m.store == nil {
		return "", store.ServerConfig{}, errors.New("未配置主机存储，无法解析跳板机")
	}
	jumpCfg, err := m.store.Get(proxyID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return "", store.ServerConfig{}, &BadInputError{Message: "所选 SSH 跳板机不存在"}
		}
		return "", store.ServerConfig{}, fmt.Errorf("读取跳板机配置失败: %w", err)
	}
	if strings.TrimSpace(jumpCfg.ProxyServerID) != "" {
		return "", store.ServerConfig{}, &BadInputError{Message: "SSH 跳板机不支持多级嵌套"}
	}
	return proxyID, jumpCfg, nil
}

func (m *Manager) dialServer(ctx context.Context, selfID string, cfg store.ServerConfig) (*Client, error) {
	proxyID, jumpCfg, err := m.validateProxyJumpConfig(selfID, cfg)
	if err != nil {
		return nil, err
	}
	if proxyID == "" {
		return ConnectSSH(ctx, cfg, m.knownHostsPath)
	}

	jumpClient, err := m.getJumpClient(ctx, proxyID, jumpCfg)
	if err != nil {
		return nil, fmt.Errorf("连接跳板机 (%s:%d) 失败: %w", jumpCfg.Host, jumpCfg.Port, err)
	}

	scopedKey := ScopedKnownHostKey(jumpCfg.Host, jumpCfg.Port, cfg.Host, cfg.Port)
	var dialTransportErr error
	client, err := ConnectSSHWithOptions(ctx, cfg, m.knownHostsPath, func(dCtx context.Context, addr string) (net.Conn, error) {
		conn, dErr := jumpClient.DialRemoteTCP(dCtx, addr)
		if dErr != nil {
			dialTransportErr = dErr
		}
		return conn, dErr
	}, scopedKey)
	if err != nil && dialTransportErr != nil && isBrokenTransportErr(dialTransportErr) && ctx.Err() == nil {
		m.evictBrokenJump(proxyID, jumpClient)
		jumpClient2, err2 := m.getJumpClient(ctx, proxyID, jumpCfg)
		if err2 != nil {
			m.cleanupUpstreamJumps(proxyID)
			return nil, fmt.Errorf("重连跳板机 (%s:%d) 失败: %w", jumpCfg.Host, jumpCfg.Port, err2)
		}
		client, err = ConnectSSHWithOptions(ctx, cfg, m.knownHostsPath, jumpClient2.DialRemoteTCP, scopedKey)
	}
	if err != nil {
		m.cleanupUpstreamJumps(proxyID)
		return nil, err
	}
	if client != nil {
		client.proxyServerID = proxyID
	}
	return client, nil
}

// Invalidate 在配置变更、删除或重置指纹后递增代数、取消在途拨号并关闭缓存客户端（含跳板传输与下游主机）。
func (m *Manager) Invalidate(serverID string) {
	m.invalidateVisited(serverID, make(map[string]bool))
	m.cleanupUpstreamJumps("")
}

func (m *Manager) invalidateVisited(serverID string, visited map[string]bool) {
	if serverID == "" || visited[serverID] {
		return
	}
	visited[serverID] = true

	m.mu.Lock()
	m.gens[serverID]++
	if fl, busy := m.connecting[serverID]; busy {
		delete(m.connecting, serverID)
		if fl.cancel != nil {
			fl.cancel()
		}
	}
	if jfl, jBusy := m.jumpConnecting[serverID]; jBusy {
		delete(m.jumpConnecting, serverID)
		if jfl.cancel != nil {
			jfl.cancel()
		}
	}
	c, ok := m.clients[serverID]
	delete(m.clients, serverID)
	jc, jOk := m.jumps[serverID]
	delete(m.jumps, serverID)
	m.mu.Unlock()

	if ok && c != nil {
		_ = c.Close()
	}
	if jOk && jc != nil {
		_ = jc.Close()
	}

	if m.store != nil && serverID != LocalServerID {
		for _, depID := range m.store.DependentServerIDs(serverID) {
			m.invalidateVisited(depID, visited)
		}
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
	var upstreamProxyID string
	if cur != nil {
		upstreamProxyID = cur.proxyServerID
		_ = cur.Close()
	}
	if m.store != nil && serverID != LocalServerID {
		for _, depID := range m.store.DependentServerIDs(serverID) {
			m.evictBrokenClient(depID, nil)
		}
	}
	m.cleanupUpstreamJumps(upstreamProxyID)
}

// TestConnection 建立临时 SSH 连接并返回 Docker Engine 信息（绝不将临时跳板连接写入长连接缓存）。
func (m *Manager) TestConnection(ctx context.Context, cfg store.ServerConfig) (ServerInfo, error) {
	proxyID, jumpCfg, err := m.validateProxyJumpConfig("", cfg)
	if err != nil {
		return ServerInfo{}, err
	}
	if proxyID == "" {
		c, err := ConnectSSH(ctx, cfg, m.knownHostsPath)
		if err != nil {
			return ServerInfo{}, err
		}
		defer c.Close()
		return c.Info(ctx)
	}

	tempJump, err := ConnectJumpSSH(ctx, jumpCfg, m.knownHostsPath)
	if err != nil {
		return ServerInfo{}, fmt.Errorf("连接跳板机 (%s:%d) 失败: %w", jumpCfg.Host, jumpCfg.Port, err)
	}
	defer tempJump.Close()

	scopedKey := ScopedKnownHostKey(jumpCfg.Host, jumpCfg.Port, cfg.Host, cfg.Port)
	c, err := ConnectSSHWithOptions(ctx, cfg, m.knownHostsPath, tempJump.DialRemoteTCP, scopedKey)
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
	var openChErr *ssh.OpenChannelError
	if errors.As(err, &openChErr) {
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

// InvalidateClientIfBroken 当 err 表明传输断开且缓存实例仍为 failed 时将其安全剔除。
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

func (m *Manager) collectWithDependents(ids []string) []string {
	var out []string
	add := func(id string) {
		if id != "" && !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	for _, id := range ids {
		add(id)
		if m.store != nil {
			for _, dep := range m.store.DependentServerIDs(id) {
				add(dep)
			}
		}
	}
	return out
}

// ResetHostKey 移除已保存主机在本地 known_hosts 中的指纹（含跳板作用域指纹），返回已失效的主机 ID 列表。
func (m *Manager) ResetHostKey(serverID string) (bool, []string, error) {
	if serverID == "" || serverID == LocalServerID {
		return false, nil, &BadInputError{Message: "本机 Docker 无需重置 SSH 主机指纹"}
	}
	cfg, err := m.store.Get(serverID)
	if err != nil {
		return false, nil, err
	}
	if strings.TrimSpace(cfg.ProxyServerID) != "" {
		if jumpCfg, jErr := m.store.Get(cfg.ProxyServerID); jErr == nil {
			scopedKey := ScopedKnownHostKey(jumpCfg.Host, jumpCfg.Port, cfg.Host, cfg.Port)
			return m.ResetHostKeyByAddr(cfg.Host, cfg.Port, scopedKey)
		}
	}
	return m.ResetHostKeyByAddr(cfg.Host, cfg.Port, "")
}

// ResetHostKeyByAddr 按可选作用域指纹键或主机地址与端口移除 known_hosts 指纹，并级联失效相关连接。
func (m *Manager) ResetHostKeyByAddr(host string, port int, scopedKey string) (bool, []string, error) {
	var (
		removed bool
		err     error
		target  string
	)
	if strings.TrimSpace(scopedKey) != "" {
		target = strings.ToLower(strings.TrimSpace(scopedKey))
		removed, err = RemoveKnownHostKey(m.knownHostsPath, target)
	} else {
		removed, err = RemoveKnownHost(m.knownHostsPath, host, port)
		target = strings.ToLower(net.JoinHostPort(strings.TrimSpace(host), strconv.Itoa(port)))
	}
	if err != nil {
		return false, nil, err
	}

	var matched []string
	if m.store != nil {
		list := m.store.List()
		byID := make(map[string]store.ServerView, len(list))
		for _, s := range list {
			byID[s.ID] = s
		}
		for _, srv := range list {
			var srvKey string
			if srv.ProxyServerID != "" {
				if jumpView, ok := byID[srv.ProxyServerID]; ok {
					srvKey = ScopedKnownHostKey(jumpView.Host, jumpView.Port, srv.Host, srv.Port)
				}
			} else {
				srvKey = ScopedKnownHostKey("", 0, srv.Host, srv.Port)
			}
			if srvKey == target {
				matched = append(matched, srv.ID)
				m.Invalidate(srv.ID)
			}
		}
	}
	return removed, m.collectWithDependents(matched), nil
}

// TrimIdle 先休眠所有客户端上空闲的 SFTP 子系统会话，再安全淘汰关闭无任何在途通道/流且空闲超过 maxIdle 的客户端，并级联清理孤儿跳板连接。
func (m *Manager) TrimIdle(maxIdle time.Duration) {
	if m == nil || maxIdle <= 0 {
		return
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	snapshot := make(map[string]*Client, len(m.clients))
	for id, c := range m.clients {
		if c != nil {
			snapshot[id] = c
		}
	}
	m.mu.Unlock()

	sftpMaxIdle := min(maxIdle, 3*time.Minute)
	for _, c := range snapshot {
		c.evictIdleSFTP(sftpMaxIdle)
		if !c.isBusy() && (c.IsClosed() || c.idleDuration() >= maxIdle) {
			c.httpClient.CloseIdleConnections()
		}
	}

	var evicted []*Client
	m.mu.Lock()
	if !m.closed {
		for id, c := range snapshot {
			cur, ok := m.clients[id]
			if !ok || cur != c {
				continue
			}
			if c.isBusy() {
				continue
			}
			if !c.IsClosed() && c.idleDuration() < maxIdle {
				continue
			}
			delete(m.clients, id)
			evicted = append(evicted, c)
		}
	}
	m.mu.Unlock()

	for _, c := range evicted {
		_ = c.Close()
	}
	m.cleanupUpstreamJumps("")
}

// CloseAll 关闭所有缓存的 Docker 客户端、跳板传输与在途拨号。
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
	for id, jfl := range m.jumpConnecting {
		m.gens[id]++
		delete(m.jumpConnecting, id)
		if jfl.cancel != nil {
			jfl.cancel()
		}
	}
	list := make([]*Client, 0, len(m.clients))
	for id, c := range m.clients {
		m.gens[id]++
		list = append(list, c)
		delete(m.clients, id)
	}
	jList := make([]*JumpSSHClient, 0, len(m.jumps))
	for id, jc := range m.jumps {
		m.gens[id]++
		jList = append(jList, jc)
		delete(m.jumps, id)
	}
	m.mu.Unlock()
	for _, c := range list {
		_ = c.Close()
	}
	for _, jc := range jList {
		_ = jc.Close()
	}
}
