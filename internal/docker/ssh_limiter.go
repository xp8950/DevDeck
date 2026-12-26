package docker

import (
	"context"
	"errors"
	"net"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

type sshChannelPriority int

const (
	sshPriorityLow    sshChannelPriority = 0
	sshPriorityNormal sshChannelPriority = 1
	sshPriorityHigh   sshChannelPriority = 2
)

type sshPriorityCtxKey struct{}

func withSSHChannelPriority(ctx context.Context, prio sshChannelPriority) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, sshPriorityCtxKey{}, prio)
}

func sshChannelPriorityFromContext(ctx context.Context) sshChannelPriority {
	if ctx == nil {
		return sshPriorityNormal
	}
	if p, ok := ctx.Value(sshPriorityCtxKey{}).(sshChannelPriority); ok {
		return p
	}
	return sshPriorityNormal
}

// ErrSSHChannelLimit 表示目标主机的 SSH 并发通道/会话数已达限流或远端 MaxSessions 上限。
var ErrSSHChannelLimit = errors.New("远端 SSH 并发通道数已达上限（MaxSessions），请暂停部分实时日志流或关闭后台自动刷新后重试")

// IsSSHChannelRejected 判断 err 是否为远端 sshd 拒绝新开通道（如 MaxSessions 满导致的 administratively prohibited / open failed / resource shortage）。
func IsSSHChannelRejected(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ErrSSHChannelLimit) {
		return true
	}
	var openErr *ssh.OpenChannelError
	if errors.As(err, &openErr) {
		return openErr.Reason == ssh.Prohibited || openErr.Reason == ssh.ResourceShortage
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "administratively prohibited") ||
		strings.Contains(lower, "channel open failed") ||
		strings.Contains(lower, "maxsessions") ||
		strings.Contains(lower, "resource shortage") ||
		(strings.Contains(lower, "open failed") && strings.Contains(lower, "ssh"))
}

type sshWaiter struct {
	prio    sshChannelPriority
	ready   chan struct{}
	granted bool
	removed bool
}

var defaultSSHRetryDelays = []time.Duration{
	120 * time.Millisecond,
	260 * time.Millisecond,
	550 * time.Millisecond,
}

// sshChannelLimiter 按主机控制 SSH 并发通道与会话数，为高优先级操作（终端、手动命令、SFTP）保留专属余量并按优先级唤醒等待者。
type sshChannelLimiter struct {
	maxTotal       int
	reservedHigh   int
	maxLow         int
	onPressure     func()
	retryDelays    []time.Duration
	lowWaitTimeout time.Duration

	mu        sync.Mutex
	active    int
	activeLow int
	waiters   []*sshWaiter
}

func newSSHChannelLimiter(maxTotal, reservedHigh, maxLow int, onPressure func()) *sshChannelLimiter {
	if maxTotal < 1 {
		maxTotal = 1
	}
	if reservedHigh < 0 {
		reservedHigh = 0
	}
	if reservedHigh >= maxTotal {
		reservedHigh = maxTotal - 1
	}
	if maxLow < 1 {
		maxLow = 1
	}
	normalCap := maxTotal - reservedHigh
	if maxLow > normalCap && normalCap > 0 {
		maxLow = normalCap
	}
	return &sshChannelLimiter{
		maxTotal:       maxTotal,
		reservedHigh:   reservedHigh,
		maxLow:         maxLow,
		onPressure:     onPressure,
		retryDelays:    defaultSSHRetryDelays,
		lowWaitTimeout: 2500 * time.Millisecond,
	}
}

func (l *sshChannelLimiter) canGrantLocked(prio sshChannelPriority) bool {
	if l.active >= l.maxTotal {
		return false
	}
	switch prio {
	case sshPriorityHigh:
		return true
	case sshPriorityNormal:
		return l.active < l.maxTotal-l.reservedHigh
	default:
		return l.active < l.maxTotal-l.reservedHigh && l.activeLow < l.maxLow
	}
}

func (l *sshChannelLimiter) TriggerPressure() {
	if l != nil && l.onPressure != nil {
		l.onPressure()
	}
}

func (l *sshChannelLimiter) Acquire(ctx context.Context, prio sshChannelPriority) (func(), error) {
	if l == nil {
		return func() {}, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	l.mu.Lock()
	if l.canGrantLocked(prio) {
		l.active++
		if prio == sshPriorityLow {
			l.activeLow++
		}
		l.mu.Unlock()
		return l.makeReleaser(prio), nil
	}

	w := &sshWaiter{
		prio:  prio,
		ready: make(chan struct{}),
	}
	// 按优先级降序插入，同优先级保持 FIFO，保证终端与手动操作插队在后台轮询/日志流之前。
	idx := len(l.waiters)
	for i, existing := range l.waiters {
		if prio > existing.prio {
			idx = i
			break
		}
	}
	l.waiters = append(l.waiters, nil)
	copy(l.waiters[idx+1:], l.waiters[idx:])
	l.waiters[idx] = w
	l.mu.Unlock()

	// 发生竞争时通知释放空闲 HTTP Keep-Alive 连接以立即回收 SSH 通道。
	l.TriggerPressure()

	var lowTimer *time.Timer
	var lowTimeoutCh <-chan time.Time
	if prio == sshPriorityLow && l.lowWaitTimeout > 0 {
		lowTimer = time.NewTimer(l.lowWaitTimeout)
		defer lowTimer.Stop()
		lowTimeoutCh = lowTimer.C
	}

	select {
	case <-w.ready:
		return l.makeReleaser(prio), nil
	case <-lowTimeoutCh:
		if l.cancelWaiter(w) {
			return nil, ErrSSHChannelLimit
		}
		return l.makeReleaser(prio), nil
	case <-ctx.Done():
		if l.cancelWaiter(w) {
			return nil, ctx.Err()
		}
		// 极窄竞态：恰好已被授予槽位但调用方 ctx 同时取消，立即归还槽位再返回错误。
		l.release(prio)
		return nil, ctx.Err()
	}
}

// cancelWaiter 尝试将尚未授予槽位的等待者移除；返回 true 表示成功取消，false 表示已被授予槽位。
func (l *sshChannelLimiter) cancelWaiter(w *sshWaiter) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if w.granted {
		return false
	}
	if !w.removed {
		w.removed = true
		for i, cur := range l.waiters {
			if cur == w {
				l.waiters = append(l.waiters[:i], l.waiters[i+1:]...)
				break
			}
		}
	}
	return true
}

func (l *sshChannelLimiter) makeReleaser(prio sshChannelPriority) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			l.release(prio)
		})
	}
}

func (l *sshChannelLimiter) release(prio sshChannelPriority) {
	l.mu.Lock()
	if l.active > 0 {
		l.active--
	}
	if prio == sshPriorityLow && l.activeLow > 0 {
		l.activeLow--
	}
	// 从最高优先级开始扫描并唤醒可满足条件的等待者。
	for i := 0; i < len(l.waiters); {
		w := l.waiters[i]
		if l.canGrantLocked(w.prio) {
			l.waiters = append(l.waiters[:i], l.waiters[i+1:]...)
			w.granted = true
			l.active++
			if w.prio == sshPriorityLow {
				l.activeLow++
			}
			close(w.ready)
			continue
		}
		i++
	}
	l.mu.Unlock()
}

// acquireAndOpenSSH 获取主机 SSH 通道槽位并执行 open；若远端返回通道上限/拒绝错误则触发空闲释放并按指数退避重试。
func acquireAndOpenSSH[T any](
	ctx context.Context,
	l *sshChannelLimiter,
	prio sshChannelPriority,
	open func() (T, error),
) (T, func(), error) {
	var zero T
	delays := defaultSSHRetryDelays
	if l != nil && len(l.retryDelays) > 0 {
		delays = l.retryDelays
	}
	maxAttempts := len(delays) + 1
	for attempt := 0; attempt < maxAttempts; attempt++ {
		rel, err := l.Acquire(ctx, prio)
		if err != nil {
			return zero, nil, err
		}
		val, openErr := open()
		if openErr == nil {
			return val, rel, nil
		}
		rel()
		if !IsSSHChannelRejected(openErr) || attempt == maxAttempts-1 {
			return zero, nil, openErr
		}
		l.TriggerPressure()
		timer := time.NewTimer(delays[attempt])
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return zero, nil, ctx.Err()
		}
	}
	return zero, nil, ErrSSHChannelLimit
}

// retrySSHOpen 针对不占用 MaxSessions 槽位但可能偶发被限流的非会话通道（如 direct-tcpip）提供指数退避重试。
func retrySSHOpen[T any](
	ctx context.Context,
	onPressure func(),
	open func() (T, error),
) (T, error) {
	var zero T
	maxAttempts := len(defaultSSHRetryDelays) + 1
	for attempt := 0; attempt < maxAttempts; attempt++ {
		val, err := open()
		if err == nil {
			return val, nil
		}
		if !IsSSHChannelRejected(err) || attempt == maxAttempts-1 {
			return zero, err
		}
		if onPressure != nil {
			onPressure()
		}
		timer := time.NewTimer(defaultSSHRetryDelays[attempt])
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return zero, ctx.Err()
		}
	}
	return zero, ErrSSHChannelLimit
}

type releaseConn struct {
	net.Conn
	release func()
	once    sync.Once
}

func (c *releaseConn) Close() error {
	err := c.Conn.Close()
	c.once.Do(func() {
		if c.release != nil {
			c.release()
		}
	})
	return err
}

func (c *releaseConn) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

type releasePTYSession struct {
	PTYSession
	release func()
	once    sync.Once
}

func (p *releasePTYSession) Close() error {
	err := p.PTYSession.Close()
	p.once.Do(func() {
		if p.release != nil {
			p.release()
		}
	})
	return err
}
