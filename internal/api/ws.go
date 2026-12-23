package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"devdeck/internal/docker"

	"github.com/gorilla/websocket"
)

func pumpLogStream(ctx context.Context, cancel context.CancelFunc, rc io.Reader, tty bool, send func(any) error) error {
	const maxBatch = 64
	var (
		batchMu sync.Mutex
		batch   = make([]docker.LogEntry, 0, maxBatch)
	)
	flush := func() error {
		batchMu.Lock()
		if len(batch) == 0 {
			batchMu.Unlock()
			return nil
		}
		out := batch
		batch = make([]docker.LogEntry, 0, maxBatch)
		batchMu.Unlock()
		return send(map[string]any{"type": "logs", "entries": out})
	}

	doneCh := make(chan struct{})
	var tickerWG sync.WaitGroup
	tickerWG.Add(1)
	go func() {
		defer tickerWG.Done()
		ticker := time.NewTicker(80 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				if err := flush(); err != nil {
					cancel()
					return
				}
			case <-doneCh:
				return
			case <-ctx.Done():
				return
			}
		}
	}()

	err := docker.StreamLogs(rc, tty, func(e docker.LogEntry) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		batchMu.Lock()
		batch = append(batch, e)
		shouldFlush := len(batch) >= maxBatch
		batchMu.Unlock()
		if shouldFlush {
			return flush()
		}
		return nil
	})
	close(doneCh)
	tickerWG.Wait()
	if ctx.Err() == nil {
		_ = flush()
	}
	return err
}

func (s *Server) handleLogsWS(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	cid := r.PathValue("cid")
	tail := parseTail(r.URL.Query().Get("tail"), 300)
	timestamps := r.URL.Query().Get("timestamps") != "false"

	ws, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	ws.SetReadLimit(64 << 10)

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	go func() {
		for {
			if _, _, err := ws.ReadMessage(); err != nil {
				cancel()
				return
			}
		}
	}()

	var writeMu sync.Mutex
	sendJSON := func(v any) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
		return ws.WriteJSON(v)
	}
	var c *docker.Client
	fail := func(err error, invalidate bool) {
		if invalidate {
			s.maybeInvalidateClient(id, c, err)
		}
		_ = sendJSON(map[string]string{"type": "error", "message": err.Error()})
	}

	c, err = s.mgr.GetClient(ctx, id)
	if err != nil {
		fail(err, false)
		return
	}
	detail, err := c.InspectContainer(ctx, cid)
	if err != nil {
		fail(err, true)
		return
	}
	rc, err := c.OpenLogs(ctx, cid, true, tail, timestamps)
	if err != nil {
		fail(err, true)
		return
	}
	defer rc.Close()

	go func() {
		<-ctx.Done()
		_ = rc.Close()
	}()

	_ = sendJSON(map[string]any{"type": "ready", "tty": detail.Tty, "name": detail.Name})

	err = pumpLogStream(ctx, cancel, rc, detail.Tty, sendJSON)
	if err != nil && !errors.Is(err, context.Canceled) && ctx.Err() == nil {
		fail(err, true)
		return
	}
	_ = sendJSON(map[string]string{"type": "end"})
}

func resolveExecCommands(requested string) [][]string {
	switch requested {
	case "", "auto":
		return [][]string{
			{"/bin/sh", "-c", "if [ -x /bin/bash ]; then exec /bin/bash; elif command -v bash >/dev/null 2>&1; then exec bash; else exec /bin/sh; fi"},
			{"sh"},
		}
	case "/bin/bash", "/bin/sh", "/bin/ash", "sh", "bash":
		return [][]string{{requested}}
	default:
		return [][]string{{"/bin/sh"}, {"sh"}}
	}
}

func openExecSession(ctx context.Context, c *docker.Client, cid, shellReq string) (string, io.ReadWriteCloser, io.Reader, error) {
	var lastErr error
	for _, cmd := range resolveExecCommands(shellReq) {
		eid, err := c.CreateExec(ctx, cid, cmd)
		if err != nil {
			lastErr = err
			continue
		}
		rawConn, bufReader, err := c.AttachExec(ctx, eid)
		if err != nil {
			lastErr = err
			continue
		}
		return eid, rawConn, bufReader, nil
	}
	if lastErr == nil {
		lastErr = errors.New("无法启动容器终端")
	}
	return "", nil, nil, lastErr
}

func clampTermSize(cols, rows int) (int, int) {
	if cols <= 0 {
		cols = 120
	}
	if rows <= 0 {
		rows = 30
	}
	return max(20, min(cols, 500)), max(5, min(rows, 200))
}

func sanitizeTermText(msg string) string {
	var b strings.Builder
	b.Grow(len(msg))
	for _, r := range msg {
		if r >= 0x20 && r != 0x7f && (r < 0x80 || r > 0x9f) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// pumpPTYWebSocket 在 WebSocket 与交互式 PTY 流之间双向转发数据，并处理 resize 控制帧。
func pumpPTYWebSocket(
	ctx context.Context,
	cancel context.CancelFunc,
	ws *websocket.Conn,
	writer io.Writer,
	reader io.Reader,
	closer io.Closer,
	sendBytes func([]byte) error,
	resizeFn func(cols, rows int),
) {
	// 取消时关闭两端，避免 stdout 协程或 ws.ReadMessage 阻塞。
	go func() {
		<-ctx.Done()
		_ = closer.Close()
		_ = ws.Close()
	}()

	go func() {
		defer cancel()
		buf := make([]byte, 4096)
		for {
			n, readErr := reader.Read(buf)
			if n > 0 {
				if wErr := sendBytes(buf[:n]); wErr != nil {
					return
				}
			}
			if readErr != nil {
				return
			}
		}
	}()

	for {
		msgType, data, err := ws.ReadMessage()
		if err != nil {
			cancel()
			return
		}
		if msgType == websocket.TextMessage && len(data) > 0 && data[0] == '{' {
			var ctrl struct {
				Type string `json:"type"`
				Cols int    `json:"cols"`
				Rows int    `json:"rows"`
			}
			if json.Unmarshal(data, &ctrl) == nil && ctrl.Type == "resize" {
				if resizeFn != nil {
					rc, rr := clampTermSize(ctrl.Cols, ctrl.Rows)
					resizeFn(rc, rr)
				}
				continue
			}
		}
		if _, err := writer.Write(data); err != nil {
			cancel()
			return
		}
	}
}

func newWSTermSenders(ws *websocket.Conn) (sendBytes func([]byte) error, sendErr func(string)) {
	var writeMu sync.Mutex
	sendBytes = func(data []byte) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
		return ws.WriteMessage(websocket.BinaryMessage, data)
	}
	sendErr = func(msg string) {
		_ = sendBytes([]byte("\r\n\x1b[31m[DevDeck] " + sanitizeTermText(msg) + "\x1b[0m\r\n"))
	}
	return sendBytes, sendErr
}

func (s *Server) handleExecWS(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	cid := r.PathValue("cid")
	shellReq := r.URL.Query().Get("shell")
	rawCols, _ := strconv.Atoi(r.URL.Query().Get("cols"))
	rawRows, _ := strconv.Atoi(r.URL.Query().Get("rows"))
	cols, rows := clampTermSize(rawCols, rawRows)

	ws, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	ws.SetReadLimit(64 << 10)

	sendBytes, sendErr := newWSTermSenders(ws)

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	c, err := s.mgr.GetClient(ctx, id)
	if err != nil {
		sendErr(err.Error())
		return
	}
	openCtx, openCancel := context.WithTimeout(ctx, 15*time.Second)
	execID, conn, br, err := openExecSession(openCtx, c, cid, shellReq)
	openCancel()
	if err != nil {
		s.maybeInvalidateClient(id, c, err)
		sendErr(err.Error())
		return
	}
	defer conn.Close()

	resize := func(rc, rr int) {
		rCtx, rCancel := context.WithTimeout(ctx, 5*time.Second)
		_ = c.ResizeExec(rCtx, execID, rc, rr)
		rCancel()
	}
	resize(cols, rows)

	pumpPTYWebSocket(ctx, cancel, ws, conn, br, conn, sendBytes, resize)
}
