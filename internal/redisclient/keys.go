package redisclient

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"devdeck/internal/store"

	"github.com/redis/go-redis/v9"
)

const (
	defaultScanCount              = 100
	maxScanCount                  = 500
	maxScanIterations             = 6
	maxScanTotalEvaluated         = 1500
	defaultMemberPageCount        = 200
	maxMemberPageCount            = 500
	maxStringPreviewBytes         = 512 * 1024
	maxCollectionItemPreviewBytes = 64 * 1024
	maxBatchDeleteKeys            = 200
)

// RedisKeyMeta 表示 Key 浏览器列表中的单行元信息。
type RedisKeyMeta struct {
	Key    string `json:"key"`
	Type   string `json:"type"`
	TTLSec int64  `json:"ttlSec"`
}

// RedisScanInput 表示有界 SCAN 请求参数。
type RedisScanInput struct {
	DB         int    `json:"db"`
	Pattern    string `json:"pattern,omitempty"`
	Cursor     uint64 `json:"cursor"`
	Count      int    `json:"count,omitempty"`
	TypeFilter string `json:"typeFilter,omitempty"`
}

// RedisScanResult 表示一次有界 SCAN 的结果批次。
type RedisScanResult struct {
	Keys         []RedisKeyMeta `json:"keys"`
	NextCursor   uint64         `json:"nextCursor"`
	HasMore      bool           `json:"hasMore"`
	ScannedCount int            `json:"scannedCount"`
	DurationMs   int64          `json:"durationMs"`
}

// RedisHashEntry 表示 Hash 类型的单个字段键值对。
type RedisHashEntry struct {
	Field string `json:"field"`
	Value string `json:"value"`
}

// RedisListItem 表示 List 类型的单个索引元素。
type RedisListItem struct {
	Index int64  `json:"index"`
	Value string `json:"value"`
}

// RedisZSetItem 表示 ZSet 类型的单个带分值成员。
type RedisZSetItem struct {
	Member string  `json:"member"`
	Score  float64 `json:"score"`
}

// RedisKeyDetailInput 表示读取单个 Key 详情（含集合成员分页）的请求参数。
type RedisKeyDetailInput struct {
	DB            int    `json:"db"`
	Key           string `json:"key"`
	MemberPattern string `json:"memberPattern,omitempty"`
	MemberCursor  uint64 `json:"memberCursor,omitempty"`
	MemberCount   int    `json:"memberCount,omitempty"`
}

// RedisKeyDetail 表示单个 Redis Key 的完整脱敏/有界详情。
type RedisKeyDetail struct {
	Key         string           `json:"key"`
	Type        string           `json:"type"`
	TTLSec      int64            `json:"ttlSec"`
	Encoding    string           `json:"encoding"`
	Length      int64            `json:"length"`
	StringValue *string          `json:"stringValue,omitempty"`
	Truncated   bool             `json:"truncated,omitempty"`
	HashEntries []RedisHashEntry `json:"hashEntries,omitempty"`
	ListItems   []RedisListItem  `json:"listItems,omitempty"`
	SetMembers  []string         `json:"setMembers,omitempty"`
	ZSetItems   []RedisZSetItem  `json:"zsetItems,omitempty"`
	NextCursor  uint64           `json:"nextCursor,omitempty"`
	HasMore     bool             `json:"hasMore,omitempty"`
	DurationMs  int64            `json:"durationMs"`
}

// RedisKeySetInput 表示创建或修改 Redis Key / 集合成员的请求参数。
type RedisKeySetInput struct {
	DB       int      `json:"db"`
	Key      string   `json:"key"`
	Type     string   `json:"type"`
	Action   string   `json:"action,omitempty"`
	Value    string   `json:"value,omitempty"`
	Field    string   `json:"field,omitempty"`
	OldField string   `json:"oldField,omitempty"`
	Member   string   `json:"member,omitempty"`
	Index    *int64   `json:"index,omitempty"`
	Count    int64    `json:"count,omitempty"`
	Score    *float64 `json:"score,omitempty"`
	TTLSec   int64    `json:"ttlSec,omitempty"`
	KeepTTL  bool     `json:"keepTTL,omitempty"`
	PushSide string   `json:"pushSide,omitempty"`
}

// RedisTTLInput 表示修改或持久化单个 Key 过期时间的请求参数。
type RedisTTLInput struct {
	DB     int    `json:"db"`
	Key    string `json:"key"`
	TTLSec int64  `json:"ttlSec"`
}

// RedisRenameInput 表示安全重命名（RENAMENX）请求参数。
type RedisRenameInput struct {
	DB     int    `json:"db"`
	OldKey string `json:"oldKey"`
	NewKey string `json:"newKey"`
}

// RedisDeleteInput 表示批量删除 Key 请求参数。
type RedisDeleteInput struct {
	DB   int      `json:"db"`
	Keys []string `json:"keys"`
}

// RedisDeleteResult 表示批量删除实际移除的 Key 数量。
type RedisDeleteResult struct {
	Deleted int64 `json:"deleted"`
}

const readOnlyMutationMsg = "当前连接处于只读保护模式，已拦截写入操作；如需修改请先解除顶部只读锁"

func (pm *PoolManager) withDBConn(
	ctx context.Context,
	serverID, connID string,
	db int,
	fn func(conn *redis.Conn, cfg store.DBConnConfig) error,
) error {
	if err := validateRedisDB(db); err != nil {
		return err
	}
	cfg, cli, releasePool, err := pm.acquireConnAndClientForDB(ctx, serverID, connID, db)
	if err != nil {
		return err
	}
	defer releasePool()

	conn := cli.Conn()
	defer func() {
		_ = conn.Close()
	}()

	return fn(conn, cfg)
}

func pttlMsToSec(pttlMs int64) int64 {
	if pttlMs == -2 {
		return -2
	}
	if pttlMs < 0 {
		return -1
	}
	sec := (pttlMs + 999) / 1000
	if sec < 0 {
		return 0
	}
	return sec
}

// ScanKeys 使用有界 SCAN（禁止 KEYS *）增量扫描目标逻辑库并批量管道获取 TYPE 与 PTTL。
func (pm *PoolManager) ScanKeys(ctx context.Context, serverID, connID string, in RedisScanInput) (RedisScanResult, error) {
	if err := validateRedisDB(in.DB); err != nil {
		return RedisScanResult{}, err
	}
	pattern := in.Pattern
	if pattern == "" {
		pattern = "*"
	}
	count := in.Count
	if count <= 0 {
		count = defaultScanCount
	}
	if count > maxScanCount {
		count = maxScanCount
	}
	typeFilter := strings.ToLower(strings.TrimSpace(in.TypeFilter))

	start := time.Now()
	collected := make([]RedisKeyMeta, 0)
	seen := make(map[string]struct{})
	cursor := in.Cursor
	scanned := 0

	err := pm.withDBConn(ctx, serverID, connID, in.DB, func(conn *redis.Conn, _ store.DBConnConfig) error {
		scanBatch := int64(count)
		if typeFilter != "" && scanBatch < 200 {
			scanBatch = 200
		}
		if scanBatch > maxScanCount {
			scanBatch = maxScanCount
		}

		for iter := 0; iter < maxScanIterations; iter++ {
			keys, nextCursor, err := conn.Scan(ctx, cursor, pattern, scanBatch).Result()
			if err != nil {
				return err
			}
			cursor = nextCursor
			scanned += len(keys)

			uniqueBatch := make([]string, 0, len(keys))
			for _, k := range keys {
				if _, dup := seen[k]; dup {
					continue
				}
				seen[k] = struct{}{}
				uniqueBatch = append(uniqueBatch, k)
			}

			if len(uniqueBatch) > 0 {
				pipe := conn.Pipeline()
				typeCmds := make([]*redis.StatusCmd, len(uniqueBatch))
				pttlCmds := make([]*redis.Cmd, len(uniqueBatch))
				for i, k := range uniqueBatch {
					typeCmds[i] = pipe.Type(ctx, k)
					pttlCmds[i] = pipe.Do(ctx, "PTTL", k)
				}
				if _, pErr := pipe.Exec(ctx); pErr != nil && !errors.Is(pErr, redis.Nil) {
					return pErr
				}
				for i, k := range uniqueBatch {
					kType := strings.ToLower(strings.TrimSpace(typeCmds[i].Val()))
					if kType == "" || kType == "none" {
						continue
					}
					if typeFilter != "" && kType != typeFilter {
						continue
					}
					pttlMs, _ := pttlCmds[i].Int64()
					collected = append(collected, RedisKeyMeta{
						Key:    k,
						Type:   kType,
						TTLSec: pttlMsToSec(pttlMs),
					})
				}
			}

			if cursor == 0 || len(collected) >= count || scanned >= maxScanTotalEvaluated {
				break
			}
		}
		return nil
	})
	if err != nil {
		return RedisScanResult{}, err
	}

	return RedisScanResult{
		Keys:         collected,
		NextCursor:   cursor,
		HasMore:      cursor != 0,
		ScannedCount: scanned,
		DurationMs:   max(0, time.Since(start).Milliseconds()),
	}, nil
}

func truncateStringPreview(raw string, limit int) (string, bool) {
	if len(raw) <= limit {
		return raw, false
	}
	cut := limit
	for cut > 0 && cut > limit-4 && !utf8.RuneStart(raw[cut]) {
		cut--
	}
	if !utf8.ValidString(raw[:cut]) {
		cut = limit
	}
	return strings.Clone(raw[:cut]), true
}

func clampCollectionValue(raw string) string {
	if len(raw) <= maxCollectionItemPreviewBytes {
		return raw
	}
	preview, _ := truncateStringPreview(raw, maxCollectionItemPreviewBytes)
	return preview
}

// GetKeyDetail 读取单个 Redis Key 的类型、编码、TTL 与有界内容（String 上限 512 KiB，集合类型支持分页）。
func (pm *PoolManager) GetKeyDetail(ctx context.Context, serverID, connID string, in RedisKeyDetailInput) (RedisKeyDetail, error) {
	if err := validateRedisDB(in.DB); err != nil {
		return RedisKeyDetail{}, err
	}
	if in.Key == "" {
		return RedisKeyDetail{}, &BadInputError{Code: "empty_key", Message: "Key 名称不能为空"}
	}
	memberCount := in.MemberCount
	if memberCount <= 0 {
		memberCount = defaultMemberPageCount
	}
	if memberCount > maxMemberPageCount {
		memberCount = maxMemberPageCount
	}

	start := time.Now()
	var detail RedisKeyDetail

	err := pm.withDBConn(ctx, serverID, connID, in.DB, func(conn *redis.Conn, _ store.DBConnConfig) error {
		pipe := conn.Pipeline()
		typeCmd := pipe.Type(ctx, in.Key)
		pttlCmd := pipe.Do(ctx, "PTTL", in.Key)
		encCmd := pipe.ObjectEncoding(ctx, in.Key)
		_, execErr := pipe.Exec(ctx)
		if err := typeCmd.Err(); err != nil {
			return err
		}
		if err := pttlCmd.Err(); err != nil && !errors.Is(err, redis.Nil) {
			return err
		}
		if execErr != nil && encCmd.Err() == nil && !errors.Is(execErr, redis.Nil) {
			return execErr
		}

		keyType := strings.ToLower(strings.TrimSpace(typeCmd.Val()))
		if keyType == "" || keyType == "none" {
			return &NotFoundError{Message: "目标 Key 不存在或已过期"}
		}
		pttlMs, _ := pttlCmd.Int64()
		encoding := ""
		if encCmd.Err() == nil {
			encoding = strings.TrimSpace(encCmd.Val())
		}

		detail = RedisKeyDetail{
			Key:      in.Key,
			Type:     keyType,
			TTLSec:   pttlMsToSec(pttlMs),
			Encoding: encoding,
		}

		switch keyType {
		case "string":
			strPipe := conn.Pipeline()
			strlenCmd := strPipe.StrLen(ctx, in.Key)
			rangeCmd := strPipe.GetRange(ctx, in.Key, 0, maxStringPreviewBytes)
			if _, pErr := strPipe.Exec(ctx); pErr != nil && !errors.Is(pErr, redis.Nil) {
				return pErr
			}
			if err := strlenCmd.Err(); err != nil {
				return err
			}
			if err := rangeCmd.Err(); err != nil {
				return err
			}
			totalLen := strlenCmd.Val()
			rawRange := rangeCmd.Val()
			if totalLen == 0 && len(rawRange) == 0 {
				exists, exErr := conn.Exists(ctx, in.Key).Result()
				if exErr != nil {
					return exErr
				}
				if exists == 0 {
					return &NotFoundError{Message: "目标 Key 不存在或已过期"}
				}
			}
			if int64(len(rawRange)) > totalLen {
				totalLen = int64(len(rawRange))
			}
			detail.Length = totalLen
			preview, truncated := truncateStringPreview(rawRange, maxStringPreviewBytes)
			if totalLen > maxStringPreviewBytes {
				truncated = true
			}
			detail.StringValue = &preview
			detail.Truncated = truncated

		case "hash":
			length, err := conn.HLen(ctx, in.Key).Result()
			if err != nil {
				return err
			}
			pat := in.MemberPattern
			if pat == "" {
				pat = "*"
			}
			maxIters := 1
			if pat != "*" {
				maxIters = maxScanIterations
			}
			cursor := in.MemberCursor
			evaluated := 0
			seen := make(map[string]struct{})
			entries := make([]RedisHashEntry, 0)
			for iter := 0; iter < maxIters; iter++ {
				pairs, nextCursor, err := conn.HScan(ctx, in.Key, cursor, pat, int64(memberCount)).Result()
				if err != nil {
					return err
				}
				cursor = nextCursor
				batchLen := len(pairs) / 2
				evaluated += max(batchLen, memberCount)
				for i := 0; i+1 < len(pairs); i += 2 {
					if _, dup := seen[pairs[i]]; dup {
						continue
					}
					seen[pairs[i]] = struct{}{}
					entries = append(entries, RedisHashEntry{
						Field: pairs[i],
						Value: clampCollectionValue(pairs[i+1]),
					})
				}
				if cursor == 0 || len(entries) >= memberCount || evaluated >= maxScanTotalEvaluated {
					break
				}
			}
			detail.Length = length
			detail.HashEntries = entries
			detail.NextCursor = cursor
			detail.HasMore = cursor != 0

		case "list":
			length, err := conn.LLen(ctx, in.Key).Result()
			if err != nil {
				return err
			}
			startIdx := int64(in.MemberCursor)
			stopIdx := startIdx + int64(memberCount) - 1
			vals, err := conn.LRange(ctx, in.Key, startIdx, stopIdx).Result()
			if err != nil {
				return err
			}
			items := make([]RedisListItem, 0, len(vals))
			for i, v := range vals {
				items = append(items, RedisListItem{
					Index: startIdx + int64(i),
					Value: clampCollectionValue(v),
				})
			}
			detail.Length = length
			detail.ListItems = items
			if stopIdx+1 < length {
				detail.HasMore = true
				detail.NextCursor = uint64(stopIdx + 1)
			}

		case "set":
			length, err := conn.SCard(ctx, in.Key).Result()
			if err != nil {
				return err
			}
			pat := in.MemberPattern
			if pat == "" {
				pat = "*"
			}
			maxIters := 1
			if pat != "*" {
				maxIters = maxScanIterations
			}
			cursor := in.MemberCursor
			evaluated := 0
			seen := make(map[string]struct{})
			members := make([]string, 0)
			for iter := 0; iter < maxIters; iter++ {
				batch, nextCursor, err := conn.SScan(ctx, in.Key, cursor, pat, int64(memberCount)).Result()
				if err != nil {
					return err
				}
				cursor = nextCursor
				evaluated += max(len(batch), memberCount)
				for _, m := range batch {
					if _, dup := seen[m]; dup {
						continue
					}
					seen[m] = struct{}{}
					members = append(members, clampCollectionValue(m))
				}
				if cursor == 0 || len(members) >= memberCount || evaluated >= maxScanTotalEvaluated {
					break
				}
			}
			detail.Length = length
			detail.SetMembers = members
			detail.NextCursor = cursor
			detail.HasMore = cursor != 0

		case "zset":
			length, err := conn.ZCard(ctx, in.Key).Result()
			if err != nil {
				return err
			}
			detail.Length = length
			if in.MemberPattern != "" && in.MemberPattern != "*" {
				cursor := in.MemberCursor
				evaluated := 0
				seen := make(map[string]struct{})
				items := make([]RedisZSetItem, 0)
				for iter := 0; iter < maxScanIterations; iter++ {
					pairs, nextCursor, err := conn.ZScan(ctx, in.Key, cursor, in.MemberPattern, int64(memberCount)).Result()
					if err != nil {
						return err
					}
					cursor = nextCursor
					batchLen := len(pairs) / 2
					evaluated += max(batchLen, memberCount)
					for i := 0; i+1 < len(pairs); i += 2 {
						if _, dup := seen[pairs[i]]; dup {
							continue
						}
						seen[pairs[i]] = struct{}{}
						sc, _ := strconv.ParseFloat(pairs[i+1], 64)
						items = append(items, RedisZSetItem{
							Member: clampCollectionValue(pairs[i]),
							Score:  sc,
						})
					}
					if cursor == 0 || len(items) >= memberCount || evaluated >= maxScanTotalEvaluated {
						break
					}
				}
				detail.ZSetItems = items
				detail.NextCursor = cursor
				detail.HasMore = cursor != 0
			} else {
				startIdx := int64(in.MemberCursor)
				stopIdx := startIdx + int64(memberCount) - 1
				zs, err := conn.ZRangeWithScores(ctx, in.Key, startIdx, stopIdx).Result()
				if err != nil {
					return err
				}
				items := make([]RedisZSetItem, 0, len(zs))
				for _, z := range zs {
					items = append(items, RedisZSetItem{
						Member: clampCollectionValue(fmt.Sprint(z.Member)),
						Score:  z.Score,
					})
				}
				detail.ZSetItems = items
				if stopIdx+1 < length {
					detail.HasMore = true
					detail.NextCursor = uint64(stopIdx + 1)
				}
			}

		case "stream":
			if n, xErr := conn.XLen(ctx, in.Key).Result(); xErr == nil {
				detail.Length = n
			}
		}
		return nil
	})
	if err != nil {
		return RedisKeyDetail{}, err
	}
	detail.DurationMs = max(0, time.Since(start).Milliseconds())
	return detail, nil
}

// SetKey 创建或修改 Redis Key 及其集合成员；连接处于只读锁状态时一律返回 ReadOnlyError。
func (pm *PoolManager) SetKey(ctx context.Context, serverID, connID string, in RedisKeySetInput) error {
	if err := validateRedisDB(in.DB); err != nil {
		return err
	}
	if in.Key == "" {
		return &BadInputError{Code: "empty_key", Message: "Key 名称不能为空"}
	}
	dataType := strings.ToLower(strings.TrimSpace(in.Type))
	switch dataType {
	case "string", "hash", "list", "set", "zset":
	default:
		return &BadInputError{Code: "invalid_type", Message: "不支持的 Redis 数据类型（仅支持 string / hash / list / set / zset）"}
	}

	return pm.withDBConn(ctx, serverID, connID, in.DB, func(conn *redis.Conn, cfg store.DBConnConfig) error {
		if cfg.ReadOnly {
			return &ReadOnlyError{Message: readOnlyMutationMsg}
		}

		action := strings.ToLower(strings.TrimSpace(in.Action))
		switch dataType {
		case "string":
			if in.KeepTTL {
				if err := conn.Set(ctx, in.Key, in.Value, redis.KeepTTL).Err(); err != nil {
					if strings.Contains(strings.ToLower(err.Error()), "syntax") {
						// 兼容 Redis 4/5（不支持 SET KEEPTTL）：读取 PTTL 后回写。
						pttlMs, _ := conn.Do(ctx, "PTTL", in.Key).Int64()
						if sErr := conn.Set(ctx, in.Key, in.Value, 0).Err(); sErr != nil {
							return sErr
						}
						if pttlMs > 0 {
							return conn.PExpire(ctx, in.Key, time.Duration(pttlMs)*time.Millisecond).Err()
						}
						return nil
					}
					return err
				}
				return nil
			}
			var ttl time.Duration
			if in.TTLSec > 0 {
				ttl = time.Duration(in.TTLSec) * time.Second
			}
			return conn.Set(ctx, in.Key, in.Value, ttl).Err()

		case "hash":
			switch action {
			case "remove", "delete", "hdel":
				if in.Field == "" {
					return &BadInputError{Message: "Hash 字段名不能为空"}
				}
				return conn.HDel(ctx, in.Key, in.Field).Err()
			default:
				if in.Field == "" {
					return &BadInputError{Message: "Hash 字段名不能为空"}
				}
				if err := conn.HSet(ctx, in.Key, in.Field, in.Value).Err(); err != nil {
					return err
				}
				if in.OldField != "" && in.OldField != in.Field {
					if err := conn.HDel(ctx, in.Key, in.OldField).Err(); err != nil {
						return err
					}
				}
				if in.TTLSec > 0 {
					return conn.Expire(ctx, in.Key, time.Duration(in.TTLSec)*time.Second).Err()
				}
				return nil
			}

		case "list":
			switch action {
			case "remove", "delete", "lrem":
				if in.Index != nil {
					sentinel := fmt.Sprintf("__devdeck_list_del_%d__", time.Now().UnixNano())
					pipe := conn.TxPipeline()
					lsetCmd := pipe.LSet(ctx, in.Key, *in.Index, sentinel)
					lremCmd := pipe.LRem(ctx, in.Key, 1, sentinel)
					if _, err := pipe.Exec(ctx); err != nil {
						if lsetCmd.Err() != nil {
							return lsetCmd.Err()
						}
						if lremCmd.Err() != nil {
							return lremCmd.Err()
						}
						return err
					}
					return nil
				}
				cnt := in.Count
				if cnt == 0 {
					cnt = 1
				}
				return conn.LRem(ctx, in.Key, cnt, in.Value).Err()
			case "update", "lset":
				if in.Index == nil {
					return &BadInputError{Message: "修改 List 元素时必须提供 index 索引"}
				}
				return conn.LSet(ctx, in.Key, *in.Index, in.Value).Err()
			default:
				if strings.EqualFold(strings.TrimSpace(in.PushSide), "left") || action == "lpush" {
					if err := conn.LPush(ctx, in.Key, in.Value).Err(); err != nil {
						return err
					}
				} else {
					if err := conn.RPush(ctx, in.Key, in.Value).Err(); err != nil {
						return err
					}
				}
				if in.TTLSec > 0 {
					return conn.Expire(ctx, in.Key, time.Duration(in.TTLSec)*time.Second).Err()
				}
				return nil
			}

		case "set":
			member := in.Member
			if member == "" {
				member = in.Value
			}
			switch action {
			case "remove", "delete", "srem":
				return conn.SRem(ctx, in.Key, member).Err()
			default:
				if err := conn.SAdd(ctx, in.Key, member).Err(); err != nil {
					return err
				}
				oldMem := in.OldField
				if oldMem != "" && oldMem != member {
					if err := conn.SRem(ctx, in.Key, oldMem).Err(); err != nil {
						return err
					}
				}
				if in.TTLSec > 0 {
					return conn.Expire(ctx, in.Key, time.Duration(in.TTLSec)*time.Second).Err()
				}
				return nil
			}

		case "zset":
			member := in.Member
			if member == "" {
				member = in.Value
			}
			switch action {
			case "remove", "delete", "zrem":
				return conn.ZRem(ctx, in.Key, member).Err()
			default:
				score := 0.0
				if in.Score != nil {
					score = *in.Score
				}
				if math.IsNaN(score) || math.IsInf(score, 0) {
					return &BadInputError{Message: "ZSet 分值必须为有效有限数值"}
				}
				if err := conn.ZAdd(ctx, in.Key, redis.Z{Score: score, Member: member}).Err(); err != nil {
					return err
				}
				oldMem := in.OldField
				if oldMem != "" && oldMem != member {
					if err := conn.ZRem(ctx, in.Key, oldMem).Err(); err != nil {
						return err
					}
				}
				if in.TTLSec > 0 {
					return conn.Expire(ctx, in.Key, time.Duration(in.TTLSec)*time.Second).Err()
				}
				return nil
			}
		}
		return nil
	})
}

// UpdateTTL 修改 Key 的过期时间（ttlSec > 0 设置 EXPIRE，ttlSec < 0 执行 PERSIST，ttlSec == 0 拒绝）。
func (pm *PoolManager) UpdateTTL(ctx context.Context, serverID, connID string, in RedisTTLInput) error {
	if err := validateRedisDB(in.DB); err != nil {
		return err
	}
	if in.Key == "" {
		return &BadInputError{Code: "empty_key", Message: "Key 名称不能为空"}
	}
	if in.TTLSec == 0 {
		return &BadInputError{Code: "invalid_ttl", Message: "过期时间不能为 0（请填写正整数秒，或 -1 表示永不过期）"}
	}
	return pm.withDBConn(ctx, serverID, connID, in.DB, func(conn *redis.Conn, cfg store.DBConnConfig) error {
		if cfg.ReadOnly {
			return &ReadOnlyError{Message: readOnlyMutationMsg}
		}
		exists, err := conn.Exists(ctx, in.Key).Result()
		if err != nil {
			return err
		}
		if exists == 0 {
			return &NotFoundError{Message: "目标 Key 不存在或已过期"}
		}
		if in.TTLSec < 0 {
			return conn.Persist(ctx, in.Key).Err()
		}
		ok, err := conn.Expire(ctx, in.Key, time.Duration(in.TTLSec)*time.Second).Result()
		if err != nil {
			return err
		}
		if !ok {
			return &NotFoundError{Message: "目标 Key 不存在或已过期"}
		}
		return nil
	})
}

// RenameKey 使用 RENAMENX 安全重命名 Key，目标名称已存在时拒绝覆盖。
func (pm *PoolManager) RenameKey(ctx context.Context, serverID, connID string, in RedisRenameInput) error {
	if err := validateRedisDB(in.DB); err != nil {
		return err
	}
	if in.OldKey == "" || in.NewKey == "" {
		return &BadInputError{Code: "empty_key", Message: "原 Key 名称与新 Key 名称均不能为空"}
	}
	return pm.withDBConn(ctx, serverID, connID, in.DB, func(conn *redis.Conn, cfg store.DBConnConfig) error {
		if cfg.ReadOnly {
			return &ReadOnlyError{Message: readOnlyMutationMsg}
		}
		if in.OldKey == in.NewKey {
			return nil
		}
		ok, err := conn.RenameNX(ctx, in.OldKey, in.NewKey).Result()
		if err != nil {
			if strings.Contains(strings.ToLower(err.Error()), "no such key") {
				return &NotFoundError{Message: "原 Key 不存在或已过期"}
			}
			return err
		}
		if !ok {
			return &BadInputError{Code: "key_exists", Message: "目标 Key 名称已存在，已取消重命名以防覆盖"}
		}
		return nil
	})
}

// DeleteKeys 批量删除 Key（最多 200 个），优先使用非阻塞 UNLINK，旧版 Redis 不支持时自动回退至 DEL。
func (pm *PoolManager) DeleteKeys(ctx context.Context, serverID, connID string, in RedisDeleteInput) (RedisDeleteResult, error) {
	if err := validateRedisDB(in.DB); err != nil {
		return RedisDeleteResult{}, err
	}
	if len(in.Keys) == 0 || len(in.Keys) > maxBatchDeleteKeys {
		return RedisDeleteResult{}, &BadInputError{
			Code:    "invalid_keys",
			Message: fmt.Sprintf("批量删除 Key 数量须在 1-%d 之间", maxBatchDeleteKeys),
		}
	}
	for _, k := range in.Keys {
		if k == "" {
			return RedisDeleteResult{}, &BadInputError{Code: "empty_key", Message: "删除列表中包含空 Key 名称"}
		}
	}

	var deleted int64
	err := pm.withDBConn(ctx, serverID, connID, in.DB, func(conn *redis.Conn, cfg store.DBConnConfig) error {
		if cfg.ReadOnly {
			return &ReadOnlyError{Message: readOnlyMutationMsg}
		}
		n, uErr := conn.Unlink(ctx, in.Keys...).Result()
		if uErr != nil && isUnknownCommandErr(uErr, "unlink") {
			n, uErr = conn.Del(ctx, in.Keys...).Result()
		}
		if uErr != nil {
			return uErr
		}
		deleted = n
		return nil
	})
	if err != nil {
		return RedisDeleteResult{}, err
	}
	return RedisDeleteResult{Deleted: deleted}, nil
}

func isUnknownCommandErr(err error, cmd string) bool {
	if err == nil {
		return false
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "unknown command") && strings.Contains(low, strings.ToLower(cmd))
}
