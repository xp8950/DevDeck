package docker

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"devdeck/internal/store"
)

const (
	maxActiveTunnels      = 64
	maxConnsPerTunnel     = 128
	tunnelDialTimeout     = 12 * time.Second
	defaultTunnelLoopback = "127.0.0.1"
)

// tunnelHalfCloseTimeout 控制端口转发在一端发送 EOF 后的对端半开读超时上限。
var tunnelHalfCloseTimeout = 15 * time.Second

// ErrTunnelNotFound 表示指定的本地端口转发隧道不存在或已关闭。
var ErrTunnelNotFound = errors.New("端口转发隧道不存在")

// TunnelCreateInput 定义创建 SSH 本地端口转发隧道的请求参数。
type TunnelCreateInput struct {
	RemoteHost string `json:"remoteHost"`
	RemotePort int    `json:"remotePort"`
	LocalPort  int    `json:"localPort,omitempty"`
	Label      string `json:"label,omitempty"`
}

// TunnelView 描述一条活跃的本机回环 SSH 端口转发隧道及其实时统计。
type TunnelView struct {
	ID          string `json:"id"`
	ServerID    string `json:"serverId"`
	ServerName  string `json:"serverName"`
	Label       string `json:"label,omitempty"`
	LocalAddr   string `json:"localAddr"`
	LocalPort   int    `json:"localPort"`
	RemoteHost  string `json:"remoteHost"`
	RemotePort  int    `json:"remotePort"`
	ActiveConns int64  `json:"activeConns"`
	TotalBytes  uint64 `json:"totalBytes"`
	CreatedAt   string `json:"createdAt"`
	LastError   string `json:"lastError,omitempty"`
}

type activeTunnel struct {
	id          string
	serverID    string
	label       string
	localAddr   string
	localPort   int
	remoteHost  string
	remotePort  int
	createdAt   string
	ln          net.Listener
	ctx         context.Context
	cancel      context.CancelFunc
	activeConns atomic.Int64
	totalBytes  atomic.Uint64

	connMu    sync.Mutex
	closed    bool
	conns     map[io.Closer]struct{}
	lastError string
}

func (t *activeTunnel) toView(serverName string) TunnelView {
	t.connMu.Lock()
	lastErr := t.lastError
	t.connMu.Unlock()
	return TunnelView{
		ID:          t.id,
		ServerID:    t.serverID,
		ServerName:  serverName,
		Label:       t.label,
		LocalAddr:   t.localAddr,
		LocalPort:   t.localPort,
		RemoteHost:  t.remoteHost,
		RemotePort:  t.remotePort,
		ActiveConns: t.activeConns.Load(),
		TotalBytes:  t.totalBytes.Load(),
		CreatedAt:   t.createdAt,
		LastError:   lastErr,
	}
}

func (t *activeTunnel) setLastError(msg string) {
	t.connMu.Lock()
	t.lastError = msg
	t.connMu.Unlock()
}

func (t *activeTunnel) isClosed() bool {
	t.connMu.Lock()
	closed := t.closed
	t.connMu.Unlock()
	return closed
}

func (t *activeTunnel) trackConn(c io.Closer) bool {
	t.connMu.Lock()
	defer t.connMu.Unlock()
	if t.closed {
		return false
	}
	t.conns[c] = struct{}{}
	return true
}

func (t *activeTunnel) untrackConn(c io.Closer) {
	t.connMu.Lock()
	delete(t.conns, c)
	t.connMu.Unlock()
}

func (t *activeTunnel) close() {
	t.connMu.Lock()
	if t.closed {
		t.connMu.Unlock()
		return
	}
	t.closed = true
	conns := make([]io.Closer, 0, len(t.conns))
	for c := range t.conns {
		conns = append(conns, c)
	}
	t.conns = nil
	cancel := t.cancel
	t.connMu.Unlock()

	if cancel != nil {
		cancel()
	}
	_ = t.ln.Close()
	for _, c := range conns {
		_ = c.Close()
	}
}

// TunnelManager 管理绑定在 127.0.0.1 上的 SSH 本地端口转发隧道生命周期。
type TunnelManager struct {
	mgr *Manager
	st  *store.Store

	mu      sync.Mutex
	closed  bool
	tunnels map[string]*activeTunnel
}

// NewTunnelManager 创建绑定到连接管理器与主机配置存储的端口转发管理器。
func NewTunnelManager(mgr *Manager, st *store.Store) *TunnelManager {
	return &TunnelManager{
		mgr:     mgr,
		st:      st,
		tunnels: make(map[string]*activeTunnel),
	}
}

func (tm *TunnelManager) resolveServerName(serverID string) string {
	if tm.st != nil {
		for _, srv := range tm.st.List() {
			if srv.ID == serverID {
				return srv.Name
			}
		}
	}
	return serverID
}

// List 返回当前所有活跃的 SSH 本地端口转发隧道（按创建时间正序）。
func (tm *TunnelManager) List() []TunnelView {
	tm.mu.Lock()
	items := make([]*activeTunnel, 0, len(tm.tunnels))
	for _, t := range tm.tunnels {
		items = append(items, t)
	}
	tm.mu.Unlock()

	nameMap := make(map[string]string)
	if tm.st != nil {
		for _, srv := range tm.st.List() {
			nameMap[srv.ID] = srv.Name
		}
	}

	out := make([]TunnelView, 0, len(items))
	for _, t := range items {
		name := nameMap[t.serverID]
		if name == "" {
			name = t.serverID
		}
		out = append(out, t.toView(name))
	}
	slices.SortFunc(out, func(a, b TunnelView) int {
		if d := cmp.Compare(a.CreatedAt, b.CreatedAt); d != 0 {
			return d
		}
		return cmp.Compare(a.ID, b.ID)
	})
	return out
}

// Start 在本机 127.0.0.1 上启动一条转发至指定 SSH 主机远端目标端口的安全隧道。
func (tm *TunnelManager) Start(ctx context.Context, serverID string, in TunnelCreateInput) (TunnelView, error) {
	serverID = strings.TrimSpace(serverID)
	if serverID == "" || serverID == LocalServerID {
		return TunnelView{}, &BadInputError{Message: "SSH 端口转发仅支持远程 SSH 主机"}
	}
	if in.RemotePort < 1 || in.RemotePort > 65535 {
		return TunnelView{}, &BadInputError{Message: "远端端口须在 1–65535 之间"}
	}
	if in.LocalPort < 0 || in.LocalPort > 65535 {
		return TunnelView{}, &BadInputError{Message: "本机端口须在 1–65535 之间（留空或 0 为自动分配）"}
	}
	remoteHost := strings.TrimSpace(in.RemoteHost)
	if remoteHost == "" {
		remoteHost = defaultTunnelLoopback
	}
	remoteHost = strings.Trim(remoteHost, "[]")
	if strings.ContainsAny(remoteHost, " \t\r\n\x00/\\@") {
		return TunnelView{}, &BadInputError{Message: "远端目标地址包含非法字符"}
	}
	label := strings.TrimSpace(in.Label)
	if len([]rune(label)) > 64 {
		label = string([]rune(label)[:64])
	}

	if tm.mgr == nil {
		return TunnelView{}, errors.New("连接管理器未初始化")
	}
	c, err := tm.mgr.GetClient(ctx, serverID)
	if err != nil {
		return TunnelView{}, err
	}
	if !c.SupportsTunnel() {
		return TunnelView{}, &BadInputError{Message: "当前主机连接不支持 SSH 端口转发"}
	}

	tm.mu.Lock()
	if tm.closed {
		tm.mu.Unlock()
		return TunnelView{}, errors.New("端口转发服务已关闭")
	}
	// 相同主机 + 远端地址端口（且未强制指定另一个不同本机端口）时直接幂等复用已有隧道。
	if existing := tm.findReusableTunnelLocked(serverID, remoteHost, in.RemotePort, in.LocalPort); existing != nil {
		srvName := tm.resolveServerName(serverID)
		view := existing.toView(srvName)
		tm.mu.Unlock()
		return view, nil
	}
	if len(tm.tunnels) >= maxActiveTunnels {
		tm.mu.Unlock()
		return TunnelView{}, &BadInputError{Message: fmt.Sprintf("同时开启的端口转发隧道不能超过 %d 条", maxActiveTunnels)}
	}
	tm.mu.Unlock()

	// 严格仅绑定本机回环 127.0.0.1，绝不向局域网暴露远端内网端口。
	var ln net.Listener
	if in.LocalPort > 0 {
		bindAddr := net.JoinHostPort(defaultTunnelLoopback, strconv.Itoa(in.LocalPort))
		ln, err = net.Listen("tcp", bindAddr)
		if err != nil {
			return TunnelView{}, &BadInputError{
				Code:    "port_in_use",
				Message: fmt.Sprintf("本机端口 127.0.0.1:%d 已被占用，请更换端口或留空自动分配", in.LocalPort),
			}
		}
	} else {
		preferred := net.JoinHostPort(defaultTunnelLoopback, strconv.Itoa(in.RemotePort))
		ln, err = net.Listen("tcp", preferred)
		if err != nil {
			ln, err = net.Listen("tcp", net.JoinHostPort(defaultTunnelLoopback, "0"))
			if err != nil {
				return TunnelView{}, fmt.Errorf("分配本机回环监听端口失败: %w", err)
			}
		}
	}

	actualPort := ln.Addr().(*net.TCPAddr).Port
	tunCtx, tunCancel := context.WithCancel(context.Background())
	tun := &activeTunnel{
		id:         "tun-" + randomSuffix(),
		serverID:   serverID,
		label:      label,
		localAddr:  net.JoinHostPort(defaultTunnelLoopback, strconv.Itoa(actualPort)),
		localPort:  actualPort,
		remoteHost: remoteHost,
		remotePort: in.RemotePort,
		createdAt:  time.Now().UTC().Format(time.RFC3339Nano),
		ln:         ln,
		ctx:        tunCtx,
		cancel:     tunCancel,
		conns:      make(map[io.Closer]struct{}),
	}

	tm.mu.Lock()
	if tm.closed {
		tm.mu.Unlock()
		tunCancel()
		_ = ln.Close()
		return TunnelView{}, errors.New("端口转发服务已关闭")
	}
	if tm.st != nil && !tm.st.Exists(serverID) {
		tm.mu.Unlock()
		tunCancel()
		_ = ln.Close()
		return TunnelView{}, store.ErrNotFound
	}
	// 二次检查并发建同一目标隧道的竞态
	if existing := tm.findReusableTunnelLocked(serverID, remoteHost, in.RemotePort, in.LocalPort); existing != nil {
		srvName := tm.resolveServerName(serverID)
		view := existing.toView(srvName)
		tm.mu.Unlock()
		tunCancel()
		_ = ln.Close()
		return view, nil
	}
	tm.tunnels[tun.id] = tun
	tm.mu.Unlock()

	go tm.acceptLoop(tun)
	return tun.toView(tm.resolveServerName(serverID)), nil
}

func (tm *TunnelManager) findReusableTunnelLocked(serverID, remoteHost string, remotePort, localPort int) *activeTunnel {
	for _, existing := range tm.tunnels {
		if existing.serverID == serverID &&
			strings.EqualFold(existing.remoteHost, remoteHost) &&
			existing.remotePort == remotePort &&
			(localPort == 0 || existing.localPort == localPort) {
			return existing
		}
	}
	return nil
}

func (tm *TunnelManager) acceptLoop(tun *activeTunnel) {
	defer func() {
		if !tun.isClosed() {
			tm.mu.Lock()
			if tm.tunnels[tun.id] == tun {
				delete(tm.tunnels, tun.id)
			}
			tm.mu.Unlock()
			tun.close()
		}
	}()

	remoteTarget := net.JoinHostPort(tun.remoteHost, strconv.Itoa(tun.remotePort))
	for {
		localConn, err := tun.ln.Accept()
		if err != nil {
			if !tun.isClosed() {
				tun.setLastError(err.Error())
			}
			return
		}
		if tun.activeConns.Load() >= maxConnsPerTunnel || !tun.trackConn(localConn) {
			_ = localConn.Close()
			continue
		}
		tun.activeConns.Add(1)
		go tm.relayConn(tun, localConn, remoteTarget)
	}
}

type countingWriter struct {
	w       io.Writer
	counter *atomic.Uint64
}

func (cw countingWriter) Write(p []byte) (int, error) {
	n, err := cw.w.Write(p)
	if n > 0 {
		cw.counter.Add(uint64(n))
	}
	return n, err
}

func closeWriteIfPossible(c net.Conn) {
	if cw, ok := c.(interface{ CloseWrite() error }); ok {
		_ = cw.CloseWrite()
	}
}

func (tm *TunnelManager) relayConn(tun *activeTunnel, localConn net.Conn, remoteTarget string) {
	defer func() {
		tun.activeConns.Add(-1)
		tun.untrackConn(localConn)
		_ = localConn.Close()
	}()

	baseCtx := tun.ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	dialCtx, cancel := context.WithTimeout(baseCtx, tunnelDialTimeout)
	client, err := tm.mgr.GetClient(dialCtx, tun.serverID)
	if err != nil {
		cancel()
		tun.setLastError(err.Error())
		return
	}
	remoteConn, err := client.DialRemoteTCP(dialCtx, remoteTarget)
	cancel()
	if err != nil {
		tun.setLastError(err.Error())
		tm.mgr.InvalidateClientIfBroken(tun.serverID, client, err)
		return
	}
	if !tun.trackConn(remoteConn) {
		_ = remoteConn.Close()
		return
	}
	defer func() {
		tun.untrackConn(remoteConn)
		_ = remoteConn.Close()
	}()

	tun.setLastError("")

	var wg sync.WaitGroup
	wg.Add(2)
	pipeHalf := func(peer, src net.Conn) {
		defer wg.Done()
		_, copyErr := io.Copy(countingWriter{w: peer, counter: &tun.totalBytes}, src)
		if copyErr != nil {
			_ = localConn.Close()
			_ = remoteConn.Close()
			return
		}
		closeWriteIfPossible(peer)
		_ = peer.SetReadDeadline(time.Now().Add(tunnelHalfCloseTimeout))
	}
	go pipeHalf(remoteConn, localConn)
	go pipeHalf(localConn, remoteConn)
	wg.Wait()
}

// Stop 关闭并移除单条端口转发隧道。
func (tm *TunnelManager) Stop(id string) error {
	tm.mu.Lock()
	tun, ok := tm.tunnels[strings.TrimSpace(id)]
	if ok {
		delete(tm.tunnels, strings.TrimSpace(id))
	}
	tm.mu.Unlock()
	if !ok {
		return ErrTunnelNotFound
	}
	tun.close()
	return nil
}

// StopServer 关闭指定远程主机关联的全部活跃隧道（用于删除或更新主机连接时清理）。
func (tm *TunnelManager) StopServer(serverID string) int {
	tm.mu.Lock()
	var victim []*activeTunnel
	for id, tun := range tm.tunnels {
		if tun.serverID == serverID {
			victim = append(victim, tun)
			delete(tm.tunnels, id)
		}
	}
	tm.mu.Unlock()
	for _, tun := range victim {
		tun.close()
	}
	return len(victim)
}

// CloseAll 关闭所有活跃隧道并释放全部本机回环监听端口。
func (tm *TunnelManager) CloseAll() {
	tm.mu.Lock()
	tm.closed = true
	victim := make([]*activeTunnel, 0, len(tm.tunnels))
	for id, tun := range tm.tunnels {
		victim = append(victim, tun)
		delete(tm.tunnels, id)
	}
	tm.mu.Unlock()
	for _, tun := range victim {
		tun.close()
	}
}
