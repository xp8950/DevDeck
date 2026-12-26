package store

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

const (
	dbConnsFileName = "db_connections.json"

	// DBTypeMySQL 表示 MySQL 关系型数据库连接。
	DBTypeMySQL = "mysql"
	// DBTypeRedis 表示 Redis 键值数据库连接。
	DBTypeRedis = "redis"

	// DBTLSDisabled 表示不对数据库连接启用 TLS（默认：SSH 隧道本身已加密）。
	DBTLSDisabled = "false"
	// DBTLSPreferred 表示服务端支持时启用 TLS（不校验证书）。
	DBTLSPreferred = "preferred"
	// DBTLSSkipVerify 表示强制启用 TLS 但跳过证书校验。
	DBTLSSkipVerify = "skip-verify"

	defaultDBPort    = 3306
	defaultRedisPort = 6379
	defaultDBCharset = "utf8mb4"
	maxDBConnsTotal  = 500
)

// ErrDBConnNotFound 在指定主机下不存在对应数据库连接时返回。
var ErrDBConnNotFound = errors.New("database connection not found")

var (
	dbCharsetRE     = regexp.MustCompile(`^[A-Za-z0-9_]{1,32}$`)
	dbContainerIDRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`)
)

// DBConnInput 为创建、更新或测试 MySQL / Redis 连接时接受的请求体。
type DBConnInput struct {
	ID              string `json:"id,omitempty"`
	Name            string `json:"name"`
	Type            string `json:"type,omitempty"`
	Host            string `json:"host"`
	Port            int    `json:"port"`
	User            string `json:"user"`
	Password        string `json:"password,omitempty"`
	ClearPassword   bool   `json:"clearPassword,omitempty"`
	DefaultDatabase string `json:"defaultDatabase,omitempty"`
	Charset         string `json:"charset,omitempty"`
	TLSMode         string `json:"tlsMode,omitempty"`
	ReadOnly        *bool  `json:"readOnly,omitempty"`
	ContainerID     string `json:"containerId,omitempty"`
	ContainerName   string `json:"containerName,omitempty"`
}

// DBConnView 为可安全通过 HTTP API 返回的脱敏数据库连接记录。
type DBConnView struct {
	ID              string `json:"id"`
	ServerID        string `json:"serverId"`
	Name            string `json:"name"`
	Type            string `json:"type"`
	Host            string `json:"host"`
	Port            int    `json:"port"`
	User            string `json:"user"`
	HasPassword     bool   `json:"hasPassword"`
	DefaultDatabase string `json:"defaultDatabase"`
	Charset         string `json:"charset"`
	TLSMode         string `json:"tlsMode"`
	ReadOnly        bool   `json:"readOnly"`
	ContainerID     string `json:"containerId,omitempty"`
	ContainerName   string `json:"containerName,omitempty"`
	CreatedAt       string `json:"createdAt"`
	UpdatedAt       string `json:"updatedAt"`
}

// DBConnConfig 包含供内部建立 MySQL / Redis 连接使用的已解密配置。
type DBConnConfig struct {
	ID              string
	ServerID        string
	Name            string
	Type            string
	Host            string
	Port            int
	User            string
	Password        string
	DefaultDatabase string
	Charset         string
	TLSMode         string
	ReadOnly        bool
	ContainerID     string
	ContainerName   string
}

type storedDBConn struct {
	ID              string `json:"id"`
	ServerID        string `json:"serverId"`
	Name            string `json:"name"`
	Type            string `json:"type,omitempty"`
	Host            string `json:"host"`
	Port            int    `json:"port"`
	User            string `json:"user"`
	PasswordEnc     string `json:"passwordEnc,omitempty"`
	DefaultDatabase string `json:"defaultDatabase,omitempty"`
	Charset         string `json:"charset"`
	TLSMode         string `json:"tlsMode"`
	ReadOnly        bool   `json:"readOnly"`
	ContainerID     string `json:"containerId,omitempty"`
	ContainerName   string `json:"containerName,omitempty"`
	CreatedAt       string `json:"createdAt"`
	UpdatedAt       string `json:"updatedAt"`
}

// NormalizeDBType 规范化数据库类型：空值默认返回 mysql，大小写不敏感匹配 mysql / redis，其余保留原值以供校验报错。
func NormalizeDBType(t string) string {
	v := strings.ToLower(strings.TrimSpace(t))
	switch v {
	case "", DBTypeMySQL:
		return DBTypeMySQL
	case DBTypeRedis:
		return DBTypeRedis
	default:
		return v
	}
}

func (s *Store) loadDBConns() error {
	path := filepath.Join(s.dir, dbConnsFileName)
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			s.dbConns = nil
			return nil
		}
		return err
	}
	var list []storedDBConn
	if err := json.Unmarshal(raw, &list); err != nil {
		return fmt.Errorf("parse %s: %w", path, err)
	}
	s.dbConns = list
	return nil
}

func (s *Store) saveDBConnsSnapshot(list []storedDBConn) error {
	return saveJSONFile(filepath.Join(s.dir, dbConnsFileName), list)
}

func normalizeDBConnInput(in DBConnInput) DBConnInput {
	in.ID = strings.TrimSpace(in.ID)
	in.Name = strings.TrimSpace(in.Name)
	in.Type = NormalizeDBType(in.Type)
	in.Host = strings.TrimSpace(in.Host)
	in.User = strings.TrimSpace(in.User)
	in.DefaultDatabase = strings.TrimSpace(in.DefaultDatabase)
	in.Charset = strings.TrimSpace(in.Charset)
	in.TLSMode = strings.ToLower(strings.TrimSpace(in.TLSMode))
	in.ContainerID = strings.TrimSpace(in.ContainerID)
	in.ContainerName = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(in.ContainerName), "/"))
	if in.Port == 0 {
		if in.Type == DBTypeRedis {
			in.Port = defaultRedisPort
		} else {
			in.Port = defaultDBPort
		}
	}
	if in.Type == DBTypeRedis {
		in.Charset = ""
	} else if in.Charset == "" {
		in.Charset = defaultDBCharset
	}
	if in.TLSMode == "" {
		in.TLSMode = DBTLSDisabled
	}
	return in
}

func validateDBConnInput(in DBConnInput, requireName bool) error {
	switch in.Type {
	case DBTypeMySQL, DBTypeRedis:
	default:
		return errors.New("不支持的数据库类型（仅支持 mysql / redis）")
	}
	if requireName && in.Name == "" {
		return errors.New("连接名称不能为空")
	}
	if len([]rune(in.Name)) > 128 {
		return errors.New("连接名称过长（上限 128 字符）")
	}
	if in.Host == "" {
		return errors.New("数据库地址不能为空")
	}
	if len(in.Host) > 255 || strings.ContainsAny(in.Host, " \t\r\n\x00/\\@") {
		return errors.New("数据库地址格式无效")
	}
	if in.Port < 1 || in.Port > 65535 {
		return errors.New("数据库端口必须在 1-65535 之间")
	}
	if in.Type != DBTypeRedis && in.User == "" {
		return errors.New("数据库用户名不能为空")
	}
	if len(in.User) > 128 || strings.ContainsAny(in.User, "\r\n\x00") {
		return errors.New("数据库用户名格式无效")
	}
	if len(in.Password) > 1024 || strings.ContainsRune(in.Password, 0) {
		return errors.New("数据库密码格式无效")
	}
	if in.Type == DBTypeRedis {
		if in.DefaultDatabase != "" {
			if strings.HasPrefix(in.DefaultDatabase, "+") {
				return errors.New("Redis 默认逻辑库须为 0-15 之间的整数")
			}
			dbIdx, err := strconv.Atoi(in.DefaultDatabase)
			if err != nil || dbIdx < 0 || dbIdx > 15 {
				return errors.New("Redis 默认逻辑库须为 0-15 之间的整数")
			}
		}
	} else {
		if len([]rune(in.DefaultDatabase)) > 64 || strings.ContainsAny(in.DefaultDatabase, "\r\n\x00") {
			return errors.New("默认数据库名称无效")
		}
		if !dbCharsetRE.MatchString(in.Charset) {
			return errors.New("字符集名称无效")
		}
	}
	switch in.TLSMode {
	case DBTLSDisabled, DBTLSPreferred, DBTLSSkipVerify:
	default:
		return fmt.Errorf("不支持的 TLS 模式: %s", in.TLSMode)
	}
	if in.ContainerID != "" && !dbContainerIDRE.MatchString(in.ContainerID) {
		return errors.New("容器 ID 格式无效")
	}
	if len([]rune(in.ContainerName)) > 255 || strings.ContainsAny(in.ContainerName, "\r\n\x00") {
		return errors.New("容器名称格式无效")
	}
	return nil
}

func toDBConnView(rec storedDBConn) DBConnView {
	dbType := rec.Type
	if dbType == "" {
		dbType = DBTypeMySQL
	}
	return DBConnView{
		ID:              rec.ID,
		ServerID:        rec.ServerID,
		Name:            rec.Name,
		Type:            dbType,
		Host:            rec.Host,
		Port:            rec.Port,
		User:            rec.User,
		HasPassword:     rec.PasswordEnc != "",
		DefaultDatabase: rec.DefaultDatabase,
		Charset:         rec.Charset,
		TLSMode:         rec.TLSMode,
		ReadOnly:        rec.ReadOnly,
		ContainerID:     rec.ContainerID,
		ContainerName:   rec.ContainerName,
		CreatedAt:       rec.CreatedAt,
		UpdatedAt:       rec.UpdatedAt,
	}
}

func (s *Store) decryptDBConn(rec storedDBConn) (DBConnConfig, error) {
	pw, err := decryptString(s.key, rec.PasswordEnc)
	if err != nil {
		return DBConnConfig{}, fmt.Errorf("decrypt database password: %w", err)
	}
	dbType := rec.Type
	if dbType == "" {
		dbType = DBTypeMySQL
	}
	return DBConnConfig{
		ID:              rec.ID,
		ServerID:        rec.ServerID,
		Name:            rec.Name,
		Type:            dbType,
		Host:            rec.Host,
		Port:            rec.Port,
		User:            rec.User,
		Password:        pw,
		DefaultDatabase: rec.DefaultDatabase,
		Charset:         rec.Charset,
		TLSMode:         rec.TLSMode,
		ReadOnly:        rec.ReadOnly,
		ContainerID:     rec.ContainerID,
		ContainerName:   rec.ContainerName,
	}, nil
}

func (s *Store) findDBConnLocked(serverID, connID string) int {
	return slices.IndexFunc(s.dbConns, func(r storedDBConn) bool {
		return r.ID == connID && r.ServerID == serverID
	})
}

func validDBServerID(serverID string) bool {
	id := strings.TrimSpace(serverID)
	return id != "" && id == serverID && !strings.ContainsAny(id, "/\\\r\n\x00")
}

// ListDBConns 返回 serverID 下所有已保存数据库连接的脱敏视图（按名称排序）。
func (s *Store) ListDBConns(serverID string) []DBConnView {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]DBConnView, 0)
	for _, rec := range s.dbConns {
		if rec.ServerID == serverID {
			out = append(out, toDBConnView(rec))
		}
	}
	slices.SortStableFunc(out, func(a, b DBConnView) int {
		return strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	return out
}

// GetDBConn 返回 serverID 下 connID 对应连接的已解密配置。
func (s *Store) GetDBConn(serverID, connID string) (DBConnConfig, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	idx := s.findDBConnLocked(serverID, connID)
	if idx == -1 {
		return DBConnConfig{}, ErrDBConnNotFound
	}
	return s.decryptDBConn(s.dbConns[idx])
}

// GetDBConnView 返回 serverID 下 connID 对应连接的脱敏视图。
func (s *Store) GetDBConnView(serverID, connID string) (DBConnView, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	idx := s.findDBConnLocked(serverID, connID)
	if idx == -1 {
		return DBConnView{}, ErrDBConnNotFound
	}
	return toDBConnView(s.dbConns[idx]), nil
}

// CreateDBConn 校验、加密并持久化新的数据库连接；未显式指定时默认开启只读保护锁。
func (s *Store) CreateDBConn(serverID string, in DBConnInput) (DBConnView, error) {
	if !validDBServerID(serverID) {
		return DBConnView{}, errors.New("主机 ID 无效")
	}
	in = normalizeDBConnInput(in)
	if err := validateDBConnInput(in, true); err != nil {
		return DBConnView{}, err
	}
	id, err := newID()
	if err != nil {
		return DBConnView{}, err
	}
	pwEnc, err := encryptString(s.key, in.Password)
	if err != nil {
		return DBConnView{}, err
	}
	readOnly := true
	if in.ReadOnly != nil {
		readOnly = *in.ReadOnly
	}
	now := nowUTC()
	rec := storedDBConn{
		ID:              id,
		ServerID:        serverID,
		Name:            in.Name,
		Type:            in.Type,
		Host:            in.Host,
		Port:            in.Port,
		User:            in.User,
		PasswordEnc:     pwEnc,
		DefaultDatabase: in.DefaultDatabase,
		Charset:         in.Charset,
		TLSMode:         in.TLSMode,
		ReadOnly:        readOnly,
		ContainerID:     in.ContainerID,
		ContainerName:   in.ContainerName,
		CreatedAt:       now,
		UpdatedAt:       now,
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.dbConns) >= maxDBConnsTotal {
		return DBConnView{}, fmt.Errorf("已保存的数据库连接过多（上限 %d 个）", maxDBConnsTotal)
	}
	next := append(slices.Clone(s.dbConns), rec)
	if err := s.saveDBConnsSnapshot(next); err != nil {
		return DBConnView{}, err
	}
	s.dbConns = next
	return toDBConnView(rec), nil
}

// UpdateDBConn 修改已有数据库连接；password 留空时保留原密码，clearPassword 为 true 时清除密码。
func (s *Store) UpdateDBConn(serverID, connID string, in DBConnInput) (DBConnView, error) {
	typeOmitted := strings.TrimSpace(in.Type) == ""
	if typeOmitted {
		s.mu.RLock()
		if idx := s.findDBConnLocked(serverID, connID); idx != -1 && s.dbConns[idx].Type != "" {
			in.Type = s.dbConns[idx].Type
		}
		s.mu.RUnlock()
	}
	in = normalizeDBConnInput(in)
	if err := validateDBConnInput(in, true); err != nil {
		return DBConnView{}, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	idx := s.findDBConnLocked(serverID, connID)
	if idx == -1 {
		return DBConnView{}, ErrDBConnNotFound
	}
	rec := s.dbConns[idx]
	pwEnc := rec.PasswordEnc
	switch {
	case in.ClearPassword:
		pwEnc = ""
	case in.Password != "":
		enc, err := encryptString(s.key, in.Password)
		if err != nil {
			return DBConnView{}, err
		}
		pwEnc = enc
	}
	rec.Name = in.Name
	if !typeOmitted || rec.Type == "" {
		rec.Type = in.Type
	}
	rec.Host = in.Host
	rec.Port = in.Port
	rec.User = in.User
	rec.PasswordEnc = pwEnc
	rec.DefaultDatabase = in.DefaultDatabase
	rec.Charset = in.Charset
	rec.TLSMode = in.TLSMode
	if in.ReadOnly != nil {
		rec.ReadOnly = *in.ReadOnly
	}
	rec.ContainerID = in.ContainerID
	rec.ContainerName = in.ContainerName
	rec.UpdatedAt = nowUTC()

	next := slices.Clone(s.dbConns)
	next[idx] = rec
	if err := s.saveDBConnsSnapshot(next); err != nil {
		return DBConnView{}, err
	}
	s.dbConns = next
	return toDBConnView(rec), nil
}

// SetDBConnReadOnly 切换数据库连接的只读保护锁。
func (s *Store) SetDBConnReadOnly(serverID, connID string, readOnly bool) (DBConnView, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := s.findDBConnLocked(serverID, connID)
	if idx == -1 {
		return DBConnView{}, ErrDBConnNotFound
	}
	rec := s.dbConns[idx]
	rec.ReadOnly = readOnly
	rec.UpdatedAt = nowUTC()
	next := slices.Clone(s.dbConns)
	next[idx] = rec
	if err := s.saveDBConnsSnapshot(next); err != nil {
		return DBConnView{}, err
	}
	s.dbConns = next
	return toDBConnView(rec), nil
}

// DeleteDBConn 删除 serverID 下的指定数据库连接。
func (s *Store) DeleteDBConn(serverID, connID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := s.findDBConnLocked(serverID, connID)
	if idx == -1 {
		return ErrDBConnNotFound
	}
	next := slices.Delete(slices.Clone(s.dbConns), idx, idx+1)
	if err := s.saveDBConnsSnapshot(next); err != nil {
		return err
	}
	s.dbConns = next
	return nil
}

// ClearServerDBConns 删除 serverID 下所有已保存的数据库连接（删除 SSH 主机时调用），返回删除数量。
func (s *Store) ClearServerDBConns(serverID string) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := make([]storedDBConn, 0, len(s.dbConns))
	for _, rec := range s.dbConns {
		if rec.ServerID != serverID {
			next = append(next, rec)
		}
	}
	removed := len(s.dbConns) - len(next)
	if removed == 0 {
		return 0, nil
	}
	if err := s.saveDBConnsSnapshot(next); err != nil {
		return 0, err
	}
	s.dbConns = next
	return removed, nil
}

// MergeDBConnForTest 生成用于「测试连接」的配置：仅当 serverId、数据库类型、host（忽略大小写）、port、user
// 均与已保存记录一致时才复用已加密保存的密码，防止把已保存密码发送到其他目标地址或跨引擎复用。
func (s *Store) MergeDBConnForTest(serverID string, in DBConnInput) (DBConnConfig, error) {
	in = normalizeDBConnInput(in)
	if err := validateDBConnInput(in, false); err != nil {
		return DBConnConfig{}, err
	}
	readOnly := true
	if in.ReadOnly != nil {
		readOnly = *in.ReadOnly
	}
	cfg := DBConnConfig{
		ID:              in.ID,
		ServerID:        serverID,
		Name:            in.Name,
		Type:            in.Type,
		Host:            in.Host,
		Port:            in.Port,
		User:            in.User,
		Password:        in.Password,
		DefaultDatabase: in.DefaultDatabase,
		Charset:         in.Charset,
		TLSMode:         in.TLSMode,
		ReadOnly:        readOnly,
		ContainerID:     in.ContainerID,
		ContainerName:   in.ContainerName,
	}
	if in.ID == "" {
		return cfg, nil
	}
	s.mu.RLock()
	idx := s.findDBConnLocked(serverID, in.ID)
	if idx == -1 {
		s.mu.RUnlock()
		return DBConnConfig{}, ErrDBConnNotFound
	}
	rec := s.dbConns[idx]
	s.mu.RUnlock()

	if in.Password != "" || in.ClearPassword {
		return cfg, nil
	}
	recType := NormalizeDBType(rec.Type)
	sameTarget := rec.ServerID == serverID &&
		recType == in.Type &&
		strings.EqualFold(rec.Host, in.Host) &&
		rec.Port == in.Port &&
		rec.User == in.User
	if !sameTarget {
		return cfg, nil
	}
	pw, err := decryptString(s.key, rec.PasswordEnc)
	if err != nil {
		return DBConnConfig{}, fmt.Errorf("decrypt database password: %w", err)
	}
	cfg.Password = pw
	return cfg, nil
}
