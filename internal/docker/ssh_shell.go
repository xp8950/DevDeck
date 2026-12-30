package docker

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"

	"golang.org/x/crypto/ssh"
)

// ErrShellUnsupported 表示当前主机连接不支持宿主机 SSH 交互终端（例如本机 local 引擎）。
var ErrShellUnsupported = errors.New("宿主机终端仅支持远程 SSH 主机")

// PTYSession 表示一个交互式远端伪终端会话。
type PTYSession interface {
	io.ReadWriteCloser
	Resize(cols, rows int) error
	Wait() error
}

// HostShellOptions 描述宿主机 SSH 交互终端的启动参数。
type HostShellOptions struct {
	Cols  int
	Rows  int
	Shell string
	Cwd   string
}

var allowedHostShells = map[string]bool{
	"":          true,
	"auto":      true,
	"/bin/bash": true,
	"/bin/sh":   true,
	"/bin/zsh":  true,
	"/bin/ash":  true,
}

func buildHostShellCommand(shell, cwd string) (cmd string, useShell bool, err error) {
	sh := strings.TrimSpace(shell)
	if !allowedHostShells[sh] {
		return "", false, &BadInputError{Message: fmt.Sprintf("不支持的终端 Shell: %s", sh)}
	}
	dir, err := validateRemotePath(cwd)
	if err != nil {
		return "", false, err
	}
	if (sh == "" || sh == "auto") && dir == "" {
		return "", true, nil
	}

	var parts []string
	if dir != "" {
		switch {
		case dir == "~":
			parts = append(parts, `cd -- "$HOME" 2>/dev/null || true`)
		case strings.HasPrefix(dir, "~/"):
			parts = append(parts, `cd -- "$HOME"/`+shellSingleQuote(dir[2:])+` 2>/dev/null || true`)
		default:
			parts = append(parts, `cd -- `+shellSingleQuote(dir)+` 2>/dev/null || true`)
		}
	}

	if sh == "" || sh == "auto" {
		parts = append(parts, `exec "${SHELL:-/bin/bash}" -il`)
	} else {
		parts = append(parts, "exec "+sh+" -il")
	}
	return wrapPOSIXShell(strings.Join(parts, "; ")), false, nil
}

type sshPTYSession struct {
	sess      *ssh.Session
	stdin     io.WriteCloser
	stdout    io.Reader
	closeOnce sync.Once
}

func (s *sshPTYSession) Read(p []byte) (int, error)  { return s.stdout.Read(p) }
func (s *sshPTYSession) Write(p []byte) (int, error) { return s.stdin.Write(p) }
func (s *sshPTYSession) Resize(cols, rows int) error {
	if cols <= 0 || rows <= 0 {
		return nil
	}
	return s.sess.WindowChange(rows, cols)
}
func (s *sshPTYSession) Wait() error { return s.sess.Wait() }
func (s *sshPTYSession) Close() error {
	var err error
	s.closeOnce.Do(func() {
		_ = s.stdin.Close()
		err = s.sess.Close()
	})
	return err
}

func sshShellOpener(sshClient *ssh.Client, lim *sshChannelLimiter) func(ctx context.Context, opts HostShellOptions) (PTYSession, error) {
	return func(ctx context.Context, opts HostShellOptions) (PTYSession, error) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		cmd, useShell, err := buildHostShellCommand(opts.Shell, opts.Cwd)
		if err != nil {
			return nil, err
		}
		cols, rows := opts.Cols, opts.Rows
		if cols <= 0 {
			cols = 120
		}
		if rows <= 0 {
			rows = 30
		}

		sess, rel, err := acquireAndOpenSSH(ctx, lim, sshPriorityHigh, func() (*ssh.Session, error) {
			return sshClient.NewSession()
		})
		if err != nil {
			return nil, fmt.Errorf("打开 SSH 终端会话失败: %w", err)
		}
		cancelDone := make(chan struct{})
		go func() {
			select {
			case <-ctx.Done():
				_ = sess.Close()
			case <-cancelDone:
			}
		}()

		cleanup := func(cause error) (PTYSession, error) {
			close(cancelDone)
			_ = sess.Close()
			if rel != nil {
				rel()
			}
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, cause
		}

		modes := ssh.TerminalModes{
			ssh.ECHO:          1,
			ssh.TTY_OP_ISPEED: 14400,
			ssh.TTY_OP_OSPEED: 14400,
		}
		if err := sess.RequestPty("xterm-256color", rows, cols, modes); err != nil {
			return cleanup(fmt.Errorf("申请远端伪终端失败: %w", err))
		}
		stdin, err := sess.StdinPipe()
		if err != nil {
			return cleanup(fmt.Errorf("获取终端标准输入失败: %w", err))
		}
		stdout, err := sess.StdoutPipe()
		if err != nil {
			return cleanup(fmt.Errorf("获取终端标准输出失败: %w", err))
		}
		if useShell {
			if err := sess.Shell(); err != nil {
				return cleanup(fmt.Errorf("启动远端 Shell 失败: %w", err))
			}
		} else {
			if err := sess.Start(cmd); err != nil {
				return cleanup(fmt.Errorf("启动远端 Shell 失败: %w", err))
			}
		}
		close(cancelDone)
		return &releasePTYSession{
			PTYSession: &sshPTYSession{sess: sess, stdin: stdin, stdout: stdout},
			release:    rel,
		}, nil
	}
}

// SetShellOpener 绑定宿主机交互式 SSH 伪终端工厂。
func (c *Client) SetShellOpener(fn func(ctx context.Context, opts HostShellOptions) (PTYSession, error)) {
	c.shellMu.Lock()
	c.openShell = fn
	c.shellMu.Unlock()
}

// SupportsShell 判断当前客户端是否支持宿主机 SSH 交互终端。
func (c *Client) SupportsShell() bool {
	c.shellMu.Lock()
	defer c.shellMu.Unlock()
	return c.openShell != nil
}

// OpenHostShell 在当前 SSH 主机上启动一个带 PTY 的交互式终端会话。
func (c *Client) OpenHostShell(ctx context.Context, opts HostShellOptions) (PTYSession, error) {
	c.shellMu.Lock()
	opener := c.openShell
	c.shellMu.Unlock()
	if opener == nil {
		return nil, ErrShellUnsupported
	}
	pty, err := opener(ctx, opts)
	if err != nil {
		return nil, err
	}
	return c.trackPTYSession(pty), nil
}
