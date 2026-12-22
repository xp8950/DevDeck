//go:build !windows

package docker

import (
	"context"
	"net"
	"time"

	"devdeck/internal/store"
)

// ConnectLocal 连接本地 Docker 守护进程的 Unix Socket。
func ConnectLocal() *Client {
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	return NewClient(func(ctx context.Context, _, _ string) (net.Conn, error) {
		return dialer.DialContext(ctx, "unix", store.DefaultSocketPath)
	}, "local-unix", nil)
}
