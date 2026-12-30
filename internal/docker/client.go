// Package docker 通过本地 Socket、Windows 命名管道或 SSH 与 Docker Engine REST API 通信。
package docker

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pkg/sftp"
)

// DialFunc 用于建立到目标 Docker Engine 端点的原始连接。
type DialFunc func(ctx context.Context, network, addr string) (net.Conn, error)

// APIError 表示 Docker Engine API 返回的 HTTP >= 400 错误。
type APIError struct {
	StatusCode int
	Message    string
}

func (e *APIError) Error() string {
	return fmt.Sprintf("docker API %d: %s", e.StatusCode, e.Message)
}

// IsNotFound 判断 err 是否表示 Docker Engine 的 404 响应。
func IsNotFound(err error) bool {
	var apiErr *APIError
	return errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound
}

// BadInputError 表示调用方传入的参数校验错误（映射为 HTTP 400）。
type BadInputError struct {
	Code    string
	Message string
}

func (e *BadInputError) Error() string { return e.Message }

// IsBadInput 判断 err 是否为客户端输入无效导致的校验错误。
func IsBadInput(err error) bool {
	var target *BadInputError
	return errors.As(err, &target)
}

func bool01(b bool) string {
	if b {
		return "1"
	}
	return "0"
}

// Client 通过任意 DialFunc（SSH 隧道、dial-stdio、Unix Socket、Windows 命名管道）与 Docker Engine HTTP API 通信。
type Client struct {
	httpClient      *http.Client
	dial            DialFunc
	transport       string
	proxyServerID   string
	closeFn         func() error
	sessionLim      *sshChannelLimiter
	dockerLim       *sshChannelLimiter
	execCompose     func(ctx context.Context, opts composeExecOptions) (string, error)
	readComposeFile func(ctx context.Context, remotePath string) (string, error)
	downCompose     func(ctx context.Context, project, dir, fileName string) (string, error)
	runCmd          func(ctx context.Context, cmd string) (string, error)
	sftpMu          sync.Mutex
	sftpClient      *sftp.Client
	sftpConnecting  chan struct{}
	openSFTP        func(ctx context.Context) (*sftp.Client, error)
	sftpActive      atomic.Int32
	sftpLastUsed    atomic.Int64
	shellMu         sync.Mutex
	openShell       func(ctx context.Context, opts HostShellOptions) (PTYSession, error)
	dialRemoteTCP   func(ctx context.Context, addr string) (net.Conn, error)
	openCmdStream   func(ctx context.Context, cmd string) (io.ReadCloser, error)
	activeRemoteTCP atomic.Int32
	activeStreams   atomic.Int32
	activeOps       atomic.Int32
	lastUsed        atomic.Int64
	closed          atomic.Bool
	metricsMu       sync.Mutex
	metricsInFlight *metricsFlight
	hasLastCPU      bool
	hasSampledCPU   bool
	lastCPUTotal    uint64
	lastCPUIdle     uint64
	lastCPUPercent  float64
}

// NewClient 使用 dial 和可选的关闭回调创建 Docker Engine 客户端。
func NewClient(dial DialFunc, transport string, closeFn func() error) *Client {
	maxIdle := 10
	idleTimeout := 30 * time.Second
	switch transport {
	case "ssh-dial-stdio":
		// ssh-dial-stdio 下每条空闲连接都占用 1 个 ssh.Session，严格收窄空闲池避免占满远端 MaxSessions。
		maxIdle = 2
		idleTimeout = 10 * time.Second
	case "ssh-streamlocal":
		maxIdle = 4
		idleTimeout = 15 * time.Second
	}
	tr := &http.Transport{
		DialContext:         dial,
		DisableKeepAlives:   false,
		MaxIdleConnsPerHost: maxIdle,
		IdleConnTimeout:     idleTimeout,
	}
	c := &Client{
		httpClient: &http.Client{Transport: tr},
		dial:       dial,
		transport:  transport,
		closeFn:    closeFn,
	}
	c.touch()
	return c
}

func (c *Client) touch() {
	if c != nil {
		c.lastUsed.Store(time.Now().UnixNano())
	}
}

func (c *Client) idleDuration() time.Duration {
	if c == nil {
		return 0
	}
	last := c.lastUsed.Load()
	if last <= 0 {
		return 0
	}
	return time.Since(time.Unix(0, last))
}

func (c *Client) beginOp() func() {
	if c == nil {
		return func() {}
	}
	c.activeOps.Add(1)
	c.touch()
	var once sync.Once
	return func() {
		once.Do(func() {
			c.touch()
			c.activeOps.Add(-1)
		})
	}
}

func limiterInUse(l *sshChannelLimiter) bool {
	if l == nil {
		return false
	}
	l.mu.Lock()
	busy := l.active > 0 || len(l.waiters) > 0
	l.mu.Unlock()
	return busy
}

func (c *Client) isBusy() bool {
	if c == nil {
		return false
	}
	if c.sftpActive.Load() > 0 ||
		c.activeRemoteTCP.Load() > 0 ||
		c.activeStreams.Load() > 0 ||
		c.activeOps.Load() > 0 {
		return true
	}
	if limiterInUse(c.sessionLim) || limiterInUse(c.dockerLim) {
		return true
	}
	c.sftpMu.Lock()
	sftpBusy := c.sftpConnecting != nil
	c.sftpMu.Unlock()
	if sftpBusy {
		return true
	}
	c.metricsMu.Lock()
	metricsBusy := c.metricsInFlight != nil
	c.metricsMu.Unlock()
	return metricsBusy
}

type trackedRemoteConn struct {
	net.Conn
	client *Client
	once   sync.Once
}

func (tc *trackedRemoteConn) Read(p []byte) (int, error) {
	n, err := tc.Conn.Read(p)
	if n > 0 && tc.client != nil {
		tc.client.touch()
	}
	return n, err
}

func (tc *trackedRemoteConn) Write(p []byte) (int, error) {
	n, err := tc.Conn.Write(p)
	if n > 0 && tc.client != nil {
		tc.client.touch()
	}
	return n, err
}

func (tc *trackedRemoteConn) Close() error {
	err := tc.Conn.Close()
	tc.once.Do(func() {
		if tc.client != nil {
			tc.client.activeRemoteTCP.Add(-1)
		}
	})
	return err
}

func (tc *trackedRemoteConn) CloseWrite() error {
	if cw, ok := tc.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

type trackedStreamReadCloser struct {
	io.ReadCloser
	client *Client
	once   sync.Once
}

func (tr *trackedStreamReadCloser) Close() error {
	err := tr.ReadCloser.Close()
	tr.once.Do(func() {
		if tr.client != nil {
			tr.client.touch()
			tr.client.activeStreams.Add(-1)
		}
	})
	return err
}

func (c *Client) trackStreamReadCloser(rc io.ReadCloser) io.ReadCloser {
	if rc == nil || c == nil {
		return rc
	}
	c.activeStreams.Add(1)
	c.touch()
	return &trackedStreamReadCloser{ReadCloser: rc, client: c}
}

type trackedStreamConn struct {
	net.Conn
	client *Client
	once   sync.Once
}

func (tc *trackedStreamConn) Close() error {
	err := tc.Conn.Close()
	tc.once.Do(func() {
		if tc.client != nil {
			tc.client.touch()
			tc.client.activeStreams.Add(-1)
		}
	})
	return err
}

func (tc *trackedStreamConn) CloseWrite() error {
	if cw, ok := tc.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

func (c *Client) trackStreamConn(conn net.Conn) net.Conn {
	if conn == nil || c == nil {
		return conn
	}
	c.activeStreams.Add(1)
	c.touch()
	return &trackedStreamConn{Conn: conn, client: c}
}

type trackedPTYSession struct {
	PTYSession
	client *Client
	once   sync.Once
}

func (tp *trackedPTYSession) Close() error {
	err := tp.PTYSession.Close()
	tp.once.Do(func() {
		if tp.client != nil {
			tp.client.touch()
			tp.client.activeStreams.Add(-1)
		}
	})
	return err
}

func (c *Client) trackPTYSession(pty PTYSession) PTYSession {
	if pty == nil || c == nil {
		return pty
	}
	if _, already := pty.(*trackedPTYSession); already {
		return pty
	}
	c.activeStreams.Add(1)
	c.touch()
	return &trackedPTYSession{PTYSession: pty, client: c}
}

// MarkClosed 标记底层连接已关闭（供传输层或保活协程在底层会话断开时调用）。
func (c *Client) MarkClosed() {
	if c != nil {
		c.closed.Store(true)
	}
}

// IsClosed 返回客户端是否已被标记为关闭。
func (c *Client) IsClosed() bool {
	return c == nil || c.closed.Load()
}

// SetRemoteTCPDialer 绑定通过当前 SSH 连接向远端目标地址发起 TCP 转发的拨号函数。
func (c *Client) SetRemoteTCPDialer(fn func(ctx context.Context, addr string) (net.Conn, error)) {
	c.dialRemoteTCP = fn
}

// SupportsTunnel 判断当前客户端是否支持通过 SSH 隧道转发远端 TCP 端口。
func (c *Client) SupportsTunnel() bool {
	return c != nil && c.dialRemoteTCP != nil && !c.IsClosed()
}

// DialRemoteTCP 通过已建立的 SSH 通道连接远端 host:port（用于本地端口转发）。
func (c *Client) DialRemoteTCP(ctx context.Context, addr string) (net.Conn, error) {
	if c == nil || c.dialRemoteTCP == nil {
		return nil, errors.New("当前主机连接不支持 SSH 端口转发")
	}
	if c.IsClosed() {
		return nil, fmt.Errorf("SSH 连接已关闭: %w", net.ErrClosed)
	}
	c.touch()
	conn, err := c.dialRemoteTCP(ctx, addr)
	if err != nil {
		return nil, err
	}
	c.activeRemoteTCP.Add(1)
	c.touch()
	return &trackedRemoteConn{
		Conn:   wrapSSHDeadlineConn(conn),
		client: c,
	}, nil
}

// SetCmdStreamOpener 绑定远端流式标准输出命令执行器（如流式 tar 打包下载）。
func (c *Client) SetCmdStreamOpener(fn func(ctx context.Context, cmd string) (io.ReadCloser, error)) {
	if fn == nil {
		c.openCmdStream = nil
		return
	}
	c.openCmdStream = func(ctx context.Context, cmd string) (io.ReadCloser, error) {
		rc, err := fn(ctx, cmd)
		if err != nil {
			return nil, err
		}
		return c.trackStreamReadCloser(rc), nil
	}
}

// Close 释放空闲 HTTP 连接、SFTP 会话，并在持有底层传输时将其关闭。
func (c *Client) Close() error {
	c.closed.Store(true)
	c.closeSFTP()
	c.httpClient.CloseIdleConnections()
	if c.closeFn != nil {
		return c.closeFn()
	}
	return nil
}

func (c *Client) doRequest(ctx context.Context, method, path string, body io.Reader) (*http.Response, error) {
	doneOp := c.beginOp()
	defer doneOp()

	req, err := http.NewRequestWithContext(ctx, method, "http://docker"+path, body)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 400 {
		defer func() {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
		}()
		msgBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		var apiErr struct {
			Message string `json:"message"`
		}
		if json.Unmarshal(msgBytes, &apiErr) == nil && apiErr.Message != "" {
			return nil, &APIError{StatusCode: resp.StatusCode, Message: apiErr.Message}
		}
		return nil, &APIError{StatusCode: resp.StatusCode, Message: strings.TrimSpace(string(msgBytes))}
	}
	return resp, nil
}

func (c *Client) doJSON(ctx context.Context, method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		payload, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(payload)
	}
	resp, err := c.doRequest(ctx, method, path, body)
	if err != nil {
		return err
	}
	defer func() {
		// 排空尾随换行或小响应残留字节，防止 net/http 触发 earlyCloseFn 频繁销毁 dial-stdio 会话。
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 8<<10))
		_ = resp.Body.Close()
	}()
	if out == nil {
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

// Info 获取所连 Docker Engine 的概要元信息。
func (c *Client) Info(ctx context.Context) (ServerInfo, error) {
	var raw struct {
		ServerVersion     string `json:"ServerVersion"`
		OperatingSystem   string `json:"OperatingSystem"`
		Architecture      string `json:"Architecture"`
		Name              string `json:"Name"`
		NCPU              int    `json:"NCPU"`
		MemTotal          int64  `json:"MemTotal"`
		Containers        int    `json:"Containers"`
		ContainersRunning int    `json:"ContainersRunning"`
		ContainersPaused  int    `json:"ContainersPaused"`
		ContainersStopped int    `json:"ContainersStopped"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/info", nil, &raw); err != nil {
		return ServerInfo{}, err
	}
	return ServerInfo{
		ServerVersion: raw.ServerVersion,
		OperatingSys:  raw.OperatingSystem,
		Architecture:  raw.Architecture,
		Name:          raw.Name,
		NCPU:          raw.NCPU,
		MemTotal:      raw.MemTotal,
		Containers:    raw.Containers,
		Running:       raw.ContainersRunning,
		Paused:        raw.ContainersPaused,
		Stopped:       raw.ContainersStopped,
		Transport:     c.transport,
	}, nil
}

type containerPortRaw struct {
	IP          string `json:"IP"`
	PrivatePort int    `json:"PrivatePort"`
	PublicPort  int    `json:"PublicPort"`
	Type        string `json:"Type"`
}

type rawContainer struct {
	ID      string             `json:"Id"`
	Names   []string           `json:"Names"`
	Image   string             `json:"Image"`
	State   string             `json:"State"`
	Status  string             `json:"Status"`
	Created int64              `json:"Created"`
	Labels  map[string]string  `json:"Labels"`
	Ports   []containerPortRaw `json:"Ports"`
}

func formatPortBinding(hostIP, hostPort, containerPort string) string {
	if hostIP != "" {
		return fmt.Sprintf("%s:%s->%s", hostIP, hostPort, containerPort)
	}
	return fmt.Sprintf("%s->%s", hostPort, containerPort)
}

func formatContainerPorts(raw []containerPortRaw, publicOnly bool) []string {
	ports := make([]string, 0, len(raw))
	for _, p := range raw {
		if publicOnly && p.PublicPort <= 0 {
			continue
		}
		target := fmt.Sprintf("%d/%s", p.PrivatePort, p.Type)
		if p.PublicPort > 0 {
			ports = append(ports, formatPortBinding(p.IP, strconv.Itoa(p.PublicPort), target))
		} else {
			ports = append(ports, target)
		}
	}
	slices.Sort(ports)
	return slices.Compact(ports)
}

func resolveContainerName(id string, names []string) string {
	if len(names) > 0 && names[0] != "" {
		return cleanName(names[0])
	}
	return shortID(id)
}

func isUnhealthy(status string) bool {
	return strings.Contains(strings.ToLower(status), "(unhealthy)")
}

func isAbnormal(state, status string) bool {
	switch strings.ToLower(state) {
	case "restarting", "dead", "exited", "paused", "removing":
		return true
	default:
		return isUnhealthy(status)
	}
}

func toContainerSummary(item rawContainer, publicPortsOnly bool) ContainerSummary {
	return ContainerSummary{
		ID:       item.ID,
		ShortID:  shortID(item.ID),
		Name:     resolveContainerName(item.ID, item.Names),
		Image:    item.Image,
		State:    item.State,
		Status:   item.Status,
		Created:  item.Created,
		Ports:    formatContainerPorts(item.Ports, publicPortsOnly),
		Abnormal: isAbnormal(item.State, item.Status),
		Stack:    strings.TrimSpace(item.Labels["com.docker.compose.project"]),
	}
}

func statePriority(c ContainerSummary) int {
	switch strings.ToLower(c.State) {
	case "restarting":
		return 0
	case "dead":
		return 1
	case "exited":
		return 2
	case "running":
		if isUnhealthy(c.Status) {
			return 3
		}
		return 5
	case "paused":
		return 4
	default:
		return 6
	}
}

func shortID(id string) string {
	id = strings.TrimPrefix(id, "sha256:")
	if len(id) > 12 {
		return id[:12]
	}
	return id
}

func cleanName(name string) string {
	return strings.TrimPrefix(name, "/")
}

func isValidLifecycleAction(action string) bool {
	return action == "start" || action == "stop" || action == "restart"
}

// ListContainers 返回容器列表，并将异常状态的容器排在前面。
func (c *Client) ListContainers(ctx context.Context, all bool) ([]ContainerSummary, error) {
	var raw []rawContainer
	if err := c.doJSON(ctx, http.MethodGet, "/containers/json?all="+bool01(all), nil, &raw); err != nil {
		return nil, err
	}

	out := make([]ContainerSummary, 0, len(raw))
	for _, item := range raw {
		out = append(out, toContainerSummary(item, false))
	}
	slices.SortFunc(out, func(a, b ContainerSummary) int {
		if d := cmp.Compare(statePriority(a), statePriority(b)); d != 0 {
			return d
		}
		return cmp.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	return out, nil
}

type rawInspectResponse struct {
	ID           string `json:"Id"`
	Name         string `json:"Name"`
	Image        string `json:"Image"`
	Created      string `json:"Created"`
	RestartCount int    `json:"RestartCount"`
	State        struct {
		Status     string `json:"Status"`
		Running    bool   `json:"Running"`
		Paused     bool   `json:"Paused"`
		Restarting bool   `json:"Restarting"`
		OOMKilled  bool   `json:"OOMKilled"`
		ExitCode   int    `json:"ExitCode"`
		StartedAt  string `json:"StartedAt"`
		FinishedAt string `json:"FinishedAt"`
	} `json:"State"`
	Config struct {
		Image      string            `json:"Image"`
		Cmd        []string          `json:"Cmd"`
		WorkingDir string            `json:"WorkingDir"`
		Tty        bool              `json:"Tty"`
		Env        []string          `json:"Env"`
		Labels     map[string]string `json:"Labels"`
	} `json:"Config"`
	HostConfig struct {
		RestartPolicy struct {
			Name string `json:"Name"`
		} `json:"RestartPolicy"`
	} `json:"HostConfig"`
	Mounts []struct {
		Type        string `json:"Type"`
		Source      string `json:"Source"`
		Destination string `json:"Destination"`
		RW          bool   `json:"RW"`
	} `json:"Mounts"`
	NetworkSettings struct {
		Ports map[string][]struct {
			HostIP   string `json:"HostIp"`
			HostPort string `json:"HostPort"`
		} `json:"Ports"`
		Networks map[string]struct {
			IPAddress string `json:"IPAddress"`
		} `json:"Networks"`
	} `json:"NetworkSettings"`
}

// InspectContainer 返回单个容器用于排查问题的详细元信息。
func (c *Client) InspectContainer(ctx context.Context, containerID string) (ContainerDetail, error) {
	if err := validateDockerRef(containerID); err != nil {
		return ContainerDetail{}, err
	}
	var raw rawInspectResponse
	path := fmt.Sprintf("/containers/%s/json", url.PathEscape(containerID))
	if err := c.doJSON(ctx, http.MethodGet, path, nil, &raw); err != nil {
		return ContainerDetail{}, err
	}

	ports := make([]string, 0, len(raw.NetworkSettings.Ports))
	for containerPort, bindings := range raw.NetworkSettings.Ports {
		if len(bindings) == 0 {
			ports = append(ports, containerPort)
			continue
		}
		for _, b := range bindings {
			ports = append(ports, formatPortBinding(b.HostIP, b.HostPort, containerPort))
		}
	}
	slices.Sort(ports)

	mounts := make([]MountInfo, 0, len(raw.Mounts))
	for _, m := range raw.Mounts {
		mounts = append(mounts, MountInfo{
			Type:        m.Type,
			Source:      m.Source,
			Destination: m.Destination,
			RW:          m.RW,
		})
	}

	nets := make([]NetworkInfo, 0, len(raw.NetworkSettings.Networks))
	for name, n := range raw.NetworkSettings.Networks {
		nets = append(nets, NetworkInfo{Name: name, IP: n.IPAddress})
	}
	slices.SortFunc(nets, func(a, b NetworkInfo) int { return cmp.Compare(a.Name, b.Name) })

	return ContainerDetail{
		ID:            raw.ID,
		ShortID:       shortID(raw.ID),
		Name:          cleanName(raw.Name),
		Image:         raw.Config.Image,
		ImageID:       raw.Image,
		Labels:        raw.Config.Labels,
		State:         raw.State.Status,
		Running:       raw.State.Running,
		Paused:        raw.State.Paused,
		Restarting:    raw.State.Restarting,
		OOMKilled:     raw.State.OOMKilled,
		ExitCode:      raw.State.ExitCode,
		RestartCount:  raw.RestartCount,
		RestartPolicy: raw.HostConfig.RestartPolicy.Name,
		Created:       raw.Created,
		StartedAt:     raw.State.StartedAt,
		FinishedAt:    raw.State.FinishedAt,
		Cmd:           raw.Config.Cmd,
		WorkingDir:    raw.Config.WorkingDir,
		Tty:           raw.Config.Tty,
		Env:           raw.Config.Env,
		Ports:         ports,
		Mounts:        mounts,
		Networks:      nets,
	}, nil
}

type rawImageInspectResponse struct {
	ID      string `json:"Id"`
	Created string `json:"Created"`
	Config  struct {
		Labels map[string]string `json:"Labels"`
	} `json:"Config"`
}

// InspectImageMeta 读取镜像的构建时间与 OCI 标签元信息。
func (c *Client) InspectImageMeta(ctx context.Context, imageRef string) (ImageInspectMeta, error) {
	trimmed := strings.TrimSpace(imageRef)
	if trimmed == "" {
		return ImageInspectMeta{}, &BadInputError{Message: "镜像引用不能为空"}
	}
	var raw rawImageInspectResponse
	path := fmt.Sprintf("/images/%s/json", url.PathEscape(trimmed))
	if err := c.doJSON(ctx, http.MethodGet, path, nil, &raw); err != nil {
		return ImageInspectMeta{}, err
	}
	return ImageInspectMeta{
		ID:      raw.ID,
		Created: raw.Created,
		Labels:  raw.Config.Labels,
	}, nil
}

// ContainerAction 对容器执行 start、stop 或 restart 操作。
func (c *Client) ContainerAction(ctx context.Context, containerID, action string) error {
	if err := validateDockerRef(containerID); err != nil {
		return err
	}
	if !isValidLifecycleAction(action) {
		return &BadInputError{Message: fmt.Sprintf("不支持的容器操作: %s", action)}
	}
	path := fmt.Sprintf("/containers/%s/%s", url.PathEscape(containerID), action)
	if action == "stop" || action == "restart" {
		path += "?t=10"
	}
	return c.doJSON(ctx, http.MethodPost, path, nil, nil)
}

type rawStatsResponse struct {
	Read     string `json:"read"`
	CPUStats struct {
		CPUUsage struct {
			TotalUsage  uint64   `json:"total_usage"`
			PercpuUsage []uint64 `json:"percpu_usage"`
		} `json:"cpu_usage"`
		SystemCPUUsage uint64 `json:"system_cpu_usage"`
		OnlineCPUs     uint64 `json:"online_cpus"`
	} `json:"cpu_stats"`
	PreCPUStats struct {
		CPUUsage struct {
			TotalUsage uint64 `json:"total_usage"`
		} `json:"cpu_usage"`
		SystemCPUUsage uint64 `json:"system_cpu_usage"`
	} `json:"precpu_stats"`
	MemoryStats struct {
		Usage uint64            `json:"usage"`
		Limit uint64            `json:"limit"`
		Stats map[string]uint64 `json:"stats"`
	} `json:"memory_stats"`
	PidsStats struct {
		Current uint64 `json:"current"`
	} `json:"pids_stats"`
	Networks map[string]struct {
		RxBytes uint64 `json:"rx_bytes"`
		TxBytes uint64 `json:"tx_bytes"`
	} `json:"networks"`
}

func computeStats(raw rawStatsResponse) ContainerStats {
	cpuDelta := float64(raw.CPUStats.CPUUsage.TotalUsage) - float64(raw.PreCPUStats.CPUUsage.TotalUsage)
	sysDelta := float64(raw.CPUStats.SystemCPUUsage) - float64(raw.PreCPUStats.SystemCPUUsage)
	cpus := float64(raw.CPUStats.OnlineCPUs)
	if cpus == 0 {
		cpus = float64(len(raw.CPUStats.CPUUsage.PercpuUsage))
	}
	if cpus == 0 {
		cpus = 1
	}
	var cpuPct float64
	if raw.PreCPUStats.SystemCPUUsage > 0 && sysDelta > 0 && cpuDelta > 0 {
		cpuPct = (cpuDelta / sysDelta) * cpus * 100.0
	}

	memUsage := raw.MemoryStats.Usage
	if inactive, ok := raw.MemoryStats.Stats["inactive_file"]; ok && memUsage >= inactive {
		memUsage -= inactive
	} else if cache, ok := raw.MemoryStats.Stats["cache"]; ok && memUsage >= cache {
		memUsage -= cache
	}
	var memPct float64
	if raw.MemoryStats.Limit > 0 {
		memPct = float64(memUsage) / float64(raw.MemoryStats.Limit) * 100.0
	}

	var rx, tx uint64
	for _, n := range raw.Networks {
		rx += n.RxBytes
		tx += n.TxBytes
	}

	return ContainerStats{
		ReadAt:        raw.Read,
		CPUPercent:    cpuPct,
		MemoryUsage:   memUsage,
		MemoryLimit:   raw.MemoryStats.Limit,
		MemoryPercent: memPct,
		NetRxBytes:    rx,
		NetTxBytes:    tx,
		PIDs:          raw.PidsStats.Current,
	}
}

// ContainerStats 获取 containerID 的单次资源使用快照。
func (c *Client) ContainerStats(ctx context.Context, containerID string) (ContainerStats, error) {
	if err := validateDockerRef(containerID); err != nil {
		return ContainerStats{}, err
	}
	var raw rawStatsResponse
	path := fmt.Sprintf("/containers/%s/stats?stream=false", url.PathEscape(containerID))
	if err := c.doJSON(ctx, http.MethodGet, path, nil, &raw); err != nil {
		return ContainerStats{}, err
	}
	return computeStats(raw), nil
}

// OpenLogs 返回流式日志的 HTTP 响应体，调用方需负责关闭。
func (c *Client) OpenLogs(ctx context.Context, containerID string, follow bool, tail int, timestamps bool) (io.ReadCloser, error) {
	return c.OpenLogsSince(ctx, containerID, follow, tail, timestamps, "")
}

// normalizeDockerSince 将时长（如 1h / 15m）或 RFC3339 时间戳转换为 Docker Engine API 所需的 Unix 时间戳。
func normalizeDockerSince(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", nil
	}
	if _, err := strconv.ParseFloat(s, 64); err == nil {
		return s, nil
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return strconv.FormatInt(t.Unix(), 10), nil
	}
	if d, err := time.ParseDuration(s); err == nil {
		if d <= 0 {
			return "", &BadInputError{Message: "since 时长必须大于 0"}
		}
		return strconv.FormatInt(time.Now().Add(-d).Unix(), 10), nil
	}
	return "", &BadInputError{Message: fmt.Sprintf("无效的 since 时间范围: %s", s)}
}

// OpenLogsSince 返回按可选 Docker `since` 时间戳、RFC3339 或时长过滤后的容器日志。
func (c *Client) OpenLogsSince(ctx context.Context, containerID string, follow bool, tail int, timestamps bool, since string) (io.ReadCloser, error) {
	if err := validateDockerRef(containerID); err != nil {
		return nil, err
	}
	q := url.Values{}
	q.Set("stdout", "1")
	q.Set("stderr", "1")
	q.Set("follow", strconv.FormatBool(follow))
	q.Set("timestamps", strconv.FormatBool(timestamps))
	s, err := normalizeDockerSince(since)
	if err != nil {
		return nil, err
	}
	if tail > 0 {
		q.Set("tail", strconv.Itoa(tail))
	} else if s == "" {
		q.Set("tail", "200")
	}
	if s != "" {
		q.Set("since", s)
	}
	path := fmt.Sprintf("/containers/%s/logs?%s", url.PathEscape(containerID), q.Encode())
	reqCtx := ctx
	if follow {
		reqCtx = withSSHChannelPriority(ctx, sshPriorityLow)
	}
	resp, err := c.doRequest(reqCtx, http.MethodGet, path, nil)
	if err != nil {
		return nil, err
	}
	return c.trackStreamReadCloser(resp.Body), nil
}

// RunCommand 在基于 SSH 的远端主机上执行 shell 命令。
func (c *Client) RunCommand(ctx context.Context, cmd string) (string, error) {
	if c.runCmd == nil {
		return "", &BadInputError{Message: "当前连接不支持远程 SSH 命令"}
	}
	doneOp := c.beginOp()
	defer doneOp()
	return c.runCmd(ctx, cmd)
}

// CreateExec 在容器内创建交互式 TTY exec 实例。
func (c *Client) CreateExec(ctx context.Context, containerID string, cmd []string) (string, error) {
	if err := validateDockerRef(containerID); err != nil {
		return "", err
	}
	var out struct {
		ID string `json:"Id"`
	}
	body := map[string]any{
		"AttachStdin":  true,
		"AttachStdout": true,
		"AttachStderr": true,
		"Tty":          true,
		"Cmd":          cmd,
	}
	path := fmt.Sprintf("/containers/%s/exec", url.PathEscape(containerID))
	if err := c.doJSON(withSSHChannelPriority(ctx, sshPriorityHigh), http.MethodPost, path, body, &out); err != nil {
		return "", err
	}
	if out.ID == "" {
		return "", errors.New("docker did not return an exec ID")
	}
	return out.ID, nil
}

// AttachExec 打开连接到已创建 TTY exec 实例的原始劫持 TCP 流。
func (c *Client) AttachExec(ctx context.Context, execID string) (net.Conn, *bufio.Reader, error) {
	if err := validateDockerRef(execID); err != nil {
		return nil, nil, err
	}
	conn, err := c.dial(withSSHChannelPriority(ctx, sshPriorityHigh), "docker", "unix")
	if err != nil {
		return nil, nil, err
	}
	conn = c.trackStreamConn(conn)
	stop := watchClose(ctx, conn)
	defer stop()
	body := `{"Detach":false,"Tty":true}`
	reqStr := fmt.Sprintf(
		"POST /exec/%s/start HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: %d\r\n\r\n%s",
		url.PathEscape(execID), len(body), body,
	)
	if _, err := io.WriteString(conn, reqStr); err != nil {
		_ = conn.Close()
		if ctx != nil && ctx.Err() != nil {
			return nil, nil, ctx.Err()
		}
		return nil, nil, err
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodPost})
	if err != nil {
		_ = conn.Close()
		if ctx.Err() != nil {
			return nil, nil, ctx.Err()
		}
		return nil, nil, err
	}
	if resp.StatusCode != http.StatusSwitchingProtocols && resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		_ = resp.Body.Close()
		_ = conn.Close()
		return nil, nil, fmt.Errorf("exec attach failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	return conn, br, nil
}

// ResizeExec 更新活跃 exec 会话的 PTY 尺寸。
func (c *Client) ResizeExec(ctx context.Context, execID string, cols, rows int) error {
	if err := validateDockerRef(execID); err != nil {
		return err
	}
	if cols <= 0 || rows <= 0 {
		return nil
	}
	path := fmt.Sprintf("/exec/%s/resize?h=%d&w=%d", url.PathEscape(execID), rows, cols)
	return c.doJSON(ctx, http.MethodPost, path, nil, nil)
}
