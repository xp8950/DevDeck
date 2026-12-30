package api

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"slices"
	"strings"
	"time"

	"devdeck/internal/ai"
	"devdeck/internal/docker"
	"devdeck/internal/logclean"
	"devdeck/internal/mysqlclient"
	"devdeck/internal/redisclient"
	"devdeck/internal/store"

	"github.com/go-sql-driver/mysql"
)

func (s *Server) registerDatabaseRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/servers/{id}/db/connections", s.handleListDBConnections)
	mux.HandleFunc("POST /api/servers/{id}/db/connections", s.handleCreateDBConnection)
	mux.HandleFunc("POST /api/servers/{id}/db/connections/test", s.handleTestDBConnection)
	mux.HandleFunc("PUT /api/servers/{id}/db/connections/{connId}", s.handleUpdateDBConnection)
	mux.HandleFunc("PATCH /api/servers/{id}/db/connections/{connId}/readonly", s.handleSetDBConnectionReadOnly)
	mux.HandleFunc("DELETE /api/servers/{id}/db/connections/{connId}", s.handleDeleteDBConnection)

	mux.HandleFunc("GET /api/servers/{id}/db/discover", s.handleDiscoverDBContainers)
	mux.HandleFunc("POST /api/servers/{id}/db/discover/{cid}/connect", s.handleConnectDiscoveredDBContainer)

	mux.HandleFunc("GET /api/servers/{id}/db/connections/{connId}/databases", s.handleListDatabases)
	mux.HandleFunc("GET /api/servers/{id}/db/connections/{connId}/databases/{db}/tables", s.handleListDBTables)
	mux.HandleFunc("GET /api/servers/{id}/db/connections/{connId}/databases/{db}/tables/{table}/schema", s.handleInspectDBTable)
	mux.HandleFunc("POST /api/servers/{id}/db/connections/{connId}/databases/{db}/tables/{table}/rows", s.handleQueryDBTableRows)
	mux.HandleFunc("POST /api/servers/{id}/db/connections/{connId}/databases/{db}/tables/{table}/mutate", s.handleMutateDBTableRows)

	mux.HandleFunc("POST /api/servers/{id}/db/connections/{connId}/query", s.handleExecuteDBSql)
	mux.HandleFunc("GET /api/servers/{id}/db/connections/{connId}/scripts", s.handleListDBSqlScripts)
	mux.HandleFunc("POST /api/servers/{id}/db/connections/{connId}/scripts", s.handleCreateDBSqlScript)
	mux.HandleFunc("PUT /api/servers/{id}/db/connections/{connId}/scripts/{scriptId}", s.handleUpdateDBSqlScript)
	mux.HandleFunc("DELETE /api/servers/{id}/db/connections/{connId}/scripts/{scriptId}", s.handleDeleteDBSqlScript)
	mux.HandleFunc("GET /api/servers/{id}/db/connections/{connId}/history", s.handleListDBSqlHistory)
	mux.HandleFunc("DELETE /api/servers/{id}/db/connections/{connId}/history", s.handleClearDBSqlHistory)
	mux.HandleFunc("GET /api/servers/{id}/db/connections/{connId}/export", s.handleExportDBData)
	mux.HandleFunc("POST /api/servers/{id}/db/connections/{connId}/ai/stream", s.handleAssistDBSqlStream)

	s.registerRedisRoutes(mux)
}

func (s *Server) requireValidServer(w http.ResponseWriter, r *http.Request) (string, bool) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" || (id != docker.LocalServerID && (s.store == nil || !s.store.Exists(id))) {
		writeError(w, http.StatusNotFound, "主机不存在")
		return "", false
	}
	return id, true
}

func (s *Server) requireMySQLConn(w http.ResponseWriter, r *http.Request) (string, string, store.DBConnView, bool) {
	serverID, ok := s.requireValidServer(w, r)
	if !ok {
		return "", "", store.DBConnView{}, false
	}
	connID := strings.TrimSpace(r.PathValue("connId"))
	if connID == "" {
		writeError(w, http.StatusBadRequest, "数据库连接 ID 不能为空")
		return "", "", store.DBConnView{}, false
	}
	if s.store == nil {
		writeError(w, http.StatusInternalServerError, "配置存储未初始化")
		return "", "", store.DBConnView{}, false
	}
	view, err := s.store.GetDBConnView(serverID, connID)
	if err != nil {
		s.writeDBError(w, serverID, err)
		return "", "", store.DBConnView{}, false
	}
	if store.NormalizeDBType(view.Type) != store.DBTypeMySQL {
		writeErrorCode(w, http.StatusBadRequest, "当前连接不是 MySQL 类型", "engine_mismatch")
		return "", "", store.DBConnView{}, false
	}
	return serverID, connID, view, true
}

func (s *Server) writeDBError(w http.ResponseWriter, serverID string, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		writeError(w, http.StatusNotFound, "主机不存在")
	case errors.Is(err, store.ErrDBConnNotFound):
		writeError(w, http.StatusNotFound, "数据库连接不存在")
	case mysqlclient.IsReadOnly(err) || redisclient.IsReadOnly(err):
		writeErrorCode(w, http.StatusForbidden, err.Error(), "db_readonly")
	case mysqlclient.IsDangerousSQL(err) || redisclient.IsDangerousCommand(err):
		writeErrorCode(w, http.StatusConflict, err.Error(), "dangerous_sql")
	case mysqlclient.IsNotFound(err) || redisclient.IsNotFound(err) || docker.IsNotFound(err):
		writeError(w, http.StatusNotFound, err.Error())
	case mysqlclient.IsBadInput(err):
		writeErrorCode(w, http.StatusBadRequest, err.Error(), mysqlclient.BadInputCode(err))
	case redisclient.IsBadInput(err):
		writeErrorCode(w, http.StatusBadRequest, err.Error(), redisclient.BadInputCode(err))
	case docker.IsBadInput(err):
		writeError(w, http.StatusBadRequest, err.Error())
	default:
		var myErr *mysql.MySQLError
		if errors.As(err, &myErr) {
			writeErrorCode(w, http.StatusBadRequest, myErr.Error(), "mysql_error")
			return
		}
		// SSH 隧道拨号失败已在 mysqlclient/redisclient 精准调用 InvalidateClientIfBroken，
		// 此处不再因远端数据库空闲断开（EOF/reset）误杀整台主机的共享 SSH 连接。
		_ = serverID
		writeError(w, http.StatusBadGateway, err.Error())
	}
}

func (s *Server) handleListDBConnections(w http.ResponseWriter, r *http.Request) {
	serverID, ok := s.requireValidServer(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, s.store.ListDBConns(serverID))
}

func (s *Server) handleCreateDBConnection(w http.ResponseWriter, r *http.Request) {
	serverID, ok := s.requireValidServer(w, r)
	if !ok {
		return
	}
	var in store.DBConnInput
	if !decodeJSON(w, r, 64<<10, &in) {
		return
	}
	created, err := s.store.CreateDBConn(serverID, in)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, created)
}

func (s *Server) handleUpdateDBConnection(w http.ResponseWriter, r *http.Request) {
	serverID, ok := s.requireValidServer(w, r)
	if !ok {
		return
	}
	connID := strings.TrimSpace(r.PathValue("connId"))
	var in store.DBConnInput
	if !decodeJSON(w, r, 64<<10, &in) {
		return
	}
	updated, err := s.store.UpdateDBConn(serverID, connID, in)
	if err != nil {
		if errors.Is(err, store.ErrDBConnNotFound) {
			writeError(w, http.StatusNotFound, "数据库连接不存在")
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if s.dbPool != nil {
		s.dbPool.InvalidateConn(serverID, connID)
	}
	if s.redisPool != nil {
		s.redisPool.InvalidateConn(serverID, connID)
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleSetDBConnectionReadOnly(w http.ResponseWriter, r *http.Request) {
	serverID, ok := s.requireValidServer(w, r)
	if !ok {
		return
	}
	connID := strings.TrimSpace(r.PathValue("connId"))
	var body struct {
		ReadOnly *bool `json:"readOnly"`
	}
	if !decodeJSON(w, r, 8<<10, &body) {
		return
	}
	if body.ReadOnly == nil {
		writeError(w, http.StatusBadRequest, "缺少 readOnly 参数")
		return
	}
	updated, err := s.store.SetDBConnReadOnly(serverID, connID, *body.ReadOnly)
	if err != nil {
		if errors.Is(err, store.ErrDBConnNotFound) {
			writeError(w, http.StatusNotFound, "数据库连接不存在")
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDeleteDBConnection(w http.ResponseWriter, r *http.Request) {
	serverID, ok := s.requireValidServer(w, r)
	if !ok {
		return
	}
	connID := strings.TrimSpace(r.PathValue("connId"))
	if err := s.store.DeleteDBConn(serverID, connID); err != nil {
		if errors.Is(err, store.ErrDBConnNotFound) {
			writeError(w, http.StatusNotFound, "数据库连接不存在")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if s.dbPool != nil {
		s.dbPool.InvalidateConn(serverID, connID)
	}
	if s.redisPool != nil {
		s.redisPool.InvalidateConn(serverID, connID)
	}
	if s.sqlScripts != nil {
		cleanCtx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
		_ = s.sqlScripts.ClearConn(cleanCtx, serverID, connID)
		cancel()
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleTestDBConnection(w http.ResponseWriter, r *http.Request) {
	serverID, ok := s.requireValidServer(w, r)
	if !ok {
		return
	}
	var in store.DBConnInput
	if !decodeJSON(w, r, 64<<10, &in) {
		return
	}
	cfg, err := s.store.MergeDBConnForTest(serverID, in)
	if err != nil {
		if errors.Is(err, store.ErrDBConnNotFound) {
			writeError(w, http.StatusNotFound, "数据库连接不存在")
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	if store.NormalizeDBType(cfg.Type) == store.DBTypeRedis {
		res, err := s.redisPool.TestConnection(ctx, serverID, cfg)
		if err != nil {
			if redisclient.IsBadInput(err) {
				writeErrorCode(w, http.StatusBadRequest, err.Error(), redisclient.BadInputCode(err))
				return
			}
			s.maybeInvalidate(serverID, err)
			writeError(w, http.StatusBadGateway, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, res)
		return
	}
	res, err := s.dbPool.TestConnection(ctx, serverID, cfg)
	if err != nil {
		if mysqlclient.IsBadInput(err) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		s.maybeInvalidate(serverID, err)
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, struct {
		mysqlclient.DBTestResult
		DBType string `json:"dbType"`
	}{
		DBTestResult: res,
		DBType:       store.DBTypeMySQL,
	})
}

func (s *Server) handleDiscoverDBContainers(w http.ResponseWriter, r *http.Request) {
	serverID, ok := s.requireValidServer(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()

	var (
		mysqlList []mysqlclient.DiscoveredDBContainer
		redisList []redisclient.DiscoveredContainer
		mysqlErr  error
		redisErr  error
	)
	if s.dbPool != nil {
		mysqlList, mysqlErr = s.dbPool.DiscoverContainers(ctx, serverID)
	}
	if s.redisPool != nil {
		redisList, redisErr = s.redisPool.DiscoverContainers(ctx, serverID)
	}
	if mysqlErr != nil && (redisErr != nil || s.redisPool == nil) {
		s.writeDBError(w, serverID, mysqlErr)
		return
	}
	if redisErr != nil && s.dbPool == nil {
		s.writeDBError(w, serverID, redisErr)
		return
	}

	merged := make([]mysqlclient.DiscoveredDBContainer, 0, len(mysqlList)+len(redisList))
	for _, item := range mysqlList {
		if item.DBType == "" {
			item.DBType = store.DBTypeMySQL
		}
		merged = append(merged, item)
	}
	for _, item := range redisList {
		dbType := item.DBType
		if dbType == "" {
			dbType = store.DBTypeRedis
		}
		merged = append(merged, mysqlclient.DiscoveredDBContainer{
			DBType:              dbType,
			ContainerID:         item.ContainerID,
			ContainerName:       item.ContainerName,
			Image:               item.Image,
			State:               item.State,
			SuggestedHost:       item.SuggestedHost,
			SuggestedPort:       item.SuggestedPort,
			DetectedUser:        item.DetectedUser,
			HasDetectedPassword: item.HasDetectedPassword,
			DetectedDatabase:    item.DetectedDatabase,
			AlreadySavedConnID:  item.AlreadySavedConnID,
		})
	}
	slices.SortStableFunc(merged, func(a, b mysqlclient.DiscoveredDBContainer) int {
		aRun := strings.EqualFold(a.State, "running")
		bRun := strings.EqualFold(b.State, "running")
		if aRun != bRun {
			if aRun {
				return -1
			}
			return 1
		}
		if c := cmp.Compare(strings.ToLower(a.ContainerName), strings.ToLower(b.ContainerName)); c != 0 {
			return c
		}
		return cmp.Compare(a.DBType, b.DBType)
	})
	writeJSON(w, http.StatusOK, merged)
}

func (s *Server) handleConnectDiscoveredDBContainer(w http.ResponseWriter, r *http.Request) {
	serverID, ok := s.requireValidServer(w, r)
	if !ok {
		return
	}
	cid := strings.TrimSpace(r.PathValue("cid"))
	if cid == "" {
		writeError(w, http.StatusBadRequest, "容器 ID 不能为空")
		return
	}
	var body struct {
		DBType   string `json:"dbType,omitempty"`
		Name     string `json:"name,omitempty"`
		ReadOnly *bool  `json:"readOnly,omitempty"`
	}
	if !decodeJSONOptional(w, r, 16<<10, &body) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()

	targetType := strings.ToLower(strings.TrimSpace(body.DBType))
	switch targetType {
	case store.DBTypeRedis, store.DBTypeMySQL:
	case "":
		if s.mgr == nil {
			writeError(w, http.StatusInternalServerError, "Docker 连接管理器未初始化")
			return
		}
		client, err := s.mgr.GetClient(ctx, serverID)
		if err != nil {
			s.writeDBError(w, serverID, err)
			return
		}
		detail, err := client.InspectContainer(ctx, cid)
		if err != nil {
			if docker.IsNotFound(err) {
				writeError(w, http.StatusNotFound, "目标容器不存在")
				return
			}
			s.mgr.InvalidateClientIfBroken(serverID, client, err)
			s.writeDBError(w, serverID, err)
			return
		}
		if redisclient.IsRedisContainer(detail.Image, detail.Ports) {
			targetType = store.DBTypeRedis
		} else {
			targetType = store.DBTypeMySQL
		}
	default:
		writeError(w, http.StatusBadRequest, "不支持的数据库类型（仅支持 mysql / redis）")
		return
	}

	var (
		view store.DBConnView
		err  error
	)
	if targetType == store.DBTypeRedis {
		view, err = s.redisPool.ConnectDiscoveredContainer(ctx, serverID, cid, redisclient.ConnectDiscoveredOptions{
			Name:     body.Name,
			ReadOnly: body.ReadOnly,
		})
	} else {
		view, err = s.dbPool.ConnectDiscoveredContainer(ctx, serverID, cid, mysqlclient.ConnectDiscoveredOptions{
			Name:     body.Name,
			ReadOnly: body.ReadOnly,
		})
	}
	if err != nil {
		s.writeDBError(w, serverID, err)
		return
	}
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleListDatabases(w http.ResponseWriter, r *http.Request) {
	serverID, connID, _, ok := s.requireMySQLConn(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	list, err := s.dbPool.ListDatabases(ctx, serverID, connID)
	if err != nil {
		s.writeDBError(w, serverID, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleListDBTables(w http.ResponseWriter, r *http.Request) {
	serverID, connID, _, ok := s.requireMySQLConn(w, r)
	if !ok {
		return
	}
	dbName := r.PathValue("db")
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	list, err := s.dbPool.ListTables(ctx, serverID, connID, dbName)
	if err != nil {
		s.writeDBError(w, serverID, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleInspectDBTable(w http.ResponseWriter, r *http.Request) {
	serverID, connID, _, ok := s.requireMySQLConn(w, r)
	if !ok {
		return
	}
	dbName := r.PathValue("db")
	tableName := r.PathValue("table")
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	detail, err := s.dbPool.InspectTable(ctx, serverID, connID, dbName, tableName)
	if err != nil {
		s.writeDBError(w, serverID, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleQueryDBTableRows(w http.ResponseWriter, r *http.Request) {
	serverID, connID, _, ok := s.requireMySQLConn(w, r)
	if !ok {
		return
	}
	dbName := r.PathValue("db")
	tableName := r.PathValue("table")
	var query mysqlclient.DBTableRowsQuery
	if !decodeJSONOptional(w, r, 64<<10, &query) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 35*time.Second)
	defer cancel()
	res, err := s.dbPool.QueryTableRows(ctx, serverID, connID, dbName, tableName, query)
	if err != nil {
		s.writeDBError(w, serverID, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleMutateDBTableRows(w http.ResponseWriter, r *http.Request) {
	serverID, connID, _, ok := s.requireMySQLConn(w, r)
	if !ok {
		return
	}
	dbName := r.PathValue("db")
	tableName := r.PathValue("table")
	var in mysqlclient.DBMutateRowsInput
	if !decodeJSON(w, r, 4<<20, &in) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	res, err := s.dbPool.MutateTableRows(ctx, serverID, connID, dbName, tableName, in)
	if err != nil {
		s.writeDBError(w, serverID, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleExecuteDBSql(w http.ResponseWriter, r *http.Request) {
	serverID, connID, connView, ok := s.requireMySQLConn(w, r)
	if !ok {
		return
	}
	var in mysqlclient.DBSqlExecuteInput
	if !decodeJSON(w, r, 2<<20, &in) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()
	res, err := s.dbPool.ExecuteSQL(ctx, serverID, connID, in)
	if err != nil {
		s.writeDBError(w, serverID, err)
		return
	}
	if s.sqlScripts != nil {
		histDB := resolveSQLHistoryDatabase(in.Database, connView.DefaultDatabase)
		histCtx, histCancel := context.WithTimeout(context.WithoutCancel(r.Context()), 3*time.Second)
		_ = s.sqlScripts.RecordHistory(histCtx, serverID, connID, histDB, in.SQL, res.TotalDurationMs, len(res.Results))
		histCancel()
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleExportDBData(w http.ResponseWriter, r *http.Request) {
	serverID, connID, _, ok := s.requireMySQLConn(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	params := mysqlclient.ExportParams{
		Database: q.Get("database"),
		Table:    q.Get("table"),
		Format:   q.Get("format"),
		Where:    q.Get("where"),
		SQL:      q.Get("sql"),
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()

	tw := &trackingResponseWriter{ResponseWriter: w}
	err := s.dbPool.StreamExport(
		ctx,
		serverID,
		connID,
		params,
		func(contentType, filename string) io.Writer {
			cd := mime.FormatMediaType("attachment", map[string]string{"filename": filename})
			if cd == "" {
				cd = `attachment; filename="export.dat"`
			}
			tw.Header().Set("Content-Type", contentType)
			tw.Header().Set("Content-Disposition", cd)
			tw.Header().Set("Cache-Control", "no-store")
			tw.WriteHeader(http.StatusOK)
			return tw
		},
		tw.Flush,
	)
	if err != nil {
		if !tw.wrote {
			s.writeDBError(w, serverID, err)
			return
		}
		s.abortStreamedDownload(r, tw, serverID, nil, fmt.Sprintf("数据库流式导出中断 (server=%s conn=%s)", serverID, connID), err)
	}
}

func (s *Server) handleAssistDBSqlStream(w http.ResponseWriter, r *http.Request) {
	serverID, connID, connView, ok := s.requireMySQLConn(w, r)
	if !ok {
		return
	}

	cfg := s.store.GetAIConfig()
	if !cfg.Enabled || strings.TrimSpace(cfg.BaseURL) == "" || strings.TrimSpace(cfg.Model) == "" {
		writeError(w, http.StatusPreconditionRequired, "请先在「设置 → AI 接口」中填入 API Key 与模型")
		return
	}

	var body struct {
		Database  string `json:"database"`
		SQL       string `json:"sql"`
		ErrorText string `json:"errorText"`
		Question  string `json:"question"`
	}
	if !decodeJSON(w, r, 128<<10, &body) {
		return
	}

	rawSQL := strings.TrimSpace(body.SQL)
	rawErr := strings.TrimSpace(body.ErrorText)
	question := strings.TrimSpace(body.Question)
	if rawSQL == "" && rawErr == "" && question == "" {
		writeError(w, http.StatusBadRequest, "请提供 SQL 语句、报错信息或自然语言提问")
		return
	}
	if len([]rune(question)) > 6000 {
		writeError(w, http.StatusBadRequest, "提问内容过长（上限 6000 字）")
		return
	}

	dbName := strings.TrimSpace(body.Database)
	if dbName == "" {
		dbName = strings.TrimSpace(connView.DefaultDatabase)
	}

	var schemaSummary string
	if dbName != "" && s.dbPool != nil {
		schemaCtx, schemaCancel := context.WithTimeout(r.Context(), 4*time.Second)
		schemaSummary = logclean.Redact(s.dbPool.BuildCompactSchemaSummary(schemaCtx, serverID, connID, dbName))
		schemaCancel()
	}

	sysPrompt := strings.Join([]string{
		"你是资深的 MySQL 数据库架构与 SQL 优化专家。",
		"请严格基于下方提供的当前数据库真实表名与字段类型生成、修正或优化 SQL，禁止臆造不存在的表或列名。",
		"规范要求：",
		"1. 所有可直接运行的 SQL 必须放入 ```sql 代码块中，标识符按需使用反引号转义，查询语句优先补充合理的 WHERE / LIMIT 边界；",
		"2. 若建议的语句涉及 UPDATE / DELETE / ALTER / DROP / TRUNCATE 等变更操作，必须明确标注风险并确保带有精确的 WHERE 条件；",
		"3. 回答保持精炼、工程化，使用清晰的中文 Markdown。",
	}, "\n")

	var userBuf strings.Builder
	modeLabel := "只读保护模式（仅允许 SELECT / SHOW / EXPLAIN 等只读语句）"
	if !connView.ReadOnly {
		modeLabel = "读写模式"
	}
	fmt.Fprintf(&userBuf, "## 当前连接上下文\n- 连接模式：%s\n", modeLabel)
	if dbName != "" {
		fmt.Fprintf(&userBuf, "- 当前数据库：`%s`\n", logclean.Redact(dbName))
	}
	if schemaSummary != "" {
		userBuf.WriteString("\n## 当前数据库表与字段结构摘要\n")
		userBuf.WriteString(schemaSummary)
		userBuf.WriteByte('\n')
	}
	if rawSQL != "" {
		userBuf.WriteString("\n## 编辑器当前 SQL\n```sql\n")
		userBuf.WriteString(logclean.TruncateRunes(logclean.Redact(rawSQL), 8000))
		userBuf.WriteString("\n```\n")
	}
	if rawErr != "" {
		userBuf.WriteString("\n## 执行报错信息\n```\n")
		userBuf.WriteString(logclean.TruncateRunes(logclean.Redact(rawErr), 2000))
		userBuf.WriteString("\n```\n")
	}
	userBuf.WriteString("\n## 用户需求\n")
	switch {
	case question != "":
		userBuf.WriteString(logclean.Redact(question))
	case rawErr != "":
		userBuf.WriteString("请诊断上述 SQL 报错原因，并给出修正后可直接执行的 SQL。")
	default:
		userBuf.WriteString("请审阅并解释上述 SQL，如有索引利用或性能隐患请给出优化建议。")
	}

	fl, ok := initSSE(w)
	if !ok {
		return
	}
	if err := writeSSEEvent(w, fl, map[string]any{
		"type":  "meta",
		"model": cfg.Model,
	}); err != nil {
		return
	}

	sse, streamCtx := newSSEStreamWriter(r.Context(), w, fl)
	defer sse.close()

	resp, streamErr := ai.CompleteStream(streamCtx, cfg, ai.CompletionRequest{
		System: sysPrompt,
		User:   userBuf.String(),
	}, func(delta string) error {
		return sse.send(map[string]any{"type": "delta", "text": delta})
	})
	if sse.writeFailed() || r.Context().Err() != nil || errors.Is(streamErr, context.Canceled) {
		return
	}
	if streamErr != nil {
		_ = sse.send(map[string]any{"type": "error", "error": friendlyError(streamErr)})
		return
	}
	model := resp.Model
	if model == "" {
		model = cfg.Model
	}
	_ = sse.send(map[string]any{
		"type":  "done",
		"reply": resp.Text,
		"model": model,
	})
}
