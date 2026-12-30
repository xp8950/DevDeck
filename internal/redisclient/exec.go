package redisclient

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

const maxExecOutputBytes = 256 * 1024

// RedisExecInput 表示 Redis 命令控制台的单条命令执行请求。
type RedisExecInput struct {
	DB               int    `json:"db"`
	Command          string `json:"command"`
	ConfirmDangerous bool   `json:"confirmDangerous,omitempty"`
}

// RedisExecResult 表示 Redis 命令控制台的格式化返回结果。
type RedisExecResult struct {
	Command    string `json:"command"`
	Output     string `json:"output"`
	OutputType string `json:"outputType"`
	IsReadOnly bool   `json:"isReadOnly"`
	DurationMs int64  `json:"durationMs"`
	Truncated  bool   `json:"truncated,omitempty"`
}

// ExecuteCommand 解析、校验安全分级并执行单条 Redis 命令，输出按 RESP 人类可读格式渲染并限制在 256 KiB 内。
func (pm *PoolManager) ExecuteCommand(ctx context.Context, serverID, connID string, in RedisExecInput) (RedisExecResult, error) {
	if err := validateRedisDB(in.DB); err != nil {
		return RedisExecResult{}, err
	}
	trimmedCmd := strings.TrimSpace(in.Command)
	args, err := ParseCommandLine(trimmedCmd)
	if err != nil {
		return RedisExecResult{}, err
	}
	cls := ClassifyCommand(args)
	if cls.IsBlocked {
		return RedisExecResult{}, &BadInputError{
			Code:    "blocked_cmd",
			Message: cls.BlockReason,
		}
	}

	cfg, cli, releasePool, err := pm.acquireConnAndClientForDB(ctx, serverID, connID, in.DB)
	if err != nil {
		return RedisExecResult{}, err
	}
	defer releasePool()

	if cfg.ReadOnly && !cls.IsReadOnly {
		return RedisExecResult{}, &ReadOnlyError{
			Message: fmt.Sprintf("当前连接处于只读保护模式，已拦截命令 %s；如需执行写入请先解除顶部只读锁", cls.Command),
		}
	}
	if cls.IsDangerous && !in.ConfirmDangerous {
		return RedisExecResult{}, &DangerousCommandError{
			Message: cls.DangerReason,
		}
	}

	var conn *redis.Conn
	if cls.TaintsSession {
		conn = cli.EphemeralConn()
	} else {
		conn = cli.Conn()
	}
	defer func() {
		_ = conn.Close()
	}()

	rawArgs := make([]any, len(args))
	for i, a := range args {
		rawArgs[i] = a
	}

	start := time.Now()
	val, execErr := conn.Do(ctx, rawArgs...).Result()
	durMs := max(0, time.Since(start).Milliseconds())

	if execErr != nil {
		if errors.Is(execErr, redis.Nil) {
			return RedisExecResult{
				Command:    trimmedCmd,
				Output:     "(nil)",
				OutputType: "nil",
				IsReadOnly: cls.IsReadOnly,
				DurationMs: durMs,
			}, nil
		}
		return RedisExecResult{}, execErr
	}

	outText, outType := formatRedisReply(val)
	truncated := false
	if len(outText) > maxExecOutputBytes {
		outText, truncated = truncateStringPreview(outText, maxExecOutputBytes)
		outText += "\n… (输出超过 256 KiB 已截断)"
	}
	return RedisExecResult{
		Command:    trimmedCmd,
		Output:     outText,
		OutputType: outType,
		IsReadOnly: cls.IsReadOnly,
		DurationMs: durMs,
		Truncated:  truncated,
	}, nil
}

func formatRedisReply(val any) (string, string) {
	if val == nil {
		return "(nil)", "nil"
	}
	switch v := val.(type) {
	case string:
		return v, "string"
	case []byte:
		return string(v), "string"
	case int64:
		return strconv.FormatInt(v, 10), "integer"
	case int:
		return strconv.Itoa(v), "integer"
	case uint64:
		return strconv.FormatUint(v, 10), "integer"
	case float64:
		return strconv.FormatFloat(v, 'g', -1, 64), "string"
	case bool:
		if v {
			return "true", "boolean"
		}
		return "false", "boolean"
	case []any:
		if len(v) == 0 {
			return "(empty array)", "array"
		}
		var b strings.Builder
		writeFormattedArray(&b, v, 0)
		return b.String(), "array"
	case map[any]any:
		if len(v) == 0 {
			return "(empty map)", "array"
		}
		var b strings.Builder
		idx := 0
		for k, mv := range v {
			if b.Len() > maxExecOutputBytes+1024 {
				break
			}
			if idx > 0 {
				b.WriteByte('\n')
			}
			ks, _ := formatRedisReply(k)
			vs, _ := formatRedisReply(mv)
			fmt.Fprintf(&b, "%d) %s => %s", idx+1, ks, vs)
			idx++
		}
		return b.String(), "array"
	default:
		return fmt.Sprint(v), "string"
	}
}

func writeFormattedArray(b *strings.Builder, items []any, depth int) {
	indent := strings.Repeat("   ", depth)
	for i, item := range items {
		if b.Len() > maxExecOutputBytes+1024 {
			return
		}
		if i > 0 {
			b.WriteByte('\n')
		}
		switch sub := item.(type) {
		case nil:
			fmt.Fprintf(b, "%s%d) (nil)", indent, i+1)
		case []any:
			if len(sub) == 0 {
				fmt.Fprintf(b, "%s%d) (empty array)", indent, i+1)
			} else {
				fmt.Fprintf(b, "%s%d)\n", indent, i+1)
				writeFormattedArray(b, sub, depth+1)
			}
		case string:
			fmt.Fprintf(b, "%s%d) %q", indent, i+1, sub)
		case []byte:
			fmt.Fprintf(b, "%s%d) %q", indent, i+1, string(sub))
		case int64:
			fmt.Fprintf(b, "%s%d) (integer) %d", indent, i+1, sub)
		case float64:
			fmt.Fprintf(b, "%s%d) %s", indent, i+1, strconv.FormatFloat(sub, 'g', -1, 64))
		default:
			fmt.Fprintf(b, "%s%d) %v", indent, i+1, sub)
		}
	}
}
