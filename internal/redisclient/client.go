// Package redisclient 提供基于 SSH 隧道（含 ProxyJump 跳板机）与本机直连的纯 Go Redis 客户端连接池与工作台操作。
package redisclient

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"math"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"devdeck/internal/docker"
	"devdeck/internal/store"

	"github.com/redis/go-redis/v9"
)

const (
	defaultRedisPort    = 6379
	defaultDialTimeout  = 15 * time.Second
	defaultReadTimeout  = 15 * time.Second
	defaultWriteTimeout = 15 * time.Second

	poolSize             = 4
	pipelinePoolSize     = 2
	poolConnMaxIdleTime  = 2 * time.Minute
	poolConnMaxLifetime  = 15 * time.Minute
	poolConnReapInterval = 30 * time.Second

	maxRedisDBIndex   = 15
	defaultRedisSlots = 16
	maxSummarySlots   = 16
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

// DangerousCommandError 表示高危 Redis 命令需二次确认（映射为 HTTP 409 dangerous_sql）。
type DangerousCommandError struct {
	Message string
}

func (e *DangerousCommandError) Error() string { return e.Message }

// IsDangerousCommand 判断 err 是否为高危命令拦截错误。
func IsDangerousCommand(err error) bool {
	var target *DangerousCommandError
	return errors.As(err, &target)
}

// NotFoundError 表示目标连接或 Key 不存在（映射为 HTTP 404）。
type NotFoundError struct {
	Message string
}

func (e *NotFoundError) Error() string { return e.Message }

// IsNotFound 判断 err 是否为目标资源不存在错误。
func IsNotFound(err error) bool {
	var target *NotFoundError
	return errors.As(err, &target) || errors.Is(err, store.ErrDBConnNotFound)
}

// RedisTestResult 描述 Redis 连接测试结果。
type RedisTestResult struct {
	ServerVersion   string `json:"serverVersion"`
	CurrentDatabase string `json:"currentDatabase"`
	LatencyMs       int64  `json:"latencyMs"`
	DBType          string `json:"dbType"`
	Mode            string `json:"mode,omitempty"`
	UsedMemoryHuman string `json:"usedMemoryHuman,omitempty"`
	TotalKeys       int64  `json:"totalKeys"`
}

// RedisDBSlot 描述单个 Redis 逻辑库（db0..dbN）的键数量与带过期键数量。
type RedisDBSlot struct {
	DB      int   `json:"db"`
	Keys    int64 `json:"keys"`
	Expires int64 `json:"expires"`
}

// RedisServerSummary 汇总 Redis 实例版本、模式、内存、连接数、命中率（百分比 0-100）及各逻辑库分布。
type RedisServerSummary struct {
	Version          string        `json:"version"`
	Mode             string        `json:"mode"`
	Role             string        `json:"role"`
	UptimeSec        int64         `json:"uptimeSec"`
	UsedMemoryBytes  int64         `json:"usedMemoryBytes"`
	UsedMemoryHuman  string        `json:"usedMemoryHuman"`
	ConnectedClients int64         `json:"connectedClients"`
	KeyspaceHits     int64         `json:"keyspaceHits"`
	KeyspaceMisses   int64         `json:"keyspaceMisses"`
	HitRate          float64       `json:"hitRate"`
	TotalKeys        int64         `json:"totalKeys"`
	Databases        []RedisDBSlot `json:"databases"`
}

type poolKey struct {
	serverID string
	connID   string
}

type dbPoolKey struct {
	serverID string
	connID   string
	db       int
}

type poolEntry struct {
	client      *redis.Client
	fingerprint string
	connFP      string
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

// PoolManager 按 (serverID, connID, db) 缓存有界 *redis.Client 连接池，并通过 SSH 隧道透明转发远端流量。
type PoolManager struct {
	mgr   *docker.Manager
	store *store.Store

	mu         sync.Mutex
	closed     bool
	globalGen  uint64
	serverGens map[string]uint64
	connGens   map[poolKey]uint64
	pools      map[dbPoolKey]*poolEntry
}

// NewPoolManager 创建由 mgr 与 st 驱动的 Redis 连接池管理器。
func NewPoolManager(mgr *docker.Manager, st *store.Store) *PoolManager {
	return &PoolManager{
		mgr:        mgr,
		store:      st,
		serverGens: make(map[string]uint64),
		connGens:   make(map[poolKey]uint64),
		pools:      make(map[dbPoolKey]*poolEntry),
	}
}

func (pm *PoolManager) snapshotGenLocked(key poolKey) poolGenSnapshot {
	return poolGenSnapshot{
		globalGen: pm.globalGen,
		serverGen: pm.serverGens[key.serverID],
		connGen:   pm.connGens[key],
	}
}

func baseConnFingerprint(cfg store.DBConnConfig) string {
	host := strings.ToLower(strings.TrimSpace(cfg.Host))
	tlsMode := strings.ToLower(strings.TrimSpace(cfg.TLSMode))
	return fmt.Sprintf("h=%d:%s;p=%d;u=%d:%s;pw=%d:%s;tls=%d:%s",
		len(host), host,
		cfg.Port,
		len(cfg.User), cfg.User,
		len(cfg.Password), cfg.Password,
		len(tlsMode), tlsMode,
	)
}

func connFingerprint(cfg store.DBConnConfig, db int) string {
	return fmt.Sprintf("%s;db=%d", baseConnFingerprint(cfg), db)
}

func parseRedisDB(raw string) int {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 0 || n > maxRedisDBIndex {
		return 0
	}
	return n
}

func validateRedisDB(db int) error {
	if db < 0 || db > maxRedisDBIndex {
		return &BadInputError{
			Code:    "invalid_db",
			Message: "Redis 逻辑库编号须为 0-15 之间的整数",
		}
	}
	return nil
}

func (pm *PoolManager) dialEndpoint(ctx context.Context, serverID, addr string) (net.Conn, error) {
	if serverID == "" || serverID == docker.LocalServerID {
		d := net.Dialer{Timeout: defaultDialTimeout}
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

func (pm *PoolManager) buildRedisOptions(serverID string, cfg store.DBConnConfig) (*redis.Options, error) {
	db := 0
	if defDB := strings.TrimSpace(cfg.DefaultDatabase); defDB != "" {
		if strings.HasPrefix(defDB, "+") {
			return nil, &BadInputError{Code: "invalid_db", Message: "Redis 默认逻辑库须为 0-15 之间的整数"}
		}
		n, err := strconv.Atoi(defDB)
		if err != nil || n < 0 || n > maxRedisDBIndex {
			return nil, &BadInputError{Code: "invalid_db", Message: "Redis 默认逻辑库须为 0-15 之间的整数"}
		}
		db = n
	}
	return pm.buildRedisOptionsForDB(serverID, cfg, db)
}

func (pm *PoolManager) buildRedisOptionsForDB(serverID string, cfg store.DBConnConfig, db int) (*redis.Options, error) {
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		return nil, &BadInputError{Message: "数据库地址不能为空"}
	}
	port := cfg.Port
	if port <= 0 {
		port = defaultRedisPort
	}
	if err := validateRedisDB(db); err != nil {
		return nil, err
	}

	var tlsCfg *tls.Config
	switch strings.ToLower(strings.TrimSpace(cfg.TLSMode)) {
	case "", store.DBTLSDisabled:
		tlsCfg = nil
	case store.DBTLSPreferred, store.DBTLSSkipVerify:
		tlsCfg = &tls.Config{
			// 用户显式选择 preferred / skip-verify TLS 模式时跳过证书链校验。
			InsecureSkipVerify: true,
			MinVersion:         tls.VersionTLS12,
		}
		if net.ParseIP(host) == nil {
			tlsCfg.ServerName = host
		}
	default:
		return nil, &BadInputError{Message: fmt.Sprintf("不支持的 TLS 模式: %s", cfg.TLSMode)}
	}

	addr := net.JoinHostPort(host, strconv.Itoa(port))
	opts := &redis.Options{
		Network:                     "tcp",
		Addr:                        addr,
		Protocol:                    2,
		DisableIdentity:             true,
		Username:                    cfg.User,
		Password:                    cfg.Password,
		DB:                          db,
		DialTimeout:                 defaultDialTimeout,
		ReadTimeout:                 defaultReadTimeout,
		WriteTimeout:                defaultWriteTimeout,
		DialerRetries:               1,
		MaxRetries:                  -1,
		PoolSize:                    poolSize,
		PipelinePoolSize:            pipelinePoolSize,
		ConnMaxIdleTime:             poolConnMaxIdleTime,
		ConnMaxLifetime:             poolConnMaxLifetime,
		ConnMaxLifetimeReapInterval: poolConnReapInterval,
		TLSConfig:                   tlsCfg,
		Dialer: func(dCtx context.Context, _, targetAddr string) (net.Conn, error) {
			rawConn, err := pm.dialEndpoint(dCtx, serverID, targetAddr)
			if err != nil {
				return nil, err
			}
			if tlsCfg == nil {
				return rawConn, nil
			}
			tlsConn := tls.Client(rawConn, tlsCfg.Clone())
			if err := tlsConn.HandshakeContext(dCtx); err != nil {
				_ = rawConn.Close()
				return nil, err
			}
			return tlsConn, nil
		},
	}
	return opts, nil
}

func (pm *PoolManager) openRedisClientForDB(serverID string, cfg store.DBConnConfig, db int) (*redis.Client, error) {
	opts, err := pm.buildRedisOptionsForDB(serverID, cfg, db)
	if err != nil {
		return nil, err
	}
	return redis.NewClient(opts), nil
}

func (pm *PoolManager) acquireConnAndClient(ctx context.Context, serverID, connID string) (store.DBConnConfig, *redis.Client, func(), error) {
	return pm.acquireConnAndClientInternal(ctx, serverID, connID, false, 0)
}

func (pm *PoolManager) acquireConnAndClientForDB(ctx context.Context, serverID, connID string, db int) (store.DBConnConfig, *redis.Client, func(), error) {
	return pm.acquireConnAndClientInternal(ctx, serverID, connID, true, db)
}

func (pm *PoolManager) getConnAndClient(ctx context.Context, serverID, connID string) (store.DBConnConfig, *redis.Client, error) {
	cfg, cli, rel, err := pm.acquireConnAndClient(ctx, serverID, connID)
	if rel != nil {
		rel()
	}
	return cfg, cli, err
}

func (pm *PoolManager) getConnAndClientForDB(ctx context.Context, serverID, connID string, db int) (store.DBConnConfig, *redis.Client, error) {
	cfg, cli, rel, err := pm.acquireConnAndClientForDB(ctx, serverID, connID, db)
	if rel != nil {
		rel()
	}
	return cfg, cli, err
}

func (pm *PoolManager) acquireConnAndClientInternal(
	ctx context.Context,
	serverID, connID string,
	useOverrideDB bool,
	overrideDB int,
) (store.DBConnConfig, *redis.Client, func(), error) {
	if useOverrideDB {
		if err := validateRedisDB(overrideDB); err != nil {
			return store.DBConnConfig{}, nil, nil, err
		}
	}
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return store.DBConnConfig{}, nil, nil, err
		}
	}
	if pm.store == nil {
		return store.DBConnConfig{}, nil, nil, errors.New("配置存储未初始化")
	}
	connKey := poolKey{serverID: serverID, connID: connID}

	for attempt := 0; attempt < 3; attempt++ {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return store.DBConnConfig{}, nil, nil, err
			}
		}

		pm.mu.Lock()
		if pm.closed {
			pm.mu.Unlock()
			return store.DBConnConfig{}, nil, nil, errors.New("Redis 连接池管理器已关闭")
		}
		snap := pm.snapshotGenLocked(connKey)
		pm.mu.Unlock()

		cfg, err := pm.store.GetDBConn(serverID, connID)
		if err != nil {
			return store.DBConnConfig{}, nil, nil, err
		}
		if store.NormalizeDBType(cfg.Type) != store.DBTypeRedis {
			return store.DBConnConfig{}, nil, nil, &BadInputError{
				Code:    "engine_mismatch",
				Message: "当前连接不是 Redis 类型",
			}
		}

		targetDB := overrideDB
		if !useOverrideDB {
			targetDB = parseRedisDB(cfg.DefaultDatabase)
		}
		entryKey := dbPoolKey{serverID: serverID, connID: connID, db: targetDB}
		baseFP := baseConnFingerprint(cfg)
		fp := connFingerprint(cfg, targetDB)

		var stale []*redis.Client
		pm.mu.Lock()
		if pm.closed {
			pm.mu.Unlock()
			return store.DBConnConfig{}, nil, nil, errors.New("Redis 连接池管理器已关闭")
		}
		if pm.snapshotGenLocked(connKey) != snap {
			pm.mu.Unlock()
			continue
		}
		if entry, ok := pm.pools[entryKey]; ok && entry.fingerprint == fp {
			rel := entry.acquireLease()
			cli := entry.client
			pm.mu.Unlock()
			return cfg, cli, rel, nil
		}
		// 若连接配置（Host/Port/User/Password/TLS）已变化，清理该逻辑连接下全部旧 DB 池。
		configChanged := false
		for k, entry := range pm.pools {
			if k.serverID == serverID && k.connID == connID && entry.connFP != baseFP {
				delete(pm.pools, k)
				if entry.client != nil {
					stale = append(stale, entry.client)
				}
				configChanged = true
			}
		}
		if entry, ok := pm.pools[entryKey]; ok {
			delete(pm.pools, entryKey)
			if entry.client != nil {
				stale = append(stale, entry.client)
			}
			configChanged = true
		}
		if configChanged {
			pm.connGens[connKey]++
			snap = pm.snapshotGenLocked(connKey)
		}
		pm.mu.Unlock()
		for _, oldCli := range stale {
			_ = oldCli.Close()
		}

		cli, err := pm.openRedisClientForDB(serverID, cfg, targetDB)
		if err != nil {
			return store.DBConnConfig{}, nil, nil, err
		}

		var replaced *redis.Client
		pm.mu.Lock()
		if pm.closed {
			pm.mu.Unlock()
			_ = cli.Close()
			return store.DBConnConfig{}, nil, nil, errors.New("Redis 连接池管理器已关闭")
		}
		if pm.snapshotGenLocked(connKey) != snap {
			pm.mu.Unlock()
			_ = cli.Close()
			continue
		}
		if existing, ok := pm.pools[entryKey]; ok && existing.fingerprint == fp {
			rel := existing.acquireLease()
			keep := existing.client
			pm.mu.Unlock()
			_ = cli.Close()
			return cfg, keep, rel, nil
		}
		if prev, ok := pm.pools[entryKey]; ok {
			replaced = prev.client
		}
		newEntry := &poolEntry{client: cli, fingerprint: fp, connFP: baseFP}
		rel := newEntry.acquireLease()
		pm.pools[entryKey] = newEntry
		pm.mu.Unlock()
		if replaced != nil {
			_ = replaced.Close()
		}
		return cfg, cli, rel, nil
	}
	return store.DBConnConfig{}, nil, nil, errors.New("Redis 连接配置已变更，请重试")
}

// GetClient 返回 (serverID, connID) 对应的缓存 *redis.Client 连接池。
func (pm *PoolManager) GetClient(ctx context.Context, serverID, connID string) (*redis.Client, error) {
	_, cli, err := pm.getConnAndClient(ctx, serverID, connID)
	return cli, err
}

// TestConnection 建立短生命周期 Redis 连接，执行 PING 并尽力采集版本/内存/键总数。
func (pm *PoolManager) TestConnection(ctx context.Context, serverID string, cfg store.DBConnConfig) (RedisTestResult, error) {
	opts, err := pm.buildRedisOptions(serverID, cfg)
	if err != nil {
		return RedisTestResult{}, err
	}
	cli := redis.NewClient(opts)
	defer cli.Close()

	start := time.Now()
	if err := cli.Ping(ctx).Err(); err != nil {
		return RedisTestResult{}, err
	}
	latency := time.Since(start).Milliseconds()
	if latency < 0 {
		latency = 0
	}

	res := RedisTestResult{
		CurrentDatabase: fmt.Sprintf("db%d", opts.DB),
		LatencyMs:       latency,
		DBType:          store.DBTypeRedis,
	}

	// 按需尽力采集 INFO 摘要；ACL 限制 INFO 时不影响连通性测试结果。
	infoMap := make(map[string]string)
	for _, section := range []string{"server", "memory", "keyspace"} {
		if raw, iErr := cli.Info(ctx, section).Result(); iErr == nil {
			mergeRedisInfo(infoMap, raw)
		}
	}
	res.ServerVersion = infoMap["redis_version"]
	res.Mode = infoMap["redis_mode"]
	res.UsedMemoryHuman = infoMap["used_memory_human"]
	_, totalKeys, _ := parseKeyspaceInfo(infoMap)
	res.TotalKeys = totalKeys
	return res, nil
}

// GetSummary 获取 Redis 实例运行摘要与逻辑库键分布（INFO / CONFIG GET 受限时自动降级）。
func (pm *PoolManager) GetSummary(ctx context.Context, serverID, connID string) (RedisServerSummary, error) {
	_, cli, releasePool, err := pm.acquireConnAndClient(ctx, serverID, connID)
	if err != nil {
		return RedisServerSummary{}, err
	}
	defer releasePool()

	infoMap := make(map[string]string)
	if raw, iErr := cli.Info(ctx).Result(); iErr == nil {
		mergeRedisInfo(infoMap, raw)
	} else {
		for _, section := range []string{"server", "clients", "memory", "stats", "replication", "keyspace"} {
			if secRaw, sErr := cli.Info(ctx, section).Result(); sErr == nil {
				mergeRedisInfo(infoMap, secRaw)
			}
		}
	}

	dbCount := defaultRedisSlots
	if cfgMap, cErr := cli.ConfigGet(ctx, "databases").Result(); cErr == nil {
		if v, ok := cfgMap["databases"]; ok {
			if n, pErr := strconv.Atoi(strings.TrimSpace(v)); pErr == nil && n > 0 {
				dbCount = n
			}
		}
	}

	ksSlots, totalKeys, maxNonEmptyDB := parseKeyspaceInfo(infoMap)
	slotCount := dbCount
	if slotCount > defaultRedisSlots {
		slotCount = defaultRedisSlots
	}
	if maxNonEmptyDB+1 > slotCount {
		slotCount = maxNonEmptyDB + 1
	}
	if slotCount > maxSummarySlots {
		slotCount = maxSummarySlots
	}
	if slotCount <= 0 {
		slotCount = defaultRedisSlots
	}

	databases := make([]RedisDBSlot, 0, slotCount)
	for i := 0; i < slotCount; i++ {
		if slot, ok := ksSlots[i]; ok {
			databases = append(databases, slot)
		} else {
			databases = append(databases, RedisDBSlot{DB: i})
		}
	}

	hits := parseInt64Default(infoMap["keyspace_hits"])
	misses := parseInt64Default(infoMap["keyspace_misses"])
	var hitRate float64
	if total := hits + misses; total > 0 {
		hitRate = math.Round((float64(hits)/float64(total))*10000) / 100
	}

	mode := infoMap["redis_mode"]
	if mode == "" {
		if infoMap["cluster_enabled"] == "1" {
			mode = "cluster"
		} else {
			mode = "standalone"
		}
	}

	return RedisServerSummary{
		Version:          infoMap["redis_version"],
		Mode:             mode,
		Role:             infoMap["role"],
		UptimeSec:        parseInt64Default(infoMap["uptime_in_seconds"]),
		UsedMemoryBytes:  parseInt64Default(infoMap["used_memory"]),
		UsedMemoryHuman:  infoMap["used_memory_human"],
		ConnectedClients: parseInt64Default(infoMap["connected_clients"]),
		KeyspaceHits:     hits,
		KeyspaceMisses:   misses,
		HitRate:          hitRate,
		TotalKeys:        totalKeys,
		Databases:        databases,
	}, nil
}

// InvalidateConn 关闭并移除单个 Redis 连接（所有逻辑库）的缓存池。
func (pm *PoolManager) InvalidateConn(serverID, connID string) {
	if pm == nil {
		return
	}
	key := poolKey{serverID: serverID, connID: connID}
	var toClose []*redis.Client
	pm.mu.Lock()
	pm.connGens[key]++
	for k, entry := range pm.pools {
		if k.serverID == serverID && k.connID == connID {
			delete(pm.pools, k)
			if entry != nil && entry.client != nil {
				toClose = append(toClose, entry.client)
			}
		}
	}
	pm.mu.Unlock()
	for _, cli := range toClose {
		_ = cli.Close()
	}
}

// InvalidateServer 关闭并移除指定主机（及其跳板下游主机）下所有缓存的 Redis 连接池。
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

	var toClose []*redis.Client
	pm.mu.Lock()
	for targetID := range targets {
		pm.serverGens[targetID]++
	}
	for k, entry := range pm.pools {
		if targets[k.serverID] {
			pm.connGens[poolKey{serverID: k.serverID, connID: k.connID}]++
			delete(pm.pools, k)
			if entry != nil && entry.client != nil {
				toClose = append(toClose, entry.client)
			}
		}
	}
	pm.mu.Unlock()
	for _, cli := range toClose {
		_ = cli.Close()
	}
}

// TrimIdle 淘汰空闲超过 maxIdle 且无任何在途借出连接的 Redis 客户端池。
func (pm *PoolManager) TrimIdle(maxIdle time.Duration) {
	if pm == nil || maxIdle <= 0 {
		return
	}
	var toClose []*redis.Client

	pm.mu.Lock()
	now := time.Now()
	if !pm.closed {
		for k, entry := range pm.pools {
			if entry == nil || entry.client == nil {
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
			st := entry.client.PoolStats()
			if st.TotalConns != st.IdleConns {
				continue
			}
			if st.PipelineStats != nil && st.PipelineStats.TotalConns != st.PipelineStats.IdleConns {
				continue
			}
			delete(pm.pools, k)
			toClose = append(toClose, entry.client)
		}
	}
	pm.mu.Unlock()

	for _, cli := range toClose {
		_ = cli.Close()
	}
}

// CloseAll 关闭所有缓存的 Redis 连接池。
func (pm *PoolManager) CloseAll() {
	if pm == nil {
		return
	}
	pm.mu.Lock()
	pm.closed = true
	pm.globalGen++
	toClose := make([]*redis.Client, 0, len(pm.pools))
	for k, entry := range pm.pools {
		pm.connGens[poolKey{serverID: k.serverID, connID: k.connID}]++
		delete(pm.pools, k)
		if entry != nil && entry.client != nil {
			toClose = append(toClose, entry.client)
		}
	}
	pm.mu.Unlock()
	for _, cli := range toClose {
		_ = cli.Close()
	}
}

func mergeRedisInfo(dst map[string]string, raw string) {
	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if k != "" {
			dst[k] = v
		}
	}
}

func parseKeyspaceInfo(info map[string]string) (map[int]RedisDBSlot, int64, int) {
	slots := make(map[int]RedisDBSlot)
	var totalKeys int64
	maxDB := -1

	keys := make([]string, 0, len(info))
	for k := range info {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	for _, k := range keys {
		if !strings.HasPrefix(k, "db") || len(k) < 3 {
			continue
		}
		dbIdx, err := strconv.Atoi(k[2:])
		if err != nil || dbIdx < 0 {
			continue
		}
		slot := RedisDBSlot{DB: dbIdx}
		for _, part := range strings.Split(info[k], ",") {
			pk, pv, ok := strings.Cut(strings.TrimSpace(part), "=")
			if !ok {
				continue
			}
			switch strings.TrimSpace(pk) {
			case "keys":
				slot.Keys = parseInt64Default(pv)
			case "expires":
				slot.Expires = parseInt64Default(pv)
			}
		}
		slots[dbIdx] = slot
		totalKeys += slot.Keys
		if slot.Keys > 0 && dbIdx > maxDB {
			maxDB = dbIdx
		}
	}
	return slots, totalKeys, maxDB
}

func parseInt64Default(s string) int64 {
	n, err := strconv.ParseInt(strings.TrimSpace(s), 10, 64)
	if err != nil {
		return 0
	}
	return n
}
