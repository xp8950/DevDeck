// Package mysqlclient 提供基于 SSH 隧道（含 ProxyJump 跳板机）的纯 Go MySQL / MariaDB 客户端连接池与工作台操作。
package mysqlclient

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	"devdeck/internal/docker"
	"devdeck/internal/store"

	"github.com/go-sql-driver/mysql"
)

const (
	poolMaxOpenConns    = 4
	poolMaxIdleConns    = 2
	poolConnMaxIdleTime = 2 * time.Minute
	poolConnMaxLifetime = 15 * time.Minute

	defaultDialTimeout = 15 * time.Second
)

// BadInputError 表示客户端请求参数校验失败（映射为 HTTP 400）。
type BadInputError struct {
	Code    string
	Message string
}

func (e *BadInputError) Error() string { return e.Message }

// IsBadInput 判断 err 是否为参数校验错误。
func IsBadInput(err error) bool {
	var target *BadInputError
	return errors.As(err, &target)
}

// BadInputCode 提取 BadInputError 的可选错误码。
func BadInputCode(err error) string {
	var target *BadInputError
	if errors.As(err, &target) {
		return target.Code
	}
	return ""
}

// ReadOnlyError 表示连接处于只读保护锁状态，拒绝写入操作（映射为 HTTP 403 db_readonly）。
type ReadOnlyError struct {
	Message string
}

func (e *ReadOnlyError) Error() string { return e.Message }

// IsReadOnly 判断 err 是否为只读保护拦截错误。
func IsReadOnly(err error) bool {
	var target *ReadOnlyError
	return errors.As(err, &target)
}

// DangerousSQLError 表示高危 SQL 需二次确认（映射为 HTTP 409 dangerous_sql）。
type DangerousSQLError struct {
	Message   string
	Statement string
}

func (e *DangerousSQLError) Error() string { return e.Message }

// IsDangerousSQL 判断 err 是否为高危 SQL 拦截错误。
func IsDangerousSQL(err error) bool {
	var target *DangerousSQLError
	return errors.As(err, &target)
}

// NotFoundError 表示数据库或数据表不存在（映射为 HTTP 404）。
type NotFoundError struct {
	Message string
}

func (e *NotFoundError) Error() string { return e.Message }

// IsNotFound 判断 err 是否为目标资源不存在错误。
func IsNotFound(err error) bool {
	var target *NotFoundError
	return errors.As(err, &target) || errors.Is(err, store.ErrDBConnNotFound)
}

// DBTestResult 描述数据库连接测试结果。
type DBTestResult struct {
	ServerVersion   string `json:"serverVersion"`
	CurrentDatabase string `json:"currentDatabase"`
	LatencyMs       int64  `json:"latencyMs"`
}

// CustomDialFunc 允许单元测试注入自定义传输拨号器（替代本机或 SSH 远程拨号）。
type CustomDialFunc func(ctx context.Context, serverID, addr string) (net.Conn, error)

type poolKey struct {
	serverID string
	connID   string
}

type poolEntry struct {
	db          *sql.DB
	fingerprint string
}

type poolGenSnapshot struct {
	globalGen uint64
	serverGen uint64
	connGen   uint64
}

// PoolManager 按 (serverID, connID) 缓存有界 *sql.DB 连接池，并通过 SSH 隧道透明转发远端数据库流量。
type PoolManager struct {
	mgr                  *docker.Manager
	store                *store.Store
	customDial           CustomDialFunc
	afterOpenHookForTest func()

	mu         sync.Mutex
	closed     bool
	globalGen  uint64
	serverGens map[string]uint64
	connGens   map[poolKey]uint64
	pools      map[poolKey]*poolEntry
}

// NewPoolManager 创建由 mgr 与 st 驱动的 MySQL 连接池管理器。
func NewPoolManager(mgr *docker.Manager, st *store.Store) *PoolManager {
	return &PoolManager{
		mgr:        mgr,
		store:      st,
		serverGens: make(map[string]uint64),
		connGens:   make(map[poolKey]uint64),
		pools:      make(map[poolKey]*poolEntry),
	}
}

func (pm *PoolManager) snapshotGenLocked(key poolKey) poolGenSnapshot {
	return poolGenSnapshot{
		globalGen: pm.globalGen,
		serverGen: pm.serverGens[key.serverID],
		connGen:   pm.connGens[key],
	}
}

// SetCustomDialForTest 在单元测试中覆盖底层 TCP/SSH 拨号逻辑。
func (pm *PoolManager) SetCustomDialForTest(fn CustomDialFunc) {
	pm.mu.Lock()
	pm.customDial = fn
	pm.mu.Unlock()
}

func connFingerprint(cfg store.DBConnConfig) string {
	return fmt.Sprintf("%s|%d|%s|%s|%s|%s",
		strings.ToLower(strings.TrimSpace(cfg.Host)),
		cfg.Port,
		cfg.User,
		cfg.Password,
		cfg.Charset,
		cfg.TLSMode,
	)
}

func (pm *PoolManager) dialEndpoint(ctx context.Context, serverID, addr string) (net.Conn, error) {
	pm.mu.Lock()
	custom := pm.customDial
	pm.mu.Unlock()
	if custom != nil {
		return custom(ctx, serverID, addr)
	}
	if serverID == "" || serverID == docker.LocalServerID {
		var d net.Dialer
		return d.DialContext(ctx, "tcp", addr)
	}
	if pm.mgr == nil {
		return nil, errors.New("SSH 连接管理器未初始化")
	}
	client, err := pm.mgr.GetClient(ctx, serverID)
	if err != nil {
		return nil, err
	}
	conn, err := client.DialRemoteTCP(ctx, addr)
	if err != nil {
		pm.mgr.InvalidateClientIfBroken(serverID, client, err)
		return nil, err
	}
	return conn, nil
}

func (pm *PoolManager) buildMySQLConfig(serverID string, cfg store.DBConnConfig, dbName string) (*mysql.Config, error) {
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		return nil, &BadInputError{Message: "数据库地址不能为空"}
	}
	port := cfg.Port
	if port <= 0 {
		port = 3306
	}
	mcfg := mysql.NewConfig()
	mcfg.User = cfg.User
	mcfg.Passwd = cfg.Password
	mcfg.Net = "tcp"
	mcfg.Addr = net.JoinHostPort(host, strconv.Itoa(port))
	mcfg.DBName = strings.TrimSpace(dbName)
	mcfg.Timeout = defaultDialTimeout
	mcfg.ReadTimeout = 0
	mcfg.WriteTimeout = 0
	mcfg.ParseTime = false
	mcfg.MultiStatements = false
	mcfg.InterpolateParams = false
	mcfg.AllowNativePasswords = true

	charset := strings.TrimSpace(cfg.Charset)
	if charset == "" {
		charset = "utf8mb4"
	}
	if err := mcfg.Apply(mysql.Charset(charset, "")); err != nil {
		return nil, &BadInputError{Message: "无效的字符集配置: " + err.Error()}
	}

	switch strings.ToLower(strings.TrimSpace(cfg.TLSMode)) {
	case "", store.DBTLSDisabled:
		mcfg.TLSConfig = "false"
	case store.DBTLSPreferred:
		mcfg.TLSConfig = "preferred"
	case store.DBTLSSkipVerify:
		mcfg.TLSConfig = "skip-verify"
	default:
		return nil, &BadInputError{Message: fmt.Sprintf("不支持的 TLS 模式: %s", cfg.TLSMode)}
	}

	mcfg.DialFunc = func(dCtx context.Context, _, addr string) (net.Conn, error) {
		return pm.dialEndpoint(dCtx, serverID, addr)
	}
	return mcfg, nil
}

func (pm *PoolManager) openSQLDB(serverID string, cfg store.DBConnConfig, dbName string) (*sql.DB, error) {
	mcfg, err := pm.buildMySQLConfig(serverID, cfg, dbName)
	if err != nil {
		return nil, err
	}
	connector, err := mysql.NewConnector(mcfg)
	if err != nil {
		return nil, &BadInputError{Message: "构建数据库连接器失败: " + err.Error()}
	}
	db := sql.OpenDB(connector)
	db.SetMaxOpenConns(poolMaxOpenConns)
	db.SetMaxIdleConns(poolMaxIdleConns)
	db.SetConnMaxIdleTime(poolConnMaxIdleTime)
	db.SetConnMaxLifetime(poolConnMaxLifetime)
	return db, nil
}

func (pm *PoolManager) getConnAndPool(ctx context.Context, serverID, connID string) (store.DBConnConfig, *sql.DB, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return store.DBConnConfig{}, nil, err
		}
	}
	if pm.store == nil {
		return store.DBConnConfig{}, nil, errors.New("配置存储未初始化")
	}
	key := poolKey{serverID: serverID, connID: connID}

	for attempt := 0; attempt < 3; attempt++ {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return store.DBConnConfig{}, nil, err
			}
		}

		pm.mu.Lock()
		if pm.closed {
			pm.mu.Unlock()
			return store.DBConnConfig{}, nil, errors.New("数据库连接池管理器已关闭")
		}
		snap := pm.snapshotGenLocked(key)
		pm.mu.Unlock()

		cfg, err := pm.store.GetDBConn(serverID, connID)
		if err != nil {
			return store.DBConnConfig{}, nil, err
		}
		if store.NormalizeDBType(cfg.Type) != store.DBTypeMySQL {
			return store.DBConnConfig{}, nil, &BadInputError{
				Code:    "engine_mismatch",
				Message: "当前连接不是 MySQL 类型",
			}
		}
		fp := connFingerprint(cfg)

		var stale *sql.DB
		pm.mu.Lock()
		if pm.closed {
			pm.mu.Unlock()
			return store.DBConnConfig{}, nil, errors.New("数据库连接池管理器已关闭")
		}
		if pm.snapshotGenLocked(key) != snap {
			pm.mu.Unlock()
			continue
		}
		if entry, ok := pm.pools[key]; ok {
			if entry.fingerprint == fp {
				db := entry.db
				pm.mu.Unlock()
				return cfg, db, nil
			}
			stale = entry.db
			delete(pm.pools, key)
			pm.connGens[key]++
			snap = pm.snapshotGenLocked(key)
		}
		hook := pm.afterOpenHookForTest
		pm.mu.Unlock()
		if stale != nil {
			_ = stale.Close()
		}

		db, err := pm.openSQLDB(serverID, cfg, "")
		if err != nil {
			return store.DBConnConfig{}, nil, err
		}
		if hook != nil {
			hook()
		}

		pm.mu.Lock()
		if pm.closed {
			pm.mu.Unlock()
			_ = db.Close()
			return store.DBConnConfig{}, nil, errors.New("数据库连接池管理器已关闭")
		}
		if pm.snapshotGenLocked(key) != snap {
			pm.mu.Unlock()
			_ = db.Close()
			continue
		}
		if existing, ok := pm.pools[key]; ok && existing.fingerprint == fp {
			keep := existing.db
			pm.mu.Unlock()
			_ = db.Close()
			return cfg, keep, nil
		}
		if prev, ok := pm.pools[key]; ok {
			stale = prev.db
		} else {
			stale = nil
		}
		pm.pools[key] = &poolEntry{db: db, fingerprint: fp}
		pm.mu.Unlock()
		if stale != nil {
			_ = stale.Close()
		}
		return cfg, db, nil
	}
	return store.DBConnConfig{}, nil, errors.New("数据库连接配置已变更，请重试")
}

// GetPool 返回 (serverID, connID) 对应的缓存 *sql.DB 连接池。
func (pm *PoolManager) GetPool(ctx context.Context, serverID, connID string) (*sql.DB, error) {
	_, db, err := pm.getConnAndPool(ctx, serverID, connID)
	return db, err
}

// TestConnection 建立短生命周期连接，验证认证与默认库可用性并返回版本与往返耗时。
func (pm *PoolManager) TestConnection(ctx context.Context, serverID string, cfg store.DBConnConfig) (DBTestResult, error) {
	if strings.TrimSpace(cfg.DefaultDatabase) != "" {
		if err := ValidateIdent(cfg.DefaultDatabase); err != nil {
			return DBTestResult{}, err
		}
	}
	db, err := pm.openSQLDB(serverID, cfg, cfg.DefaultDatabase)
	if err != nil {
		return DBTestResult{}, err
	}
	defer db.Close()

	start := time.Now()
	var version string
	var currentDB sql.NullString
	if err := db.QueryRowContext(ctx, "SELECT VERSION(), DATABASE()").Scan(&version, &currentDB); err != nil {
		return DBTestResult{}, err
	}
	latency := time.Since(start).Milliseconds()
	if latency < 0 {
		latency = 0
	}
	return DBTestResult{
		ServerVersion:   version,
		CurrentDatabase: currentDB.String,
		LatencyMs:       latency,
	}, nil
}

// InvalidateConn 关闭并移除单个数据库连接的缓存池（更新或删除连接时调用）。
func (pm *PoolManager) InvalidateConn(serverID, connID string) {
	if pm == nil {
		return
	}
	key := poolKey{serverID: serverID, connID: connID}
	pm.mu.Lock()
	pm.connGens[key]++
	entry, ok := pm.pools[key]
	if ok {
		delete(pm.pools, key)
	}
	pm.mu.Unlock()
	if ok && entry != nil && entry.db != nil {
		_ = entry.db.Close()
	}
}

// InvalidateServer 关闭并移除指定主机（及其跳板下游主机）下所有缓存的数据库连接池。
func (pm *PoolManager) InvalidateServer(serverID string) {
	if pm == nil || serverID == "" {
		return
	}
	targets := map[string]bool{serverID: true}
	if pm.store != nil && serverID != docker.LocalServerID {
		for _, dep := range pm.store.DependentServerIDs(serverID) {
			targets[dep] = true
		}
	}

	var toClose []*sql.DB
	pm.mu.Lock()
	for targetID := range targets {
		pm.serverGens[targetID]++
	}
	for k, entry := range pm.pools {
		if targets[k.serverID] {
			pm.connGens[k]++
			delete(pm.pools, k)
			if entry != nil && entry.db != nil {
				toClose = append(toClose, entry.db)
			}
		}
	}
	pm.mu.Unlock()
	for _, db := range toClose {
		_ = db.Close()
	}
}

// CloseAll 关闭所有缓存的数据库连接池。
func (pm *PoolManager) CloseAll() {
	if pm == nil {
		return
	}
	pm.mu.Lock()
	pm.closed = true
	pm.globalGen++
	toClose := make([]*sql.DB, 0, len(pm.pools))
	for k, entry := range pm.pools {
		pm.connGens[k]++
		delete(pm.pools, k)
		if entry != nil && entry.db != nil {
			toClose = append(toClose, entry.db)
		}
	}
	pm.mu.Unlock()
	for _, db := range toClose {
		_ = db.Close()
	}
}
