// Package api 提供本地 DevDeck REST/WebSocket 接口以及内嵌的 SPA 静态资源。
package api

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"devdeck/internal/buildinfo"
	"devdeck/internal/db"
	"devdeck/internal/docker"
	"devdeck/internal/mcpserver"
	"devdeck/internal/mysqlclient"
	"devdeck/internal/redisclient"
	"devdeck/internal/store"
	"devdeck/internal/terminal"
	"devdeck/internal/workflow"

	"github.com/gorilla/websocket"
)

const (
	sessionCookieName         = "devdeck_session"
	defaultIdlePatrolInterval = 3 * time.Minute
	defaultIdleResourceMaxAge = 5 * time.Minute
)

type idleTrimmer interface {
	TrimIdle(time.Duration)
}

func trimIfSupported(target any, idleLimit time.Duration) {
	if t, ok := target.(idleTrimmer); ok {
		t.TrimIdle(idleLimit)
	}
}

// RuntimeInfo 描述运行时元数据、安全配置以及退出回调。
type RuntimeInfo struct {
	DataDir        string
	ListenAddr     string
	ExpectedPort   int
	DevOrigin      string
	SessionToken   string
	ExecutablePath string
	OnShutdown     func()
}

type activeWSConn struct {
	ws     *websocket.Conn
	cancel context.CancelFunc
}

// Server 暴露 DevDeck REST/WebSocket API 并托管内嵌的前端静态文件。
type Server struct {
	store         *store.Store
	db            *db.DB
	termHistory   *terminal.HistoryStore
	termSnippets  *terminal.SnippetStore
	fileBookmarks *BookmarkStore
	sqlScripts    *SQLScriptStore
	mgr           *docker.Manager
	tunnels       *docker.TunnelManager
	dbPool        *mysqlclient.PoolManager
	redisPool     *redisclient.PoolManager
	workbench     *workflow.Service
	mcpHandler    http.Handler
	staticFS      fs.FS
	fileServer    http.Handler
	upgrader      websocket.Upgrader
	runtime       RuntimeInfo
	shutdownOnce  sync.Once

	wsMu     sync.Mutex
	wsClosed bool
	activeWS map[*activeWSConn]struct{}

	patrolMu     sync.Mutex
	patrolCancel context.CancelFunc
	patrolWG     sync.WaitGroup
}

// SetRuntime 绑定桌面运行时元数据与安全回调，须在开始服务请求前调用。
func (s *Server) SetRuntime(info RuntimeInfo) {
	s.runtime = info
}

// SetDatabase 绑定用于持久化 AI 分析记录、终端历史/快捷命令、文件书签与 SQL 脚本库的 SQLite 句柄。
func (s *Server) SetDatabase(database *db.DB) {
	s.db = database
	if database != nil {
		s.termHistory = terminal.NewHistoryStore(database)
		s.termSnippets = terminal.NewSnippetStore(database)
		s.fileBookmarks = newBookmarkStore(database)
		s.sqlScripts = newSQLScriptStore(database)
		if database.WriteDB() != nil {
			_, _ = s.termHistory.PurgeSensitive(context.Background())
		}
	} else {
		s.termHistory = nil
		s.termSnippets = nil
		s.fileBookmarks = nil
		s.sqlScripts = nil
	}
}

// SetWorkbench 绑定基于 SQLite 的工作流/快照/聚类服务及只读 MCP 处理器。
func (s *Server) SetWorkbench(svc *workflow.Service) {
	s.workbench = svc
	if svc != nil {
		s.mcpHandler = mcpserver.NewHTTPHandler(svc)
	} else {
		s.mcpHandler = nil
	}
}

// NewServer 使用 st、mgr 和可选的 staticFS 创建 HTTP API 服务器。
func NewServer(st *store.Store, mgr *docker.Manager, staticFS fs.FS) *Server {
	s := &Server{
		store:     st,
		mgr:       mgr,
		tunnels:   docker.NewTunnelManager(mgr, st),
		dbPool:    mysqlclient.NewPoolManager(mgr, st),
		redisPool: redisclient.NewPoolManager(mgr, st),
		staticFS:  staticFS,
	}
	s.upgrader = websocket.Upgrader{
		ReadBufferSize:  8192,
		WriteBufferSize: 16384,
		CheckOrigin:     s.isAllowedOrigin,
	}
	if staticFS != nil {
		s.fileServer = http.FileServer(http.FS(staticFS))
	}
	s.startIdlePatrolWithFn(defaultIdlePatrolInterval, func() {
		s.TrimIdleResources(defaultIdleResourceMaxAge)
	})
	return s
}

func (s *Server) startIdlePatrolWithFn(interval time.Duration, fn func()) {
	if s == nil || interval <= 0 || fn == nil {
		return
	}
	s.patrolMu.Lock()
	if s.patrolCancel != nil {
		s.patrolMu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	s.patrolCancel = cancel
	s.patrolWG.Add(1)
	s.patrolMu.Unlock()

	go func() {
		defer s.patrolWG.Done()
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				fn()
			}
		}
	}()
}

// TrimIdleResources 按自顶向下顺序先回收空闲 MySQL/Redis 连接池，再回收底层空闲 SSH/Docker 客户端。
func (s *Server) TrimIdleResources(idleLimit time.Duration) {
	if s == nil {
		return
	}
	if idleLimit <= 0 {
		idleLimit = 2 * time.Minute
	}
	if s.dbPool != nil {
		trimIfSupported(s.dbPool, idleLimit)
	}
	if s.redisPool != nil {
		trimIfSupported(s.redisPool, idleLimit)
	}
	if s.mgr != nil {
		trimIfSupported(s.mgr, idleLimit)
	}
}

// Close 释放 API 服务器持有的已劫持 WebSocket 连接、后台空闲巡检协程、本地端口转发监听与数据库连接池等后台资源。
func (s *Server) Close() {
	if s == nil {
		return
	}
	s.patrolMu.Lock()
	patrolCancel := s.patrolCancel
	s.patrolCancel = nil
	s.patrolMu.Unlock()
	if patrolCancel != nil {
		patrolCancel()
	}
	s.patrolWG.Wait()

	s.wsMu.Lock()
	s.wsClosed = true
	conns := make([]*activeWSConn, 0, len(s.activeWS))
	for c := range s.activeWS {
		conns = append(conns, c)
	}
	clear(s.activeWS)
	s.wsMu.Unlock()

	for _, c := range conns {
		if c.cancel != nil {
			c.cancel()
		}
		if c.ws != nil {
			_ = c.ws.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(websocket.CloseGoingAway, "应用正在退出"),
				time.Now().Add(120*time.Millisecond),
			)
			_ = c.ws.Close()
		}
	}
	if s.tunnels != nil {
		s.tunnels.CloseAll()
	}
	if s.dbPool != nil {
		s.dbPool.CloseAll()
	}
	if s.redisPool != nil {
		s.redisPool.CloseAll()
	}
}

func (s *Server) upgradeAndTrackWS(
	w http.ResponseWriter,
	r *http.Request,
) (*websocket.Conn, context.Context, context.CancelFunc, func(), error) {
	s.wsMu.Lock()
	if s.wsClosed {
		s.wsMu.Unlock()
		writeError(w, http.StatusServiceUnavailable, "服务正在关闭")
		return nil, nil, nil, nil, errors.New("server closed")
	}
	s.wsMu.Unlock()

	ws, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	ctx, cancel := context.WithCancel(r.Context())
	entry := &activeWSConn{ws: ws, cancel: cancel}

	s.wsMu.Lock()
	if s.wsClosed {
		s.wsMu.Unlock()
		cancel()
		_ = ws.Close()
		return nil, nil, nil, nil, errors.New("server closed")
	}
	if s.activeWS == nil {
		s.activeWS = make(map[*activeWSConn]struct{})
	}
	s.activeWS[entry] = struct{}{}
	s.wsMu.Unlock()

	var once sync.Once
	cleanup := func() {
		once.Do(func() {
			s.wsMu.Lock()
			delete(s.activeWS, entry)
			s.wsMu.Unlock()
			cancel()
			_ = ws.Close()
		})
	}
	return ws, ctx, cancel, cleanup, nil
}

func (s *Server) abortStreamedDownload(
	r *http.Request,
	tw *trackingResponseWriter,
	serverID string,
	c *docker.Client,
	label string,
	err error,
) {
	log.Printf("%s: %v", label, err)
	if tw.writeErr == nil && r.Context().Err() == nil {
		s.maybeInvalidateClient(serverID, c, err)
	}
	panic(http.ErrAbortHandler)
}

func splitHostPortSafe(hostport string) (string, string) {
	host, port, err := net.SplitHostPort(hostport)
	if err != nil {
		return strings.Trim(hostport, "[]"), ""
	}
	return strings.Trim(host, "[]"), port
}

func isLoopbackHost(hostport string) bool {
	host, _ := splitHostPortSafe(hostport)
	return host == "127.0.0.1" || host == "localhost" || host == "::1"
}

func isLoopbackRemoteAddr(remoteAddr string) bool {
	if remoteAddr == "" {
		return false
	}
	host := remoteAddr
	if h, _, err := net.SplitHostPort(remoteAddr); err == nil {
		host = h
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}

type trackingResponseWriter struct {
	http.ResponseWriter
	wrote    bool
	writeErr error
}

func (tw *trackingResponseWriter) WriteHeader(statusCode int) {
	tw.wrote = true
	tw.ResponseWriter.WriteHeader(statusCode)
}

func (tw *trackingResponseWriter) Write(p []byte) (int, error) {
	tw.wrote = true
	n, err := tw.ResponseWriter.Write(p)
	if err != nil && tw.writeErr == nil {
		tw.writeErr = err
	}
	return n, err
}

func (tw *trackingResponseWriter) Flush() {
	if fl, ok := tw.ResponseWriter.(http.Flusher); ok {
		fl.Flush()
	}
}

func (tw *trackingResponseWriter) Unwrap() http.ResponseWriter {
	return tw.ResponseWriter
}

func (s *Server) isAllowedHost(hostHeader string) bool {
	if hostHeader == "" {
		return false
	}
	host, port := splitHostPortSafe(hostHeader)
	if !isLoopbackHost(host) {
		return false
	}
	if s.runtime.ExpectedPort > 0 && port != strconv.Itoa(s.runtime.ExpectedPort) {
		return false
	}
	return true
}

func (s *Server) isAllowedOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		// 仅在未启用会话 Token 时允许非浏览器调用方使用空 Origin，
		// 或对携带有效会话 Cookie / 请求头 Token 的已认证调用方放行。
		return s.runtime.SessionToken == "" || s.hasValidSession(r)
	}
	if s.runtime.DevOrigin != "" && origin == s.runtime.DevOrigin {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	if !isLoopbackHost(u.Host) {
		return false
	}
	_, origPort := splitHostPortSafe(u.Host)
	_, reqPort := splitHostPortSafe(r.Host)
	if s.runtime.ExpectedPort > 0 {
		return origPort == strconv.Itoa(s.runtime.ExpectedPort)
	}
	return origPort == reqPort
}

func (s *Server) hasValidSession(r *http.Request) bool {
	if s.runtime.SessionToken == "" {
		return true
	}
	expected := []byte(s.runtime.SessionToken)
	if c, err := r.Cookie(sessionCookieName); err == nil && subtle.ConstantTimeCompare([]byte(c.Value), expected) == 1 {
		return true
	}
	if tok := r.Header.Get("X-DevDeck-Token"); tok != "" && subtle.ConstantTimeCompare([]byte(tok), expected) == 1 {
		return true
	}
	return false
}

func (s *Server) requestGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Content-Security-Policy", "frame-ancestors 'none'")
		if !isLoopbackRemoteAddr(r.RemoteAddr) {
			writeError(w, http.StatusForbidden, "仅允许本机回环地址访问")
			return
		}
		if !s.isAllowedHost(r.Host) {
			writeError(w, http.StatusForbidden, "非法 Host 访问")
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/") {
			isHealth := r.Method == http.MethodGet && r.URL.Path == "/api/health"
			if !isHealth {
				sfs := r.Header.Get("Sec-Fetch-Site")
				isAllowedDev := s.runtime.DevOrigin != "" && r.Header.Get("Origin") == s.runtime.DevOrigin
				if sfs != "" && sfs != "same-origin" && sfs != "none" && !isAllowedDev {
					writeError(w, http.StatusForbidden, "拒绝跨站来源请求")
					return
				}
				if !s.hasValidSession(r) {
					writeError(w, http.StatusUnauthorized, "缺少有效会话凭证，请刷新应用窗口")
					return
				}
				if !s.isAllowedOrigin(r) {
					writeError(w, http.StatusForbidden, "拒绝跨站来源请求")
					return
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}

// Handler 返回挂载了 Host、Origin 与会话保护的根 HTTP 处理器。
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /api/health", s.handleHealth)
	mux.HandleFunc("GET /api/app/info", s.handleAppInfo)
	mux.HandleFunc("POST /api/app/shutdown", s.handleShutdown)

	mux.HandleFunc("GET /api/servers", s.handleListServers)
	mux.HandleFunc("POST /api/servers", s.handleCreateServer)
	mux.HandleFunc("POST /api/servers/test", s.handleTestServer)
	mux.HandleFunc("POST /api/servers/host-key/reset", s.handleResetHostKeyByAddr)
	mux.HandleFunc("PUT /api/servers/{id}", s.handleUpdateServer)
	mux.HandleFunc("DELETE /api/servers/{id}", s.handleDeleteServer)
	mux.HandleFunc("DELETE /api/servers/{id}/host-key", s.handleResetHostKey)

	mux.HandleFunc("GET /api/servers/{id}/info", s.handleServerInfo)
	mux.HandleFunc("GET /api/servers/{id}/host-metrics", s.handleHostMetrics)
	mux.HandleFunc("GET /api/servers/{id}/host-inspect", s.handleHostInspect)
	mux.HandleFunc("GET /api/servers/{id}/containers", s.handleListContainers)
	mux.HandleFunc("POST /api/servers/{id}/containers", s.handleCreateContainer)
	mux.HandleFunc("GET /api/servers/{id}/containers/{cid}", s.handleInspectContainer)
	mux.HandleFunc("DELETE /api/servers/{id}/containers/{cid}", s.handleRemoveContainer)
	mux.HandleFunc("POST /api/servers/{id}/containers/{cid}/{action}", s.handleContainerAction)
	mux.HandleFunc("GET /api/servers/{id}/containers/{cid}/stats", s.handleContainerStats)
	mux.HandleFunc("GET /api/servers/{id}/containers/{cid}/logs/download", s.handleDownloadLogs)
	mux.HandleFunc("POST /api/servers/{id}/containers/{cid}/logs/diagnose/stream", s.handleDiagnoseContainerLogsStream)
	mux.HandleFunc("GET /api/servers/{id}/containers/{cid}/logs/ws", s.handleLogsWS)
	mux.HandleFunc("GET /api/servers/{id}/containers/{cid}/exec/ws", s.handleExecWS)

	mux.HandleFunc("GET /api/servers/{id}/images", s.handleListImages)
	mux.HandleFunc("POST /api/servers/{id}/images/pull", s.handlePullImage)
	mux.HandleFunc("POST /api/servers/{id}/images/prune", s.handlePruneImages)
	mux.HandleFunc("DELETE /api/servers/{id}/images/{imgId}", s.handleRemoveImage)

	mux.HandleFunc("GET /api/servers/{id}/volumes", s.handleListVolumes)
	mux.HandleFunc("POST /api/servers/{id}/volumes", s.handleCreateVolume)
	mux.HandleFunc("POST /api/servers/{id}/volumes/prune", s.handlePruneVolumes)
	mux.HandleFunc("DELETE /api/servers/{id}/volumes/{name}", s.handleRemoveVolume)

	mux.HandleFunc("GET /api/servers/{id}/networks", s.handleListNetworks)
	mux.HandleFunc("POST /api/servers/{id}/networks", s.handleCreateNetwork)
	mux.HandleFunc("POST /api/servers/{id}/networks/prune", s.handlePruneNetworks)
	mux.HandleFunc("DELETE /api/servers/{id}/networks/{nid}", s.handleRemoveNetwork)

	mux.HandleFunc("GET /api/servers/{id}/stacks", s.handleListStacks)
	mux.HandleFunc("POST /api/servers/{id}/stacks/deploy", s.handleDeployStack)
	mux.HandleFunc("GET /api/servers/{id}/stacks/{name}/config", s.handleGetStackConfig)
	mux.HandleFunc("POST /api/servers/{id}/stacks/{name}/down", s.handleDownStack)
	mux.HandleFunc("POST /api/servers/{id}/stacks/{name}/{action}", s.handleStackAction)

	s.registerFileRoutes(mux)
	s.registerLocalFSRoutes(mux)
	s.registerTunnelRoutes(mux)
	s.registerDatabaseRoutes(mux)
	s.registerTerminalRoutes(mux)
	s.registerWorkbenchRoutes(mux)
	s.registerAIMCPRoutes(mux)

	if s.staticFS != nil {
		mux.HandleFunc("/", s.handleSPA)
	}

	return s.requestGuard(mux)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": friendlyErrorMessage(msg)})
}

func writeErrorCode(w http.ResponseWriter, status int, msg, code string) {
	if code == "" {
		writeError(w, status, msg)
		return
	}
	writeJSON(w, status, map[string]string{"error": friendlyErrorMessage(msg), "code": code})
}

func decodeJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) bool {
	return decodeJSONWithOptions(w, r, maxBytes, false, dst)
}

func decodeJSONOptional(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) bool {
	return decodeJSONWithOptions(w, r, maxBytes, true, dst)
}

func decodeJSONWithOptions(w http.ResponseWriter, r *http.Request, maxBytes int64, allowEmpty bool, dst any) bool {
	if r.Body == nil {
		if allowEmpty {
			return true
		}
		writeError(w, http.StatusBadRequest, "请求体不能为空")
		return false
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(dst); err != nil {
		if allowEmpty && errors.Is(err, io.EOF) {
			return true
		}
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "请求体超出大小限制")
			return false
		}
		writeError(w, http.StatusBadRequest, "请求参数格式错误: "+err.Error())
		return false
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		writeError(w, http.StatusBadRequest, "请求体包含多余内容")
		return false
	}
	return true
}

func queryBool(r *http.Request, key string) bool {
	v := r.URL.Query().Get(key)
	return v == "true" || v == "1"
}

func (s *Server) maybeInvalidate(serverID string, err error) {
	s.mgr.InvalidateIfBroken(serverID, err)
}

func (s *Server) maybeInvalidateClient(serverID string, c *docker.Client, err error) {
	s.mgr.InvalidateClientIfBroken(serverID, c, err)
}

// withClient 解析 Docker 客户端，将参数校验/未找到错误映射为 400/404，并使失效的 SSH 客户端过期。
func (s *Server) withClient(
	w http.ResponseWriter,
	r *http.Request,
	timeout time.Duration,
	fn func(ctx context.Context, c *docker.Client) error,
) {
	id := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()
	c, err := s.mgr.GetClient(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "主机不存在")
			return
		}
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	if err := fn(ctx, c); err != nil {
		if docker.IsBadInput(err) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		if docker.IsNotFound(err) {
			writeError(w, http.StatusNotFound, "资源不存在")
			return
		}
		s.maybeInvalidateClient(id, c, err)
		writeError(w, http.StatusBadGateway, err.Error())
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":  "ok",
		"app":     buildinfo.AppName,
		"version": buildinfo.Version,
	})
}

func (s *Server) handleAppInfo(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":     "ok",
		"app":        buildinfo.AppName,
		"version":    buildinfo.Version,
		"buildTime":  buildinfo.BuildTime,
		"dataDir":    s.runtime.DataDir,
		"listenAddr": s.runtime.ListenAddr,
	})
}

func (s *Server) handleShutdown(w http.ResponseWriter, _ *http.Request) {
	if s.runtime.OnShutdown == nil {
		writeError(w, http.StatusNotImplemented, "当前运行模式不支持页面退出")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "shutting_down"})
	s.shutdownOnce.Do(func() {
		go func() {
			time.Sleep(60 * time.Millisecond)
			s.runtime.OnShutdown()
		}()
	})
}

func (s *Server) handleListServers(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.store.List())
}

func (s *Server) handleCreateServer(w http.ResponseWriter, r *http.Request) {
	var in store.ServerInput
	if !decodeJSON(w, r, 1<<20, &in) {
		return
	}
	created, err := s.store.Create(in)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, created)
}

func (s *Server) handleUpdateServer(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var in store.ServerInput
	if !decodeJSON(w, r, 1<<20, &in) {
		return
	}
	updated, err := s.store.Update(id, in)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "主机不存在")
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if s.tunnels != nil {
		s.tunnels.StopServer(id)
		for _, depID := range s.store.DependentServerIDs(id) {
			s.tunnels.StopServer(depID)
		}
	}
	if s.dbPool != nil {
		s.dbPool.InvalidateServer(id)
	}
	if s.redisPool != nil {
		s.redisPool.InvalidateServer(id)
	}
	s.mgr.Invalidate(id)
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDeleteServer(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.store.Delete(id); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "主机不存在")
			return
		}
		if errors.Is(err, store.ErrProxyInUse) {
			writeError(w, http.StatusConflict, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if s.tunnels != nil {
		s.tunnels.StopServer(id)
	}
	if s.dbPool != nil {
		s.dbPool.InvalidateServer(id)
	}
	if s.redisPool != nil {
		s.redisPool.InvalidateServer(id)
	}
	if s.store != nil {
		_, _ = s.store.ClearServerDBConns(id)
	}
	s.mgr.Invalidate(id)
	cleanCtx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
	defer cancel()
	if s.fileBookmarks != nil {
		_ = s.fileBookmarks.ClearServer(cleanCtx, id)
	}
	if s.sqlScripts != nil {
		_ = s.sqlScripts.ClearServer(cleanCtx, id)
	}
	if s.termHistory != nil {
		_ = s.termHistory.Clear(cleanCtx, id)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) invalidateAffectedServers(affected []string) {
	if s.tunnels != nil {
		for _, sid := range affected {
			s.tunnels.StopServer(sid)
		}
	}
	if s.dbPool != nil {
		for _, sid := range affected {
			s.dbPool.InvalidateServer(sid)
		}
	}
	if s.redisPool != nil {
		for _, sid := range affected {
			s.redisPool.InvalidateServer(sid)
		}
	}
}

func (s *Server) handleResetHostKey(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	removed, affected, err := s.mgr.ResetHostKey(id)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrNotFound):
			writeError(w, http.StatusNotFound, "主机不存在")
		case docker.IsBadInput(err):
			writeError(w, http.StatusBadRequest, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, err.Error())
		}
		return
	}
	s.invalidateAffectedServers(affected)
	writeJSON(w, http.StatusOK, map[string]bool{"removed": removed})
}

func (s *Server) handleResetHostKeyByAddr(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Host      string `json:"host"`
		Port      int    `json:"port"`
		ScopedKey string `json:"scopedKey"`
	}
	if !decodeJSON(w, r, 16<<10, &body) {
		return
	}
	if body.Port == 0 {
		body.Port = 22
	}
	removed, affected, err := s.mgr.ResetHostKeyByAddr(body.Host, body.Port, body.ScopedKey)
	if err != nil {
		if docker.IsBadInput(err) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.invalidateAffectedServers(affected)
	writeJSON(w, http.StatusOK, map[string]bool{"removed": removed})
}

func (s *Server) handleHostMetrics(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" || id == docker.LocalServerID {
		writeErrorCode(w, http.StatusBadRequest, docker.ErrMetricsUnsupported.Error(), "metrics_unsupported")
		return
	}
	s.withClient(w, r, 10*time.Second, func(ctx context.Context, c *docker.Client) error {
		m, err := c.HostMetrics(ctx)
		if err != nil {
			if errors.Is(err, docker.ErrMetricsUnsupported) {
				writeErrorCode(w, http.StatusBadRequest, err.Error(), "metrics_unsupported")
				return nil
			}
			return err
		}
		writeJSON(w, http.StatusOK, m)
		return nil
	})
}

func (s *Server) handleHostInspect(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" || id == docker.LocalServerID {
		writeErrorCode(w, http.StatusBadRequest, docker.ErrMetricsUnsupported.Error(), "metrics_unsupported")
		return
	}
	s.withClient(w, r, 12*time.Second, func(ctx context.Context, c *docker.Client) error {
		res, err := c.HostInspect(ctx)
		if err != nil {
			if errors.Is(err, docker.ErrMetricsUnsupported) {
				writeErrorCode(w, http.StatusBadRequest, err.Error(), "metrics_unsupported")
				return nil
			}
			return err
		}
		writeJSON(w, http.StatusOK, res)
		return nil
	})
}

func (s *Server) handleTestServer(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID string `json:"id"`
		store.ServerInput
	}
	if !decodeJSON(w, r, 1<<20, &body) {
		return
	}
	cfg, err := s.store.MergeForTest(body.ID, body.ServerInput)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 35*time.Second)
	defer cancel()
	info, err := s.mgr.TestConnection(ctx, cfg)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, info)
}

func (s *Server) handleServerInfo(w http.ResponseWriter, r *http.Request) {
	s.withClient(w, r, 15*time.Second, func(ctx context.Context, c *docker.Client) error {
		info, err := c.Info(ctx)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, info)
		return nil
	})
}

func (s *Server) handleListContainers(w http.ResponseWriter, r *http.Request) {
	all := r.URL.Query().Get("all") != "false"
	s.withClient(w, r, 15*time.Second, func(ctx context.Context, c *docker.Client) error {
		list, err := c.ListContainers(ctx, all)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, list)
		return nil
	})
}

func (s *Server) handleInspectContainer(w http.ResponseWriter, r *http.Request) {
	cid := r.PathValue("cid")
	s.withClient(w, r, 15*time.Second, func(ctx context.Context, c *docker.Client) error {
		detail, err := c.InspectContainer(ctx, cid)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, detail)
		return nil
	})
}

func (s *Server) handleContainerAction(w http.ResponseWriter, r *http.Request) {
	cid := r.PathValue("cid")
	action := r.PathValue("action")
	s.withClient(w, r, 30*time.Second, func(ctx context.Context, c *docker.Client) error {
		if err := c.ContainerAction(ctx, cid, action); err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "action": action})
		return nil
	})
}

func (s *Server) handleContainerStats(w http.ResponseWriter, r *http.Request) {
	cid := r.PathValue("cid")
	s.withClient(w, r, 15*time.Second, func(ctx context.Context, c *docker.Client) error {
		st, err := c.ContainerStats(ctx, cid)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, st)
		return nil
	})
}

func parseTail(val string, fallback int) int {
	if val == "" {
		return fallback
	}
	n, err := strconv.Atoi(val)
	if err != nil || n <= 0 {
		return fallback
	}
	return min(n, 20000)
}

func (s *Server) handleDownloadLogs(w http.ResponseWriter, r *http.Request) {
	cid := r.PathValue("cid")
	tail := parseTail(r.URL.Query().Get("tail"), 1000)
	s.withClient(w, r, 5*time.Minute, func(ctx context.Context, c *docker.Client) error {
		detail, err := c.InspectContainer(ctx, cid)
		if err != nil {
			return err
		}
		rc, err := c.OpenLogs(ctx, cid, false, tail, true)
		if err != nil {
			return err
		}
		defer rc.Close()

		safeName := strings.NewReplacer("/", "_", "\\", "_", " ", "_", ":", "_").Replace(detail.Name)
		filename := fmt.Sprintf("%s-%s.log", safeName, time.Now().Format("20060102-150405"))
		cd := mime.FormatMediaType("attachment", map[string]string{"filename": filename})
		if cd == "" {
			cd = `attachment; filename="container.log"`
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Content-Disposition", cd)

		tw := &trackingResponseWriter{ResponseWriter: w}
		if err := docker.StreamLogs(rc, detail.Tty, func(e docker.LogEntry) error {
			if e.Timestamp != "" {
				_, wErr := fmt.Fprintf(tw, "%s [%s] %s\n", e.Timestamp, e.Stream, e.Line)
				return wErr
			}
			_, wErr := fmt.Fprintf(tw, "[%s] %s\n", e.Stream, e.Line)
			return wErr
		}); err != nil {
			if !tw.wrote {
				w.Header().Del("Content-Type")
				w.Header().Del("Content-Disposition")
				return err
			}
			s.abortStreamedDownload(r, tw, r.PathValue("id"), c, fmt.Sprintf("下载日志流中断 (%s)", cid), err)
		}
		return nil
	})
}
