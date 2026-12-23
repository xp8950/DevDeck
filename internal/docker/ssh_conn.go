package docker

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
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

func runSSHSession(ctx context.Context, sshClient *ssh.Client, cmd string, stdin io.Reader) (string, error) {
	sess, err := sshClient.NewSession()
	if err != nil {
		return "", err
	}
	var closeOnce sync.Once
	closeSess := func() {
		closeOnce.Do(func() {
			_ = sess.Close()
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

func sshCommandRunner(sshClient *ssh.Client) func(context.Context, string) (string, error) {
	return func(ctx context.Context, cmd string) (string, error) {
		return runSSHSession(ctx, sshClient, cmd, nil)
	}
}

func sshComposeDeployer(sshClient *ssh.Client) func(context.Context, string, string, string) (string, error) {
	return func(ctx context.Context, project, dir, yamlContent string) (string, error) {
		qDir := shellSingleQuote(dir)
		if dir == "~" {
			qDir = `"$HOME"`
		} else if strings.HasPrefix(dir, "~/") {
			qDir = `"$HOME"/` + shellSingleQuote(dir[2:])
		}
		qProj := shellSingleQuote(project)
		cmd := fmt.Sprintf(
			"set -e; mkdir -p -- %s; tmp=%s/.docker-compose.yml.tmp.$$; trap 'rm -f -- \"$tmp\"' EXIT; cat > \"$tmp\" && mv -f -- \"$tmp\" %s/docker-compose.yml; trap - EXIT; cd -- %s; if docker compose version >/dev/null 2>&1; then docker compose -p %s up -d 2>&1; else docker-compose -p %s up -d 2>&1; fi",
			qDir, qDir, qDir, qDir, qProj, qProj,
		)
		out, err := runSSHSession(ctx, sshClient, cmd, strings.NewReader(yamlContent))
		if err != nil {
			return out, fmt.Errorf("部署 Compose 失败: %w\n%s", err, strings.TrimSpace(out))
		}
		return out, nil
	}
}

// ConnectSSH 建立 SSH 连接并返回 Docker Engine API 客户端。
// 优先使用 direct-streamlocal 转发至 docker.sock，失败时回退至 `docker system dial-stdio`。
func ConnectSSH(ctx context.Context, cfg store.ServerConfig, knownHostsPath string) (*Client, error) {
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
			}
			closeErr = sshClient.Close()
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
		c := NewClient(func(_ context.Context, _, _ string) (net.Conn, error) {
			return fn(sshClient, socketPath)
		}, label, nil)
		defer c.Close()
		probeCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
		defer cancel()
		_, err := c.Info(probeCtx)
		return err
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

	dialFn := func(_ context.Context, _, _ string) (net.Conn, error) {
		if useStdio {
			return dialStdio(sshClient, socketPath)
		}
		return dialStreamLocal(sshClient, socketPath)
	}
	client := NewClient(dialFn, transportName, closeFn)
	clientRef.Store(client)
	select {
	case <-done:
		client.MarkClosed()
		_ = client.Close()
		return nil, fmt.Errorf("SSH 连接在初始化期间已断开 (%s)", addr)
	default:
	}
	client.execShell = sshComposeDeployer(sshClient)
	client.runCmd = sshCommandRunner(sshClient)
	client.SetSFTPOpener(func() (*sftp.Client, error) {
		return sftp.NewClient(sshClient, sftp.MaxConcurrentRequestsPerFile(16))
	})
	client.SetShellOpener(sshShellOpener(sshClient))
	return client, nil
}
