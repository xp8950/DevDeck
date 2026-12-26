package api

import (
	"context"
	"net/http"
	"strings"
	"time"

	"devdeck/internal/redisclient"
	"devdeck/internal/store"
)

func (s *Server) registerRedisRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/servers/{id}/db/connections/{connId}/redis/summary", s.handleRedisSummary)
	mux.HandleFunc("POST /api/servers/{id}/db/connections/{connId}/redis/keys/scan", s.handleRedisScanKeys)
	mux.HandleFunc("POST /api/servers/{id}/db/connections/{connId}/redis/keys/get", s.handleRedisGetKey)
	mux.HandleFunc("POST /api/servers/{id}/db/connections/{connId}/redis/keys/set", s.handleRedisSetKey)
	mux.HandleFunc("POST /api/servers/{id}/db/connections/{connId}/redis/keys/ttl", s.handleRedisUpdateTTL)
	mux.HandleFunc("POST /api/servers/{id}/db/connections/{connId}/redis/keys/rename", s.handleRedisRenameKey)
	mux.HandleFunc("POST /api/servers/{id}/db/connections/{connId}/redis/keys/delete", s.handleRedisDeleteKeys)
	mux.HandleFunc("POST /api/servers/{id}/db/connections/{connId}/redis/exec", s.handleRedisExec)
}

func (s *Server) requireRedisConn(w http.ResponseWriter, r *http.Request) (string, string, bool) {
	serverID, ok := s.requireValidServer(w, r)
	if !ok {
		return "", "", false
	}
	connID := strings.TrimSpace(r.PathValue("connId"))
	if connID == "" {
		writeError(w, http.StatusBadRequest, "数据库连接 ID 不能为空")
		return "", "", false
	}
	if s.store == nil {
		writeError(w, http.StatusInternalServerError, "配置存储未初始化")
		return "", "", false
	}
	view, err := s.store.GetDBConnView(serverID, connID)
	if err != nil {
		s.writeDBError(w, serverID, err)
		return "", "", false
	}
	if store.NormalizeDBType(view.Type) != store.DBTypeRedis {
		writeErrorCode(w, http.StatusBadRequest, "当前连接不是 Redis 类型", "engine_mismatch")
		return "", "", false
	}
	return serverID, connID, true
}

func (s *Server) handleRedisSummary(w http.ResponseWriter, r *http.Request) {
	serverID, connID, ok := s.requireRedisConn(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	res, err := s.redisPool.GetSummary(ctx, serverID, connID)
	if err != nil {
		s.writeDBError(w, serverID, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleRedisScanKeys(w http.ResponseWriter, r *http.Request) {
	serverID, connID, ok := s.requireRedisConn(w, r)
	if !ok {
		return
	}
	var in redisclient.RedisScanInput
	if !decodeJSONOptional(w, r, 16<<10, &in) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	res, err := s.redisPool.ScanKeys(ctx, serverID, connID, in)
	if err != nil {
		s.writeDBError(w, serverID, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleRedisGetKey(w http.ResponseWriter, r *http.Request) {
	serverID, connID, ok := s.requireRedisConn(w, r)
	if !ok {
		return
	}
	var in redisclient.RedisKeyDetailInput
	if !decodeJSON(w, r, 64<<10, &in) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	res, err := s.redisPool.GetKeyDetail(ctx, serverID, connID, in)
	if err != nil {
		s.writeDBError(w, serverID, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleRedisSetKey(w http.ResponseWriter, r *http.Request) {
	serverID, connID, ok := s.requireRedisConn(w, r)
	if !ok {
		return
	}
	var in redisclient.RedisKeySetInput
	if !decodeJSON(w, r, 2<<20, &in) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	if err := s.redisPool.SetKey(ctx, serverID, connID, in); err != nil {
		s.writeDBError(w, serverID, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) handleRedisUpdateTTL(w http.ResponseWriter, r *http.Request) {
	serverID, connID, ok := s.requireRedisConn(w, r)
	if !ok {
		return
	}
	var in redisclient.RedisTTLInput
	if !decodeJSON(w, r, 16<<10, &in) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	if err := s.redisPool.UpdateTTL(ctx, serverID, connID, in); err != nil {
		s.writeDBError(w, serverID, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) handleRedisRenameKey(w http.ResponseWriter, r *http.Request) {
	serverID, connID, ok := s.requireRedisConn(w, r)
	if !ok {
		return
	}
	var in redisclient.RedisRenameInput
	if !decodeJSON(w, r, 32<<10, &in) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	if err := s.redisPool.RenameKey(ctx, serverID, connID, in); err != nil {
		s.writeDBError(w, serverID, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) handleRedisDeleteKeys(w http.ResponseWriter, r *http.Request) {
	serverID, connID, ok := s.requireRedisConn(w, r)
	if !ok {
		return
	}
	var in redisclient.RedisDeleteInput
	if !decodeJSON(w, r, 64<<10, &in) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	res, err := s.redisPool.DeleteKeys(ctx, serverID, connID, in)
	if err != nil {
		s.writeDBError(w, serverID, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleRedisExec(w http.ResponseWriter, r *http.Request) {
	serverID, connID, ok := s.requireRedisConn(w, r)
	if !ok {
		return
	}
	var in redisclient.RedisExecInput
	if !decodeJSON(w, r, 256<<10, &in) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	res, err := s.redisPool.ExecuteCommand(ctx, serverID, connID, in)
	if err != nil {
		s.writeDBError(w, serverID, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}
