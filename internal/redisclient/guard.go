package redisclient

import (
	"fmt"
	"strconv"
	"strings"
)

// CommandClassification 描述一条 Redis 命令的安全分类结果。
type CommandClassification struct {
	Command       string
	Subcommand    string
	IsReadOnly    bool
	IsDangerous   bool
	DangerReason  string
	IsBlocked     bool
	BlockReason   string
	TaintsSession bool
}

var blockedRedisCommands = map[string]struct{}{
	"MONITOR":      {},
	"SUBSCRIBE":    {},
	"PSUBSCRIBE":   {},
	"SSUBSCRIBE":   {},
	"UNSUBSCRIBE":  {},
	"PUNSUBSCRIBE": {},
	"SUNSUBSCRIBE": {},
	"BLPOP":        {},
	"BRPOP":        {},
	"BRPOPLPUSH":   {},
	"BLMOVE":       {},
	"BLMPOP":       {},
	"BZPOPMIN":     {},
	"BZPOPMAX":     {},
	"BZMPOP":       {},
	"WAIT":         {},
	"WAITAOF":      {},
	"SYNC":         {},
	"PSYNC":        {},
}

var readOnlySingleCommands = map[string]struct{}{
	"PING":                 {},
	"ECHO":                 {},
	"GET":                  {},
	"MGET":                 {},
	"STRLEN":               {},
	"GETRANGE":             {},
	"SUBSTR":               {},
	"GETBIT":               {},
	"BITCOUNT":             {},
	"BITPOS":               {},
	"BITFIELD_RO":          {},
	"LCS":                  {},
	"EXISTS":               {},
	"TYPE":                 {},
	"TTL":                  {},
	"PTTL":                 {},
	"EXPIRETIME":           {},
	"PEXPIRETIME":          {},
	"DUMP":                 {},
	"RANDOMKEY":            {},
	"SCAN":                 {},
	"HGET":                 {},
	"HMGET":                {},
	"HGETALL":              {},
	"HKEYS":                {},
	"HVALS":                {},
	"HLEN":                 {},
	"HEXISTS":              {},
	"HSTRLEN":              {},
	"HRANDFIELD":           {},
	"HSCAN":                {},
	"LLEN":                 {},
	"LRANGE":               {},
	"LINDEX":               {},
	"LPOS":                 {},
	"SMEMBERS":             {},
	"SCARD":                {},
	"SISMEMBER":            {},
	"SMISMEMBER":           {},
	"SRANDMEMBER":          {},
	"SINTER":               {},
	"SINTERCARD":           {},
	"SUNION":               {},
	"SDIFF":                {},
	"SSCAN":                {},
	"ZRANGE":               {},
	"ZREVRANGE":            {},
	"ZRANGEBYSCORE":        {},
	"ZREVRANGEBYSCORE":     {},
	"ZRANGEBYLEX":          {},
	"ZREVRANGEBYLEX":       {},
	"ZCARD":                {},
	"ZCOUNT":               {},
	"ZLEXCOUNT":            {},
	"ZSCORE":               {},
	"ZMSCORE":              {},
	"ZRANK":                {},
	"ZREVRANK":             {},
	"ZRANDMEMBER":          {},
	"ZSCAN":                {},
	"PFCOUNT":              {},
	"GEOPOS":               {},
	"GEODIST":              {},
	"GEOHASH":              {},
	"GEOSEARCH":            {},
	"GEORADIUS_RO":         {},
	"GEORADIUSBYMEMBER_RO": {},
	"XLEN":                 {},
	"XRANGE":               {},
	"XREVRANGE":            {},
	"XPENDING":             {},
	"DBSIZE":               {},
	"INFO":                 {},
	"TIME":                 {},
	"ROLE":                 {},
	"LASTSAVE":             {},
	"SELECT":               {},
}

var readOnlySubcommands = map[string]map[string]struct{}{
	"CLIENT": {
		"LIST":     {},
		"ID":       {},
		"GETNAME":  {},
		"INFO":     {},
		"GETREDIR": {},
	},
	"CONFIG": {
		"GET": {},
	},
	"SLOWLOG": {
		"GET": {},
		"LEN": {},
	},
	"MEMORY": {
		"USAGE":        {},
		"STATS":        {},
		"DOCTOR":       {},
		"MALLOC-STATS": {},
	},
	"OBJECT": {
		"ENCODING": {},
		"IDLETIME": {},
		"REFCOUNT": {},
		"FREQ":     {},
		"HELP":     {},
	},
	"CLUSTER": {
		"INFO":            {},
		"NODES":           {},
		"SLOTS":           {},
		"SHARDS":          {},
		"KEYSLOT":         {},
		"COUNTKEYSINSLOT": {},
		"GETKEYSINSLOT":   {},
		"LINKS":           {},
		"MYID":            {},
		"MYSHARDID":       {},
	},
	"ACL": {
		"WHOAMI":  {},
		"LIST":    {},
		"USERS":   {},
		"GETUSER": {},
		"CAT":     {},
	},
	"COMMAND": {
		"COUNT":   {},
		"DOCS":    {},
		"INFO":    {},
		"LIST":    {},
		"GETKEYS": {},
	},
	"LATENCY": {
		"LATEST":  {},
		"HISTORY": {},
		"DOCTOR":  {},
		"GRAPH":   {},
	},
	"PUBSUB": {
		"CHANNELS":      {},
		"NUMSUB":        {},
		"NUMPAT":        {},
		"SHARDCHANNELS": {},
		"SHARDNUMSUB":   {},
	},
	"XINFO": {
		"STREAM":    {},
		"GROUPS":    {},
		"CONSUMERS": {},
	},
	"MODULE": {
		"LIST": {},
	},
	"SCRIPT": {
		"EXISTS": {},
	},
	"FUNCTION": {
		"LIST":  {},
		"STATS": {},
	},
}

var sessionTaintCommands = map[string]struct{}{
	"SELECT":    {},
	"AUTH":      {},
	"HELLO":     {},
	"QUIT":      {},
	"CLIENT":    {},
	"MULTI":     {},
	"EXEC":      {},
	"DISCARD":   {},
	"WATCH":     {},
	"UNWATCH":   {},
	"READONLY":  {},
	"READWRITE": {},
	"SWAPDB":    {},
	"RESET":     {},
}

// ParseCommandLine 按类 Shell 引号规则拆分单条 Redis 命令：
// 支持双引号内 \" / \\ / \n / \r / \t / \xNN 转义与单引号原样字面量；拒绝空命令与未闭合引号。
func ParseCommandLine(input string) ([]string, error) {
	if strings.ContainsRune(input, 0) {
		return nil, &BadInputError{Code: "invalid_command", Message: "命令不能包含空字节"}
	}
	var args []string
	var cur strings.Builder
	hasToken := false

	n := len(input)
	i := 0
	for i < n {
		c := input[i]
		if c == ' ' || c == '\t' || c == '\r' || c == '\n' {
			if hasToken {
				args = append(args, cur.String())
				cur.Reset()
				hasToken = false
			}
			i++
			continue
		}

		if c == '"' {
			hasToken = true
			i++
			closed := false
			for i < n {
				ch := input[i]
				if ch == '"' {
					closed = true
					i++
					break
				}
				if ch == '\\' {
					if i+1 >= n {
						return nil, &BadInputError{Code: "invalid_command", Message: "命令中存在未闭合的双引号"}
					}
					next := input[i+1]
					switch next {
					case '"', '\\':
						cur.WriteByte(next)
						i += 2
					case 'n':
						cur.WriteByte('\n')
						i += 2
					case 'r':
						cur.WriteByte('\r')
						i += 2
					case 't':
						cur.WriteByte('\t')
						i += 2
					case 'x':
						if i+3 < n {
							if v, err := strconv.ParseUint(input[i+2:i+4], 16, 8); err == nil {
								cur.WriteByte(byte(v))
								i += 4
								continue
							}
						}
						cur.WriteByte(next)
						i += 2
					default:
						cur.WriteByte(next)
						i += 2
					}
					continue
				}
				cur.WriteByte(ch)
				i++
			}
			if !closed {
				return nil, &BadInputError{Code: "invalid_command", Message: "命令中存在未闭合的双引号"}
			}
			continue
		}

		if c == '\'' {
			hasToken = true
			i++
			closed := false
			for i < n {
				if input[i] == '\'' {
					closed = true
					i++
					break
				}
				cur.WriteByte(input[i])
				i++
			}
			if !closed {
				return nil, &BadInputError{Code: "invalid_command", Message: "命令中存在未闭合的单引号"}
			}
			continue
		}

		hasToken = true
		cur.WriteByte(c)
		i++
	}
	if hasToken {
		args = append(args, cur.String())
	}
	if len(args) == 0 {
		return nil, &BadInputError{Code: "empty_command", Message: "请输入 Redis 命令"}
	}
	return args, nil
}

// ClassifyCommand 对拆分后的 Redis 命令参数执行只读白名单、高危操作、阻塞流式拦截及会话污染分类。
func ClassifyCommand(args []string) CommandClassification {
	if len(args) == 0 {
		return CommandClassification{}
	}
	cmd := strings.ToUpper(strings.TrimSpace(args[0]))
	sub := ""
	if len(args) >= 2 {
		sub = strings.ToUpper(strings.TrimSpace(args[1]))
	}
	cls := CommandClassification{
		Command:    cmd,
		Subcommand: sub,
	}

	if _, tainted := sessionTaintCommands[cmd]; tainted {
		cls.TaintsSession = true
	}

	if _, blocked := blockedRedisCommands[cmd]; blocked {
		cls.IsBlocked = true
		cls.BlockReason = fmt.Sprintf("命令 %s 属于阻塞或订阅流式命令，不支持在单次请求响应控制台中执行", cmd)
		return cls
	}
	if cmd == "XREAD" || cmd == "XREADGROUP" {
		for _, tok := range args[1:] {
			if strings.EqualFold(tok, "BLOCK") {
				cls.IsBlocked = true
				if cmd == "XREAD" {
					cls.BlockReason = "XREAD BLOCK 属于阻塞型流读取命令，控制台已禁止以防连接卡死"
				} else {
					cls.BlockReason = fmt.Sprintf("命令 %s 携带 BLOCK 阻塞参数，不支持在单次请求响应控制台中执行", cmd)
				}
				return cls
			}
		}
		if cmd == "XREAD" {
			cls.IsReadOnly = true
			return cls
		}
	}

	// Dangerous checks (always non-readonly).
	switch cmd {
	case "FLUSHDB":
		cls.IsDangerous = true
		cls.DangerReason = "FLUSHDB 将清空当前逻辑库中的全部数据，不可撤销"
		return cls
	case "FLUSHALL":
		cls.IsDangerous = true
		cls.DangerReason = "FLUSHALL 将清空整个 Redis 实例所有逻辑库的全部数据，不可撤销"
		return cls
	case "SHUTDOWN":
		cls.IsDangerous = true
		cls.DangerReason = "SHUTDOWN 将直接关闭远端 Redis 服务进程"
		return cls
	case "DEBUG":
		cls.IsDangerous = true
		cls.DangerReason = "DEBUG 命令可能导致 Redis 主线程阻塞或服务异常退出"
		return cls
	case "SLAVEOF", "REPLICAOF":
		cls.IsDangerous = true
		cls.DangerReason = fmt.Sprintf("%s 将修改主从复制拓扑并可能清空当前节点数据", cmd)
		return cls
	case "FAILOVER":
		cls.IsDangerous = true
		cls.DangerReason = "FAILOVER 将触发主从角色切换"
		return cls
	case "SWAPDB":
		cls.IsDangerous = true
		cls.DangerReason = "SWAPDB 将原子交换两个逻辑库的全部数据"
		return cls
	case "MIGRATE":
		cls.IsDangerous = true
		cls.DangerReason = "MIGRATE 会迁移并可能删除源实例 Key"
		return cls
	case "SAVE":
		cls.IsDangerous = true
		cls.DangerReason = "SAVE 会同步落盘 RDB 并阻塞 Redis 主线程"
		return cls
	case "BGSAVE", "BGREWRITEAOF":
		cls.IsDangerous = true
		cls.DangerReason = fmt.Sprintf("%s 会触发后台持久化 fork 与高磁盘 I/O 开销", cmd)
		return cls
	case "KEYS":
		cls.IsDangerous = true
		cls.DangerReason = "KEYS 命令会全库扫描并阻塞 Redis 主线程，建议使用左侧 SCAN 过滤"
		return cls
	case "EVAL", "EVALSHA", "EVAL_RO", "EVALSHA_RO", "FCALL", "FCALL_RO":
		cls.IsDangerous = true
		cls.DangerReason = fmt.Sprintf("%s 脚本/函数命令可能执行任意逻辑或长时间阻塞主线程", cmd)
		return cls
	case "SCRIPT":
		if _, ok := readOnlySubcommands["SCRIPT"][sub]; ok {
			cls.IsReadOnly = true
			return cls
		}
		cls.IsDangerous = true
		cls.DangerReason = "SCRIPT 脚本管理命令会修改服务端脚本缓存或执行高开销操作"
		return cls
	case "FUNCTION":
		if _, ok := readOnlySubcommands["FUNCTION"][sub]; ok {
			cls.IsReadOnly = true
			return cls
		}
		cls.IsDangerous = true
		cls.DangerReason = "FUNCTION 函数管理命令会修改或清空服务端函数库"
		return cls
	case "MODULE":
		if _, ok := readOnlySubcommands["MODULE"][sub]; ok {
			cls.IsReadOnly = true
			return cls
		}
		cls.IsDangerous = true
		cls.DangerReason = "MODULE 命令会动态修改服务端扩展模块状态"
		return cls
	case "ACL":
		if _, ok := readOnlySubcommands["ACL"][sub]; ok {
			cls.IsReadOnly = true
			return cls
		}
		cls.IsDangerous = true
		cls.DangerReason = "ACL 管理命令会修改认证用户或权限策略"
		return cls
	case "CONFIG":
		if sub == "GET" {
			cls.IsReadOnly = true
			return cls
		}
		cls.IsDangerous = true
		cls.DangerReason = "CONFIG 变更命令会修改运行时服务端配置"
		return cls
	case "CLUSTER":
		if _, ok := readOnlySubcommands["CLUSTER"][sub]; ok {
			cls.IsReadOnly = true
			return cls
		}
		cls.IsDangerous = true
		cls.DangerReason = "CLUSTER 管理命令会修改集群槽位或节点拓扑"
		return cls
	case "CLIENT":
		if _, ok := readOnlySubcommands["CLIENT"][sub]; ok {
			cls.IsReadOnly = true
			return cls
		}
		if sub == "KILL" || sub == "PAUSE" {
			cls.IsDangerous = true
			cls.DangerReason = fmt.Sprintf("CLIENT %s 会断开或挂起其他客户端连接", sub)
		}
		return cls
	}

	if _, ok := readOnlySingleCommands[cmd]; ok {
		cls.IsReadOnly = true
		return cls
	}
	if subs, ok := readOnlySubcommands[cmd]; ok {
		if _, subOK := subs[sub]; subOK {
			cls.IsReadOnly = true
		}
		return cls
	}
	return cls
}
