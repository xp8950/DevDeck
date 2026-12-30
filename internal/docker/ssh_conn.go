package docker

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"devdeck/internal/capped"
	"devdeck/internal/store"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

type streamLocalOpenData struct {
	SocketPath string
	Reserved0  string
	Reserved1  uint32
}

type dummyAddr string

func (d dummyAddr) Network() string { return string(d) }
func (d dummyAddr) String() string  { return string(d) }

type nopDeadlineConn struct{}

func (nopDeadlineConn) LocalAddr() net.Addr              { return dummyAddr("ssh-local") }
func (nopDeadlineConn) SetDeadline(time.Time) error      { return nil }
func (nopDeadlineConn) SetReadDeadline(time.Time) error  { return nil }
func (nopDeadlineConn) SetWriteDeadline(time.Time) error { return nil }

type sshChannelConn struct {
	nopDeadlineConn
	ch ssh.Channel
}

func (c *sshChannelConn) Read(p []byte) (int, error)  { return c.ch.Read(p) }
func (c *sshChannelConn) Write(p []byte) (int, error) { return c.ch.Write(p) }
func (c *sshChannelConn) Close() error                { return c.ch.Close() }
func (c *sshChannelConn) RemoteAddr() net.Addr        { return dummyAddr("ssh-streamlocal") }

type sshStdioConn struct {
	nopDeadlineConn
	sess   *ssh.Session
	stdin  io.WriteCloser
	stdout io.Reader
	once   sync.Once
}

func (c *sshStdioConn) Read(p []byte) (int, error)  { return c.stdout.Read(p) }
func (c *sshStdioConn) Write(p []byte) (int, error) { return c.stdin.Write(p) }
func (c *sshStdioConn) Close() error {
	var err error
	c.once.Do(func() {
		_ = c.stdin.Close()
		err = c.sess.Close()
	})
	return err
}
func (c *sshStdioConn) RemoteAddr() net.Addr { return dummyAddr("ssh-dial-stdio") }

// sshDeadlineConn 为不支持 Set*Deadline 的 SSH direct-tcpip *ssh.chanConn 提供基于定时器的读写超时控制。
// 遵循标准 net.Conn 语义：仅在 Read/Write 进行期间触发超时关流，避免连接归还空闲池后被旧 deadline 误杀。
type sshDeadlineConn struct {
	conn net.Conn

	mu            sync.Mutex
	closed        bool
	readDeadline  time.Time
	readActive    bool
	readTimer     *time.Timer
	readExpired   atomic.Bool
	writeDeadline time.Time
	writeActive   bool
	writeTimer    *time.Timer
	writeExpired  atomic.Bool
}

func wrapSSHDeadlineConn(conn net.Conn) net.Conn {
	if conn == nil {
		return nil
	}
	if _, ok := conn.(*sshDeadlineConn); ok {
		return conn
	}
	return &sshDeadlineConn{conn: conn}
}

func (c *sshDeadlineConn) armReadTimerLocked(d time.Duration) {
	if c.readTimer == nil {
		c.readTimer = time.AfterFunc(d, c.onReadTimeout)
		return
	}
	c.readTimer.Reset(d)
}

func (c *sshDeadlineConn) armWriteTimerLocked(d time.Duration) {
	if c.writeTimer == nil {
		c.writeTimer = time.AfterFunc(d, c.onWriteTimeout)
		return
	}
	c.writeTimer.Reset(d)
}

func (c *sshDeadlineConn) onReadTimeout() {
	c.mu.Lock()
	if c.closed || !c.readActive || c.readDeadline.IsZero() || time.Now().Before(c.readDeadline) {
		c.mu.Unlock()
		return
	}
	c.readExpired.Store(true)
	c.mu.Unlock()
	_ = c.conn.Close()
}

func (c *sshDeadlineConn) onWriteTimeout() {
	c.mu.Lock()
	if c.closed || !c.writeActive || c.writeDeadline.IsZero() || time.Now().Before(c.writeDeadline) {
		c.mu.Unlock()
		return
	}
	c.writeExpired.Store(true)
	c.mu.Unlock()
	_ = c.conn.Close()
}

func (c *sshDeadlineConn) Read(p []byte) (int, error) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return 0, net.ErrClosed
	}
	if !c.readDeadline.IsZero() {
		d := time.Until(c.readDeadline)
		if d <= 0 {
			c.mu.Unlock()
			return 0, os.ErrDeadlineExceeded
		}
		c.readExpired.Store(false)
		c.readActive = true
		c.armReadTimerLocked(d)
	} else {
		c.readExpired.Store(false)
		c.readActive = true
	}
	c.mu.Unlock()

	n, err := c.conn.Read(p)

	c.mu.Lock()
	c.readActive = false
	if c.readTimer != nil {
		c.readTimer.Stop()
	}
	expired := c.readExpired.Load()
	c.mu.Unlock()

	if err != nil && expired {
		return n, os.ErrDeadlineExceeded
	}
	return n, err
}

func (c *sshDeadlineConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return 0, net.ErrClosed
	}
	if !c.writeDeadline.IsZero() {
		d := time.Until(c.writeDeadline)
		if d <= 0 {
			c.mu.Unlock()
			return 0, os.ErrDeadlineExceeded
		}
		c.writeExpired.Store(false)
		c.writeActive = true
		c.armWriteTimerLocked(d)
	} else {
		c.writeExpired.Store(false)
		c.writeActive = true
	}
	c.mu.Unlock()

	n, err := c.conn.Write(p)

	c.mu.Lock()
	c.writeActive = false
	if c.writeTimer != nil {
		c.writeTimer.Stop()
	}
	expired := c.writeExpired.Load()
	c.mu.Unlock()

	if err != nil && expired {
		return n, os.ErrDeadlineExceeded
	}
	return n, err
}

func (c *sshDeadlineConn) Close() error {
	c.mu.Lock()
	c.closed = true
	c.readActive = false
	c.writeActive = false
	if c.readTimer != nil {
		c.readTimer.Stop()
		c.readTimer = nil
	}
	if c.writeTimer != nil {
		c.writeTimer.Stop()
		c.writeTimer = nil
	}
	c.mu.Unlock()
	return c.conn.Close()
}

func (c *sshDeadlineConn) CloseWrite() error {
	if cw, ok := c.conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

func (c *sshDeadlineConn) LocalAddr() net.Addr {
	if addr := c.conn.LocalAddr(); addr != nil {
		return addr
	}
	return dummyAddr("ssh-local")
}

func (c *sshDeadlineConn) RemoteAddr() net.Addr {
	if addr := c.conn.RemoteAddr(); addr != nil {
		return addr
	}
	return dummyAddr("ssh-remote")
}

func (c *sshDeadlineConn) SetDeadline(t time.Time) error {
	_ = c.SetReadDeadline(t)
	_ = c.SetWriteDeadline(t)
	return nil
}

func (c *sshDeadlineConn) SetReadDeadline(t time.Time) error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	c.readDeadline = t
	if t.IsZero() {
		c.readExpired.Store(false)
		if c.readTimer != nil {
			c.readTimer.Stop()
		}
		c.mu.Unlock()
		return nil
	}
	d := time.Until(t)
	if d <= 0 {
		if c.readTimer != nil {
			c.readTimer.Stop()
		}
		active := c.readActive
		if active {
			c.readExpired.Store(true)
		}
		c.mu.Unlock()
		// 仅当有在途 Read 时关闭底层连接以唤醒阻塞调用；空闲连接保留供下次清零 deadline 复用。
		if active {
			_ = c.conn.Close()
		}
		return nil
	}
	c.readExpired.Store(false)
	if c.readActive {
		c.armReadTimerLocked(d)
	} else if c.readTimer != nil {
		c.readTimer.Stop()
	}
	c.mu.Unlock()
	return nil
}

func (c *sshDeadlineConn) SetWriteDeadline(t time.Time) error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	c.writeDeadline = t
	if t.IsZero() {
		c.writeExpired.Store(false)
		if c.writeTimer != nil {
			c.writeTimer.Stop()
		}
		c.mu.Unlock()
		return nil
	}
	d := time.Until(t)
	if d <= 0 {
		if c.writeTimer != nil {
			c.writeTimer.Stop()
		}
		active := c.writeActive
		if active {
			c.writeExpired.Store(true)
		}
		c.mu.Unlock()
		if active {
			_ = c.conn.Close()
		}
		return nil
	}
	c.writeExpired.Store(false)
	if c.writeActive {
		c.armWriteTimerLocked(d)
	} else if c.writeTimer != nil {
		c.writeTimer.Stop()
	}
	c.mu.Unlock()
	return nil
}

var knownHostsMu sync.Mutex

// newTOFUHostKeyCallback 实现本地持久化的首次信任（TOFU）SSH 主机密钥校验。
func newTOFUHostKeyCallback(filePath string) ssh.HostKeyCallback {
	return func(hostname string, _ net.Addr, key ssh.PublicKey) error {
		knownHostsMu.Lock()
		defer knownHostsMu.Unlock()

		host := strings.ToLower(strings.TrimSpace(hostname))
		sum := sha256.Sum256(key.Marshal())
		fp := "SHA256:" + base64.RawStdEncoding.EncodeToString(sum[:])

		entries := make(map[string]string)
		needsLeadingNewline := false
		if raw, err := os.ReadFile(filePath); err == nil {
			if len(raw) > 0 && raw[len(raw)-1] != '\n' {
				needsLeadingNewline = true
			}
			for _, rawLine := range strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n") {
				line := strings.TrimSpace(rawLine)
				if line == "" || strings.HasPrefix(line, "#") {
					continue
				}
				if fields := strings.Fields(line); len(fields) >= 2 {
					entries[strings.ToLower(fields[0])] = fields[1]
				}
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("open known_hosts: %w", err)
		}

		if saved, ok := entries[host]; ok {
			if saved != fp {
				return fmt.Errorf("SSH 主机指纹发生变化 (%s)：本地记录=%s，远端=%s；如确认服务器重装或更换密钥，请点击页面上的「重置主机指纹」后重试", host, saved, fp)
			}
			return nil
		}

		if err := os.MkdirAll(filepath.Dir(filePath), 0o700); err != nil {
			return err
		}
		f, err := os.OpenFile(filePath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			return err
		}
		prefix := ""
		if needsLeadingNewline {
			prefix = "\n"
		}
		if _, err := fmt.Fprintf(f, "%s%s %s\n", prefix, host, fp); err != nil {
			_ = f.Close()
			return err
		}
		return f.Close()
	}
}

// ScopedKnownHostKey 生成本地 known_hosts 指纹键：
// 直连主机使用 host:port，经由跳板机的主机使用 jumpHost:jumpPort->host:port，避免不同内网 VPC 同私网 IP 互相冲突。
func ScopedKnownHostKey(jumpHost string, jumpPort int, host string, port int) string {
	target := strings.ToLower(net.JoinHostPort(strings.TrimSpace(host), strconv.Itoa(port)))
	jh := strings.TrimSpace(jumpHost)
	if jh == "" || jumpPort <= 0 {
		return target
	}
	jump := strings.ToLower(net.JoinHostPort(jh, strconv.Itoa(jumpPort)))
	return jump + "->" + target
}

// RemoveKnownHost 从本地 TOFU known_hosts 文件中安全移除指定 host:port 的指纹记录。
// 保留其他主机记录与注释行，并通过同目录临时文件原子替换（0600 权限）。
func RemoveKnownHost(filePath, host string, port int) (bool, error) {
	trimmedHost := strings.TrimSpace(host)
	if trimmedHost == "" || strings.ContainsAny(trimmedHost, " \t\r\n\x00") {
		return false, &BadInputError{Message: "主机地址无效"}
	}
	if port < 1 || port > 65535 {
		return false, &BadInputError{Message: "SSH 端口须在 1–65535 之间"}
	}
	target := strings.ToLower(net.JoinHostPort(trimmedHost, strconv.Itoa(port)))
	return RemoveKnownHostKey(filePath, target)
}

// RemoveKnownHostKey 按精确指纹键（如 host:port 或 jumpHost:jumpPort->host:port）移除本地 known_hosts 记录。
func RemoveKnownHostKey(filePath, rawKey string) (bool, error) {
	target := strings.ToLower(strings.TrimSpace(rawKey))
	if target == "" || strings.ContainsAny(target, " \t\r\n\x00") {
		return false, &BadInputError{Message: "主机指纹标识无效"}
	}

	knownHostsMu.Lock()
	defer knownHostsMu.Unlock()

	raw, err := os.ReadFile(filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, fmt.Errorf("read known_hosts: %w", err)
	}

	lines := strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n")
	kept := make([]string, 0, len(lines))
	removed := false
	for i, line := range lines {
		// 跳过末尾换行拆分出的空尾项，后面统一补换行。
		if i == len(lines)-1 && line == "" {
			continue
		}
		trimmed := strings.TrimSpace(line)
		if trimmed != "" && !strings.HasPrefix(trimmed, "#") {
			if fields := strings.Fields(trimmed); len(fields) >= 2 && strings.ToLower(fields[0]) == target {
				removed = true
				continue
			}
		}
		kept = append(kept, line)
	}
	if !removed {
		return false, nil
	}

	dir := filepath.Dir(filePath)
	tmp, err := os.CreateTemp(dir, "known_hosts.tmp.*")
	if err != nil {
		return false, err
	}
	tmpPath := tmp.Name()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return false, err
	}
	var out string
	if len(kept) > 0 {
		out = strings.Join(kept, "\n") + "\n"
	}
	if _, err := io.WriteString(tmp, out); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return false, err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return false, err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return false, err
	}
	if err := os.Rename(tmpPath, filePath); err != nil {
		_ = os.Remove(tmpPath)
		return false, err
	}
	return true, nil
}

func buildSSHConfig(cfg store.ServerConfig, knownHostsPath string) (*ssh.ClientConfig, error) {
	var authMethods []ssh.AuthMethod
	switch cfg.AuthType {
	case store.AuthPassword:
		if cfg.Password == "" {
			return nil, errors.New("SSH 密码不能为空")
		}
		authMethods = append(authMethods, ssh.Password(cfg.Password))
	case store.AuthPrivateKey:
		if strings.TrimSpace(cfg.PrivateKey) == "" {
			return nil, errors.New("SSH 私钥不能为空")
		}
		var (
			signer ssh.Signer
			err    error
		)
		if cfg.Passphrase != "" {
			signer, err = ssh.ParsePrivateKeyWithPassphrase([]byte(cfg.PrivateKey), []byte(cfg.Passphrase))
		} else {
			signer, err = ssh.ParsePrivateKey([]byte(cfg.PrivateKey))
		}
		if err != nil {
			return nil, fmt.Errorf("解析 SSH 私钥失败: %w", err)
		}
		authMethods = append(authMethods, ssh.PublicKeys(signer))
	default:
		return nil, fmt.Errorf("不支持的认证方式: %s", cfg.AuthType)
	}

	return &ssh.ClientConfig{
		User:            cfg.User,
		Auth:            authMethods,
		HostKeyCallback: newTOFUHostKeyCallback(knownHostsPath),
		Timeout:         12 * time.Second,
	}, nil
}

func shellSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func wrapPOSIXShell(script string) string {
	return "/bin/sh -c " + shellSingleQuote(script)
}

func dialStreamLocal(sshClient *ssh.Client, socketPath string) (net.Conn, error) {
	payload := ssh.Marshal(streamLocalOpenData{SocketPath: socketPath})
	ch, reqs, err := sshClient.OpenChannel("direct-streamlocal@openssh.com", payload)
	if err != nil {
		return nil, err
	}
	go ssh.DiscardRequests(reqs)
	return &sshChannelConn{ch: ch}, nil
}

func dialStdio(sshClient *ssh.Client, socketPath string) (net.Conn, error) {
	sess, err := sshClient.NewSession()
	if err != nil {
		return nil, err
	}
	stdin, err := sess.StdinPipe()
	if err != nil {
		_ = sess.Close()
		return nil, err
	}
	stdout, err := sess.StdoutPipe()
	if err != nil {
		_ = sess.Close()
		return nil, err
	}
	sess.Stderr = io.Discard
	cmd := "docker system dial-stdio"
	sock := strings.TrimPrefix(strings.TrimSpace(socketPath), "unix://")
	if sock != "" && sock != store.DefaultSocketPath {
		cmd = "docker -H " + shellSingleQuote("unix://"+sock) + " system dial-stdio"
	}
	if err := sess.Start(cmd); err != nil {
		_ = sess.Close()
		return nil, err
	}
	return &sshStdioConn{sess: sess, stdin: stdin, stdout: stdout}, nil
}

func startSSHKeepalive(sshClient *ssh.Client, done <-chan struct{}, onFail func()) {
	go func() {
		ticker := time.NewTicker(25 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				// 半开 TCP 或远端 sshd 无响应时 SendRequest 会长时间阻塞，必须施加响应超时。
				errCh := make(chan error, 1)
				go func() {
					_, _, err := sshClient.SendRequest("keepalive@openssh.com", true, nil)
					errCh <- err
				}()
				timer := time.NewTimer(15 * time.Second)
				select {
				case err := <-errCh:
					if !timer.Stop() {
						select {
						case <-timer.C:
						default:
						}
					}
					if err != nil {
						if onFail != nil {
							onFail()
						}
						return
					}
				case <-timer.C:
					if onFail != nil {
						onFail()
					}
					return
				case <-done:
					timer.Stop()
					return
				}
			case <-done:
				return
			}
		}
	}()
}

const maxSSHCmdOutputBytes = 128 << 10

func runSSHSession(ctx context.Context, sshClient *ssh.Client, lim *sshChannelLimiter, cmd string, stdin io.Reader) (string, error) {
	prio := sshChannelPriorityFromContext(ctx)
	sess, rel, err := acquireAndOpenSSH(ctx, lim, prio, func() (*ssh.Session, error) {
		return sshClient.NewSession()
	})
	if err != nil {
		return "", err
	}
	var closeOnce sync.Once
	closeSess := func() {
		closeOnce.Do(func() {
			_ = sess.Close()
			if rel != nil {
				rel()
			}
		})
	}
	defer closeSess()

	out := capped.New(maxSSHCmdOutputBytes)
	sess.Stdout = out
	sess.Stderr = out
	if stdin != nil {
		sess.Stdin = stdin
	}

	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_ = sess.Signal(ssh.SIGTERM)
			closeSess()
		case <-done:
		}
	}()
	err = sess.Run(cmd)
	close(done)
	if err != nil && ctx.Err() != nil {
		return out.String(), ctx.Err()
	}
	return out.String(), err
}

func sshCommandRunner(sshClient *ssh.Client, lim *sshChannelLimiter) func(context.Context, string) (string, error) {
	return func(ctx context.Context, cmd string) (string, error) {
		return runSSHSession(ctx, sshClient, lim, cmd, nil)
	}
}

func sshComposeExecutor(sshClient *ssh.Client, lim *sshChannelLimiter) func(context.Context, composeExecOptions) (string, error) {
	return func(ctx context.Context, opts composeExecOptions) (string, error) {
		qDir := shellSingleQuote(opts.Dir)
		if opts.Dir == "~" {
			qDir = `"$HOME"`
		} else if strings.HasPrefix(opts.Dir, "~/") {
			qDir = `"$HOME"/` + shellSingleQuote(opts.Dir[2:])
		}
		fileName := opts.FileName
		if fileName == "" {
			fileName = "docker-compose.yml"
		}
		qFile := shellSingleQuote(fileName)
		qTmpPrefix := shellSingleQuote("." + fileName + ".tmp.")
		qProj := shellSingleQuote(opts.Project)

		var composeRun string
		if opts.Pull {
			composeRun = fmt.Sprintf(
				"if docker compose version >/dev/null 2>&1; then docker compose -f %s -p %s pull 2>&1 && docker compose -f %s -p %s up -d --remove-orphans 2>&1; else docker-compose -f %s -p %s pull 2>&1 && docker-compose -f %s -p %s up -d --remove-orphans 2>&1; fi",
				qFile, qProj, qFile, qProj, qFile, qProj, qFile, qProj,
			)
		} else {
			composeRun = fmt.Sprintf(
				"if docker compose version >/dev/null 2>&1; then docker compose -f %s -p %s up -d --remove-orphans 2>&1; else docker-compose -f %s -p %s up -d --remove-orphans 2>&1; fi",
				qFile, qProj, qFile, qProj,
			)
		}

		script := fmt.Sprintf(
			"set -e; mkdir -p -- %s; tmp=%s/%s$$; trap 'rm -f -- \"$tmp\"' EXIT; cat > \"$tmp\" && mv -f -- \"$tmp\" %s/%s; trap - EXIT; cd -- %s; %s",
			qDir, qDir, qTmpPrefix, qDir, qFile, qDir, composeRun,
		)
		out, err := runSSHSession(withSSHChannelPriority(ctx, sshPriorityHigh), sshClient, lim, wrapPOSIXShell(script), strings.NewReader(opts.YAML))
		if err != nil {
			return out, fmt.Errorf("部署 Compose 失败: %w\n%s", err, strings.TrimSpace(out))
		}
		return out, nil
	}
}

// JumpSSHClient 封装纯 SSH 跳板机长连接（仅负责 TOFU 校验、保活与 direct-tcpip 转发，不要求跳板机安装 Docker）。
type JumpSSHClient struct {
	sshClient *ssh.Client
	rawConn   net.Conn
	done      chan struct{}
	closed    atomic.Bool
	closeOnce sync.Once
}

// ConnectJumpSSH 建立到跳板机的纯 SSH 传输连接（无需探测 Docker Engine）。
func ConnectJumpSSH(ctx context.Context, cfg store.ServerConfig, knownHostsPath string) (*JumpSSHClient, error) {
	sshCfg, err := buildSSHConfig(cfg, knownHostsPath)
	if err != nil {
		return nil, err
	}
	addr := net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port))
	netDialer := &net.Dialer{Timeout: 12 * time.Second}
	rawConn, err := netDialer.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("连接 %s 失败: %w", addr, err)
	}
	handshakeDone := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_ = rawConn.Close()
		case <-handshakeDone:
		}
	}()
	ncc, chans, reqs, err := ssh.NewClientConn(rawConn, addr, sshCfg)
	close(handshakeDone)
	if err != nil {
		_ = rawConn.Close()
		if ctx.Err() != nil {
			return nil, fmt.Errorf("SSH 握手已取消 (%s): %w", addr, ctx.Err())
		}
		return nil, fmt.Errorf("SSH 握手/认证失败 (%s): %w", addr, err)
	}
	sc := ssh.NewClient(ncc, chans, reqs)
	jc := &JumpSSHClient{
		sshClient: sc,
		rawConn:   rawConn,
		done:      make(chan struct{}),
	}
	startSSHKeepalive(sc, jc.done, func() { _ = jc.Close() })
	return jc, nil
}

// IsClosed 返回跳板机 SSH 连接是否已关闭。
func (j *JumpSSHClient) IsClosed() bool {
	return j == nil || j.closed.Load()
}

// DialRemoteTCP 通过跳板机 direct-tcpip 通道拨号内网目标地址。
func (j *JumpSSHClient) DialRemoteTCP(ctx context.Context, addr string) (net.Conn, error) {
	if j.IsClosed() {
		return nil, fmt.Errorf("跳板机 SSH 连接已关闭: %w", net.ErrClosed)
	}
	conn, err := j.sshClient.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, err
	}
	return wrapSSHDeadlineConn(conn), nil
}

// Close 关闭跳板机 SSH 连接与底层 TCP 套接字。
func (j *JumpSSHClient) Close() error {
	if j == nil {
		return nil
	}
	var closeErr error
	j.closeOnce.Do(func() {
		j.closed.Store(true)
		close(j.done)
		closeErr = j.sshClient.Close()
		_ = j.rawConn.Close()
	})
	return closeErr
}

// ContextDialer 用于建立底层 TCP 连接（直连或通过跳板机 SSH 通道转发）。
type ContextDialer func(ctx context.Context, addr string) (net.Conn, error)

// ConnectSSH 建立直连 SSH 连接并返回 Docker Engine API 客户端。
// 优先使用 direct-streamlocal 转发至 docker.sock，失败时回退至 `docker system dial-stdio`。
func ConnectSSH(ctx context.Context, cfg store.ServerConfig, knownHostsPath string) (*Client, error) {
	return ConnectSSHWithOptions(ctx, cfg, knownHostsPath, nil, "")
}

// ConnectSSHWithOptions 使用自定义底层拨号器与可选作用域 knownHostKey 建立 SSH 与 Docker Engine 客户端。
func ConnectSSHWithOptions(
	ctx context.Context,
	cfg store.ServerConfig,
	knownHostsPath string,
	dialTCP ContextDialer,
	knownHostKey string,
) (*Client, error) {
	sshCfg, err := buildSSHConfig(cfg, knownHostsPath)
	if err != nil {
		return nil, err
	}
	addr := net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port))
	hostKeyIdentity := strings.TrimSpace(knownHostKey)
	if hostKeyIdentity == "" {
		hostKeyIdentity = addr
	}
	if dialTCP == nil {
		netDialer := &net.Dialer{Timeout: 12 * time.Second}
		dialTCP = func(dCtx context.Context, target string) (net.Conn, error) {
			return netDialer.DialContext(dCtx, "tcp", target)
		}
	}
	tcpDialCtx, tcpDialCancel := context.WithTimeout(ctx, 15*time.Second)
	rawConn, err := dialTCP(tcpDialCtx, addr)
	tcpDialCancel()
	if err != nil {
		return nil, fmt.Errorf("连接 %s 失败: %w", addr, err)
	}
	handshakeDone := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_ = rawConn.Close()
		case <-handshakeDone:
		}
	}()
	ncc, chans, reqs, err := ssh.NewClientConn(rawConn, hostKeyIdentity, sshCfg)
	close(handshakeDone)
	if err != nil {
		_ = rawConn.Close()
		if ctx.Err() != nil {
			return nil, fmt.Errorf("SSH 握手已取消 (%s): %w", hostKeyIdentity, ctx.Err())
		}
		return nil, fmt.Errorf("SSH 握手/认证失败 (%s): %w", hostKeyIdentity, err)
	}
	sshClient := ssh.NewClient(ncc, chans, reqs)

	done := make(chan struct{})
	var closeOnce sync.Once
	var clientRef atomic.Pointer[Client]
	closeFn := func() error {
		var closeErr error
		closeOnce.Do(func() {
			close(done)
			if c := clientRef.Load(); c != nil {
				c.MarkClosed()
				c.closeSFTP()
				c.httpClient.CloseIdleConnections()
			}
			closeErr = sshClient.Close()
			_ = rawConn.Close()
		})
		return closeErr
	}
	startSSHKeepalive(sshClient, done, func() { _ = closeFn() })

	socketPath := cfg.SocketPath
	if socketPath == "" {
		socketPath = store.DefaultSocketPath
	}

	probeCancelDone := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_ = closeFn()
		case <-probeCancelDone:
		}
	}()

	probe := func(fn func(*ssh.Client, string) (net.Conn, error), label string) error {
		return probeSSHTransport(ctx, func() (net.Conn, error) {
			return fn(sshClient, socketPath)
		}, label)
	}

	useStdio := false
	transportName := "ssh-streamlocal"
	if err1 := probe(dialStreamLocal, "ssh-streamlocal"); err1 != nil {
		if ctx.Err() != nil {
			close(probeCancelDone)
			_ = closeFn()
			return nil, fmt.Errorf("连接 Docker 已取消 (%s): %w", addr, ctx.Err())
		}
		if err2 := probe(dialStdio, "ssh-dial-stdio"); err2 != nil {
			close(probeCancelDone)
			_ = closeFn()
			if ctx.Err() != nil {
				return nil, fmt.Errorf("连接 Docker 已取消 (%s): %w", addr, ctx.Err())
			}
			return nil, fmt.Errorf("SSH 登录成功，但访问 Docker 失败 (streamlocal: %w; dial-stdio: %w)", err1, err2)
		}
		useStdio = true
		transportName = "ssh-dial-stdio"
	}
	close(probeCancelDone)

	onPressure := func() {
		if c := clientRef.Load(); c != nil {
			c.httpClient.CloseIdleConnections()
		}
	}
	// 按主机限制 SSH Session 并发，始终为终端/手动操作预留 2 个高优先级槽位，防止聚合日志与后台监控打满 MaxSessions。
	sessionLim := newSSHChannelLimiter(8, 2, 5, onPressure)
	dockerLim := sessionLim
	if !useStdio {
		// direct-streamlocal 不占 sshd MaxSessions，仍施加有界限流与退避重试以防突发冲垮远端通道。
		dockerLim = newSSHChannelLimiter(14, 2, 10, onPressure)
	}

	dialFn := func(dialCtx context.Context, _, _ string) (net.Conn, error) {
		prio := sshChannelPriorityFromContext(dialCtx)
		conn, rel, err := acquireAndOpenSSH(dialCtx, dockerLim, prio, func() (net.Conn, error) {
			if useStdio {
				return dialStdio(sshClient, socketPath)
			}
			return dialStreamLocal(sshClient, socketPath)
		})
		if err != nil {
			return nil, err
		}
		return &releaseConn{Conn: conn, release: rel}, nil
	}
	client := NewClient(dialFn, transportName, closeFn)
	client.sessionLim = sessionLim
	client.dockerLim = dockerLim
	clientRef.Store(client)
	select {
	case <-done:
		client.MarkClosed()
		_ = client.Close()
		return nil, fmt.Errorf("SSH 连接在初始化期间已断开 (%s)", addr)
	default:
	}
	client.execCompose = sshComposeExecutor(sshClient, sessionLim)
	client.runCmd = sshCommandRunner(sshClient, sessionLim)
	client.SetRemoteTCPDialer(func(dialCtx context.Context, targetAddr string) (net.Conn, error) {
		conn, err := retrySSHOpen(dialCtx, onPressure, func() (net.Conn, error) {
			return sshClient.DialContext(dialCtx, "tcp", targetAddr)
		})
		if err != nil {
			return nil, err
		}
		return wrapSSHDeadlineConn(conn), nil
	})
	client.SetCmdStreamOpener(sshCommandStreamOpener(sshClient, sessionLim))
	client.SetSFTPOpenerContext(openSFTPViaSSH(sshClient, sessionLim))
	client.SetShellOpener(sshShellOpener(sshClient, sessionLim))
	return client, nil
}

// probeSSHTransport 使用禁用 Keep-Alive 的短生命周期客户端探测远端 Docker 端点，并在探测超时后立即关闭迟到连接。
func probeSSHTransport(parentCtx context.Context, dialFn func() (net.Conn, error), label string) error {
	probeCtx, cancel := context.WithTimeout(parentCtx, 8*time.Second)
	defer cancel()
	c := NewClient(func(dCtx context.Context, _, _ string) (net.Conn, error) {
		conn, err := dialFn()
		if err != nil {
			return nil, err
		}
		if probeCtx.Err() != nil || (dCtx != nil && dCtx.Err() != nil) {
			_ = conn.Close()
			if probeCtx.Err() != nil {
				return nil, probeCtx.Err()
			}
			return nil, dCtx.Err()
		}
		return conn, nil
	}, label, nil)
	if tr, ok := c.httpClient.Transport.(*http.Transport); ok {
		tr.DisableKeepAlives = true
	}
	defer c.Close()
	_, err := c.Info(probeCtx)
	return err
}

// sftpSessionCloser 包装 SFTP 标准输入管道，在关闭时发送 SSH_MSG_CHANNEL_CLOSE 并归还会话限流槽位，
// 确保远端 sftp-server 卡在 NFS/FUSE D 状态时 sftp.Client.Close 仍能立即唤醒 recv 零死锁退出。
type sftpSessionCloser struct {
	stdin   io.WriteCloser
	sess    *ssh.Session
	release func()
	once    sync.Once
}

func (s *sftpSessionCloser) Write(p []byte) (int, error) {
	return s.stdin.Write(p)
}

func (s *sftpSessionCloser) Close() error {
	var closeErr error
	s.once.Do(func() {
		if s.stdin != nil {
			_ = s.stdin.Close()
		}
		if s.sess != nil {
			closeErr = s.sess.Close()
		}
		if s.release != nil {
			s.release()
		}
	})
	return closeErr
}

func openSFTPViaSSH(sshClient *ssh.Client, sessionLim *sshChannelLimiter) func(context.Context) (*sftp.Client, error) {
	return func(ctx context.Context) (*sftp.Client, error) {
		if ctx == nil {
			ctx = context.Background()
		}
		sess, rel, err := acquireAndOpenSSH(ctx, sessionLim, sshPriorityHigh, func() (*ssh.Session, error) {
			return sshClient.NewSession()
		})
		if err != nil {
			return nil, err
		}
		sess.Stderr = io.Discard
		stdin, err := sess.StdinPipe()
		if err != nil {
			_ = sess.Close()
			if rel != nil {
				rel()
			}
			return nil, err
		}
		stdout, err := sess.StdoutPipe()
		if err != nil {
			_ = sess.Close()
			if rel != nil {
				rel()
			}
			return nil, err
		}
		closer := &sftpSessionCloser{
			stdin:   stdin,
			sess:    sess,
			release: rel,
		}
		stopCancel := watchClose(ctx, closer)
		if err := sess.RequestSubsystem("sftp"); err != nil {
			stopCancel()
			_ = closer.Close()
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, err
		}
		sc, err := sftp.NewClientPipe(stdout, closer, sftp.MaxConcurrentRequestsPerFile(16))
		stopCancel()
		if err != nil {
			_ = closer.Close()
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, err
		}
		return sc, nil
	}
}

type sshStreamReadCloser struct {
	stdout   io.Reader
	stderr   *capped.Buffer
	sess     *ssh.Session
	cancel   func()
	release  func()
	once     sync.Once
	waitOnce sync.Once
	waitErr  error
}

func (r *sshStreamReadCloser) waitSession() error {
	r.waitOnce.Do(func() {
		if wErr := r.sess.Wait(); wErr != nil {
			errText := strings.TrimSpace(r.stderr.String())
			if errText != "" {
				r.waitErr = fmt.Errorf("%w: %s", wErr, errText)
			} else {
				r.waitErr = wErr
			}
		}
	})
	return r.waitErr
}

func (r *sshStreamReadCloser) Read(p []byte) (int, error) {
	n, err := r.stdout.Read(p)
	if errors.Is(err, io.EOF) {
		// 等待远端进程退出码（含最后一块携带数据的 EOF），防止 tar 报错退出时将空流或截断包当作成功下载。
		if wErr := r.waitSession(); wErr != nil {
			return n, wErr
		}
	}
	return n, err
}

func (r *sshStreamReadCloser) Close() error {
	var err error
	r.once.Do(func() {
		if r.cancel != nil {
			r.cancel()
		}
		_ = r.sess.Signal(ssh.SIGTERM)
		err = r.sess.Close()
		if r.release != nil {
			r.release()
		}
	})
	return err
}

func sshCommandStreamOpener(sshClient *ssh.Client, lim *sshChannelLimiter) func(context.Context, string) (io.ReadCloser, error) {
	return func(ctx context.Context, cmd string) (io.ReadCloser, error) {
		sess, rel, err := acquireAndOpenSSH(ctx, lim, sshPriorityHigh, func() (*ssh.Session, error) {
			return sshClient.NewSession()
		})
		if err != nil {
			return nil, err
		}
		stdout, err := sess.StdoutPipe()
		if err != nil {
			_ = sess.Close()
			if rel != nil {
				rel()
			}
			return nil, err
		}
		stderr := capped.New(16 << 10)
		sess.Stderr = stderr
		if err := sess.Start(cmd); err != nil {
			_ = sess.Close()
			if rel != nil {
				rel()
			}
			errText := strings.TrimSpace(stderr.String())
			if errText != "" {
				return nil, fmt.Errorf("%w: %s", err, errText)
			}
			return nil, err
		}
		rc := &sshStreamReadCloser{
			stdout:  stdout,
			stderr:  stderr,
			sess:    sess,
			release: rel,
		}
		stopAfter := context.AfterFunc(ctx, func() {
			_ = rc.Close()
		})
		rc.cancel = func() { stopAfter() }
		return rc, nil
	}
}
