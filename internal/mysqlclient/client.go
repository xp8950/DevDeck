// Package mysqlclient 提供基于 SSH 隧道（含 ProxyJump 跳板机）的纯 Go MySQL / MariaDB 客户端连接池与工作台操作。
package mysqlclient

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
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

	defaultDialTimeout  = 15 * time.Second
	defaultWriteTimeout = 30 * time.Second
	defaultReadTimeout  = 5 * time.Minute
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
	Message string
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

type poolKey struct {
	serverID string
	connID   string
}

type poolEntry struct {
	db          *sql.DB
	fingerprint string
	lastUsed    atomic.Int64
	refs        atomic.Int32
}

func (e *poolEntry) touch() {
	if e != nil {
		e.lastUsed.Store(time.Now().UnixNano())
	}
}

func (e *poolEntry) acquireLease() func() {
	if e == nil {
		return func() {}
	}
	e.refs.Add(1)
	e.touch()
	var once sync.Once
	return func() {
		once.Do(func() {
			e.touch()
			e.refs.Add(-1)
		})
	}
}

type poolGenSnapshot struct {
	globalGen uint64
	serverGen uint64
	connGen   uint64
}

// abortableMySQLConn 包装底层数据库连接，支持在截断海量查询结果集时直接置超期截止时间并中断套接字，
// 避免 go-sql-driver/mysql 在 rows.Close 中全量排空剩余数百万行阻塞 SSH 通道。
type abortableMySQLConn struct {
	net.Conn
	pm        *PoolManager
	ptr       uintptr
	onTouch   func()
	aborted   atomic.Bool
	closeOnce sync.Once
	closeErr  error
}

func (c *abortableMySQLConn) Read(p []byte) (int, error) {
	if c.aborted.Load() {
		return 0, net.ErrClosed
	}
	n, err := c.Conn.Read(p)
	if c.onTouch != nil {
		c.onTouch()
	}
	return n, err
}

func (c *abortableMySQLConn) Write(p []byte) (int, error) {
	if c.aborted.Load() {
		return 0, net.ErrClosed
	}
	n, err := c.Conn.Write(p)
	if c.onTouch != nil {
		c.onTouch()
	}
	return n, err
}

func (c *abortableMySQLConn) SetDeadline(t time.Time) error {
	if c.aborted.Load() {
		return nil
	}
	return c.Conn.SetDeadline(t)
}

func (c *abortableMySQLConn) SetReadDeadline(t time.Time) error {
	if c.aborted.Load() {
		return nil
	}
	return c.Conn.SetReadDeadline(t)
}

func (c *abortableMySQLConn) SetWriteDeadline(t time.Time) error {
	if c.aborted.Load() {
		return nil
	}
	return c.Conn.SetWriteDeadline(t)
}

func (c *abortableMySQLConn) Close() error {
	c.closeOnce.Do(func() {
		if c.pm != nil && c.ptr != 0 {
			c.pm.unregisterRawConn(c.ptr)
		}
		c.closeErr = c.Conn.Close()
	})
	if c.aborted.Load() {
		return nil
	}
	return c.closeErr
}

func (c *abortableMySQLConn) abort() {
	if c == nil {
		return
	}
	_ = c.Conn.SetDeadline(time.Now().Add(-time.Second))
	c.aborted.Store(true)
	_ = c.Close()
}

// PoolManager 按 (serverID, connID) 缓存有界 *sql.DB 连接池，并通过 SSH 隧道透明转发远端数据库流量。
type PoolManager struct {
	mgr   *docker.Manager
	store *store.Store

	mu         sync.Mutex
	closed     bool
	globalGen  uint64
	serverGens map[string]uint64
	connGens   map[poolKey]uint64
	pools      map[poolKey]*poolEntry

	rawConnMu sync.Mutex
	rawConns  map[uintptr]*abortableMySQLConn
}

// NewPoolManager 创建由 mgr 与 st 驱动的 MySQL 连接池管理器。
func NewPoolManager(mgr *docker.Manager, st *store.Store) *PoolManager {
	return &PoolManager{
		mgr:        mgr,
		store:      st,
		serverGens: make(map[string]uint64),
		connGens:   make(map[poolKey]uint64),
		pools:      make(map[poolKey]*poolEntry),
		rawConns:   make(map[uintptr]*abortableMySQLConn),
	}
}

func (pm *PoolManager) wrapAndRegisterRawConn(conn net.Conn, onTouch func()) net.Conn {
	if conn == nil || pm == nil {
		return conn
	}
	ac := &abortableMySQLConn{
		Conn:    conn,
		pm:      pm,
		onTouch: onTouch,
	}
	ptr := reflect.ValueOf(ac).Pointer()
	ac.ptr = ptr
	pm.rawConnMu.Lock()
	if pm.rawConns == nil {
		pm.rawConns = make(map[uintptr]*abortableMySQLConn)
	}
	pm.rawConns[ptr] = ac
	pm.rawConnMu.Unlock()
	return ac
}

func (pm *PoolManager) unregisterRawConn(ptr uintptr) {
	if pm == nil || ptr == 0 {
		return
	}
	pm.rawConnMu.Lock()
	delete(pm.rawConns, ptr)
	pm.rawConnMu.Unlock()
}

func (pm *PoolManager) findRegisteredRawConn(ptr uintptr) *abortableMySQLConn {
	if pm == nil || ptr == 0 {
		return nil
	}
	pm.rawConnMu.Lock()
	ac := pm.rawConns[ptr]
	pm.rawConnMu.Unlock()
	return ac
}

func (pm *PoolManager) matchAbortableReflectValue(v reflect.Value, depth int) *abortableMySQLConn {
	if !v.IsValid() || depth > 2 {
		return nil
	}
	if v.Kind() == reflect.Interface {
		if v.IsNil() {
			return nil
		}
		v = v.Elem()
	}
	if v.Kind() != reflect.Pointer || v.IsNil() {
		return nil
	}
	if ac := pm.findRegisteredRawConn(v.Pointer()); ac != nil {
		return ac
	}
	if v.CanInterface() {
		if unwrapper, ok := v.Interface().(interface{ NetConn() net.Conn }); ok {
			if inner := unwrapper.NetConn(); inner != nil {
				if ac := pm.matchAbortableReflectValue(reflect.ValueOf(inner), depth+1); ac != nil {
					return ac
				}
			}
		}
	}
	elem := v.Elem()
	if elem.Kind() != reflect.Struct {
		return nil
	}
	for i := 0; i < elem.NumField(); i++ {
		if ac := pm.matchAbortableReflectValue(elem.Field(i), depth+1); ac != nil {
			return ac
		}
	}
	return nil
}

func (pm *PoolManager) lookupAbortableConn(sqlConn *sql.Conn) *abortableMySQLConn {
	if pm == nil || sqlConn == nil {
		return nil
	}
	var found *abortableMySQLConn
	_ = sqlConn.Raw(func(driverConn any) error {
		if driverConn == nil {
			return nil
		}
		found = pm.matchAbortableReflectValue(reflect.ValueOf(driverConn), 0)
		return nil
	})
	return found
}

func (pm *PoolManager) snapshotGenLocked(key poolKey) poolGenSnapshot {
	return poolGenSnapshot{
		globalGen: pm.globalGen,
		serverGen: pm.serverGens[key.serverID],
		connGen:   pm.connGens[key],
	}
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
	return pm.buildMySQLConfigWithTouch(serverID, cfg, dbName, nil)
}

func (pm *PoolManager) buildMySQLConfigWithTouch(serverID string, cfg store.DBConnConfig, dbName string, onTouch func()) (*mysql.Config, error) {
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
	mcfg.ReadTimeout = defaultReadTimeout
	mcfg.WriteTimeout = defaultWriteTimeout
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
		conn, err := pm.dialEndpoint(dCtx, serverID, addr)
		if err != nil {
			return nil, err
		}
		if onTouch != nil {
			onTouch()
		}
		return pm.wrapAndRegisterRawConn(conn, onTouch), nil
	}
	return mcfg, nil
}

func (pm *PoolManager) openSQLDB(serverID string, cfg store.DBConnConfig, dbName string) (*sql.DB, error) {
	return pm.openSQLDBWithTouch(serverID, cfg, dbName, nil)
}

func (pm *PoolManager) openSQLDBWithTouch(serverID string, cfg store.DBConnConfig, dbName string, onTouch func()) (*sql.DB, error) {
	mcfg, err := pm.buildMySQLConfigWithTouch(serverID, cfg, dbName, onTouch)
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

func (pm *PoolManager) acquireConnAndPool(ctx context.Context, serverID, connID string) (store.DBConnConfig, *sql.DB, func(), error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return store.DBConnConfig{}, nil, nil, err
		}
	}
	if pm.store == nil {
		return store.DBConnConfig{}, nil, nil, errors.New("配置存储未初始化")
	}
	key := poolKey{serverID: serverID, connID: connID}

	for attempt := 0; attempt < 3; attempt++ {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return store.DBConnConfig{}, nil, nil, err
			}
		}

		pm.mu.Lock()
		if pm.closed {
			pm.mu.Unlock()
			return store.DBConnConfig{}, nil, nil, errors.New("数据库连接池管理器已关闭")
		}
		snap := pm.snapshotGenLocked(key)
		pm.mu.Unlock()

		cfg, err := pm.store.GetDBConn(serverID, connID)
		if err != nil {
			return store.DBConnConfig{}, nil, nil, err
		}
		if store.NormalizeDBType(cfg.Type) != store.DBTypeMySQL {
			return store.DBConnConfig{}, nil, nil, &BadInputError{
				Code:    "engine_mismatch",
				Message: "当前连接不是 MySQL 类型",
			}
		}
		fp := connFingerprint(cfg)

		var stale *sql.DB
		pm.mu.Lock()
		if pm.closed {
			pm.mu.Unlock()
			return store.DBConnConfig{}, nil, nil, errors.New("数据库连接池管理器已关闭")
		}
		if pm.snapshotGenLocked(key) != snap {
			pm.mu.Unlock()
			continue
		}
		if entry, ok := pm.pools[key]; ok {
			if entry.fingerprint == fp {
				rel := entry.acquireLease()
				db := entry.db
				pm.mu.Unlock()
				return cfg, db, rel, nil
			}
			stale = entry.db
			delete(pm.pools, key)
			pm.connGens[key]++
			snap = pm.snapshotGenLocked(key)
		}
		pm.mu.Unlock()
		if stale != nil {
			_ = stale.Close()
		}

		newEntry := &poolEntry{fingerprint: fp}
		newEntry.touch()
		db, err := pm.openSQLDBWithTouch(serverID, cfg, "", newEntry.touch)
		if err != nil {
			return store.DBConnConfig{}, nil, nil, err
		}
		newEntry.db = db

		pm.mu.Lock()
		if pm.closed {
			pm.mu.Unlock()
			_ = db.Close()
			return store.DBConnConfig{}, nil, nil, errors.New("数据库连接池管理器已关闭")
		}
		if pm.snapshotGenLocked(key) != snap {
			pm.mu.Unlock()
			_ = db.Close()
			continue
		}
		if existing, ok := pm.pools[key]; ok && existing.fingerprint == fp {
			rel := existing.acquireLease()
			keep := existing.db
			pm.mu.Unlock()
			_ = db.Close()
			return cfg, keep, rel, nil
		}
		if prev, ok := pm.pools[key]; ok {
			stale = prev.db
		} else {
			stale = nil
		}
		rel := newEntry.acquireLease()
		pm.pools[key] = newEntry
		pm.mu.Unlock()
		if stale != nil {
			_ = stale.Close()
		}
		return cfg, db, rel, nil
	}
	return store.DBConnConfig{}, nil, nil, errors.New("数据库连接配置已变更，请重试")
}

func (pm *PoolManager) acquirePool(ctx context.Context, serverID, connID string) (*sql.DB, func(), error) {
	_, db, rel, err := pm.acquireConnAndPool(ctx, serverID, connID)
	return db, rel, err
}

func (pm *PoolManager) getConnAndPool(ctx context.Context, serverID, connID string) (store.DBConnConfig, *sql.DB, error) {
	cfg, db, rel, err := pm.acquireConnAndPool(ctx, serverID, connID)
	if rel != nil {
		rel()
	}
	return cfg, db, err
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

// TrimIdle 淘汰空闲超过 maxIdle 且无任何在途借出连接的 MySQL 连接池。
func (pm *PoolManager) TrimIdle(maxIdle time.Duration) {
	if pm == nil || maxIdle <= 0 {
		return
	}
	var toClose []*sql.DB

	pm.mu.Lock()
	now := time.Now()
	if !pm.closed {
		for k, entry := range pm.pools {
			if entry == nil || entry.db == nil {
				delete(pm.pools, k)
				continue
			}
			if entry.refs.Load() > 0 {
				continue
			}
			last := entry.lastUsed.Load()
			if last > 0 && now.Sub(time.Unix(0, last)) < maxIdle {
				continue
			}
			if entry.db.Stats().InUse != 0 {
				continue
			}
			pm.connGens[k]++
			delete(pm.pools, k)
			toClose = append(toClose, entry.db)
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
