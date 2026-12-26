package api

import (
	"regexp"
	"strings"
)

var jumpHostPrefixRE = regexp.MustCompile(`^((?:连接|重连)跳板机\s*\([^)]+\)\s*失败)\s*[:：]\s*(.*)$`)

func friendlyError(err error) string {
	if err == nil {
		return ""
	}
	return friendlyErrorMessage(err.Error())
}

// friendlyErrorMessage 将底层 Go / Win32 / SSH / SFTP / MySQL / Redis / JSON 原始英文报错转换为精炼、可操作的中文提示，
// 同时完整保留已有的业务中文提示以及前端识别 SSH 指纹变更所需的标记子串（SSH 主机指纹发生变化 / known_hosts）。
func friendlyErrorMessage(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "操作失败，请稍后重试"
	}

	// 1. 严格保留前端 isHostKeyMismatchError / extractHostKeyMismatchAddr 依赖的指纹与作用域地址标记。
	if strings.Contains(s, "SSH 主机指纹发生变化") {
		return s
	}
	lower := strings.ToLower(s)
	if strings.Contains(lower, "knownhosts: key mismatch") ||
		strings.Contains(lower, "host key mismatch") ||
		(strings.Contains(lower, "known_hosts") && strings.Contains(lower, "mismatch")) {
		return "SSH 主机指纹发生变化 (known_hosts 指纹校验不匹配)，请确认服务器安全后重置主机指纹"
	}
	if strings.Contains(s, "known_hosts") {
		return s
	}

	// 提取可选的中文跳板机上下文前缀，例如 "连接跳板机 (10.0.0.1:22) 失败: dial tcp ..."
	jumpPrefix := ""
	matchBody := s
	if m := jumpHostPrefixRE.FindStringSubmatch(s); len(m) == 3 {
		jumpPrefix = m[1]
		matchBody = strings.TrimSpace(m[2])
		lower = strings.ToLower(matchBody)
	}
	withPrefix := func(translated string) string {
		if jumpPrefix != "" {
			return jumpPrefix + "：" + translated
		}
		return translated
	}

	// 2. 本机 Windows 命名管道 / 远端 Docker Unix Socket 典型错误
	if strings.Contains(lower, "docker_engine") {
		if strings.Contains(lower, "access is denied") || strings.Contains(lower, "permission denied") {
			return "无权访问本机 Docker 引擎管道，请检查当前用户权限或重启 Docker Desktop"
		}
		return "本机 Docker 引擎未运行，请先启动 Docker Desktop"
	}
	if strings.Contains(lower, "docker.sock") {
		if strings.Contains(lower, "permission denied") || strings.Contains(lower, "access is denied") {
			return "当前 SSH 用户无权访问 Docker 套接字（docker.sock），请将用户加入 docker 组或使用 root 账号"
		}
		if strings.Contains(lower, "no such file") || strings.Contains(lower, "connection refused") {
			return "未检测到远端 Docker 套接字（docker.sock），请确认目标主机已安装并启动 Docker 服务"
		}
	}

	// 3. JSON 请求体反序列化与语法错误
	if strings.Contains(lower, "json: cannot unmarshal") {
		return "请求参数字段类型不匹配，请检查输入格式"
	}
	if strings.HasPrefix(s, "请求参数格式错误:") &&
		(strings.Contains(lower, "invalid character") ||
			strings.Contains(lower, "unexpected eof") ||
			strings.Contains(lower, "unexpected end of json")) {
		return "请求参数 JSON 格式无效，请检查输入内容"
	}

	// 4. MySQL / Redis 常见错误翻译
	switch {
	case strings.Contains(lower, "error 1045"):
		return "数据库认证失败（Error 1045）：用户名或密码不正确，或该账号无权从当前来源主机访问"
	case strings.Contains(lower, "error 1044"):
		return "数据库权限不足（Error 1044）：当前账号无权访问目标数据库"
	case strings.Contains(lower, "error 1142"):
		return "数据库权限不足（Error 1142）：当前账号缺少执行该 SQL 操作的权限"
	case strings.Contains(lower, "error 1049"):
		return "指定的数据库不存在（Error 1049），请核对数据库名称"
	case strings.Contains(lower, "error 1146"):
		return "目标数据表不存在（Error 1146），请刷新表列表或检查表名拼写"
	case strings.Contains(lower, "error 1054"):
		return "SQL 引用了不存在的字段列（Error 1054），请检查列名拼写"
	case strings.Contains(lower, "error 1064"):
		return "SQL 语法错误（Error 1064），请检查 SQL 关键字、引号或语句结构"
	case strings.Contains(lower, "error 1062"):
		return "存在重复的主键或唯一索引值（Error 1062），无法写入重复记录"
	case strings.Contains(lower, "error 1451"), strings.Contains(lower, "error 1452"):
		return "外键约束冲突（Error 1451/1452），请先处理关联表的引用数据"
	case strings.Contains(lower, "error 1205"):
		return "数据库锁等待超时（Error 1205），请检查是否存在未提交的长事务阻塞"
	case strings.Contains(lower, "error 1213"):
		return "数据库检测到死锁并已回滚事务（Error 1213），请稍后重试"
	case strings.Contains(lower, "error 1040"):
		return "数据库连接数已达上限（Error 1040），请稍后重试或调大 max_connections"
	case strings.Contains(lower, "driver: bad connection"), strings.Contains(lower, "invalid connection"):
		return "数据库连接已断开，请重试当前操作"
	case strings.Contains(lower, "noauth"):
		return "Redis 需要认证（NOAUTH）：请填写访问密码后重试"
	case strings.Contains(lower, "wrongpass"), strings.Contains(lower, "invalid password"):
		return "Redis 认证失败（WRONGPASS）：用户名或密码不正确"
	case strings.Contains(lower, "noperm"):
		return "Redis 权限不足（NOPERM）：当前 ACL 账号无权执行该命令或访问该 Key"
	case strings.Contains(lower, "wrongtype"):
		return "Redis 数据类型不匹配（WRONGTYPE）：请检查目标 Key 的实际类型"
	case strings.Contains(lower, "readonly you can't write against a read only"):
		return "目标 Redis 为只读从节点（READONLY），无法执行写操作"
	case strings.Contains(lower, "oom command not allowed"):
		return "Redis 内存已达上限（OOM），当前拒绝写入命令"
	case strings.Contains(lower, "first record does not look like a tls handshake"):
		return "Redis 服务端未启用 TLS，请在连接配置中关闭 TLS 后重试"
	}

	// 5. SSH 握手、认证、并发通道上限与私钥错误
	switch {
	case strings.Contains(lower, "administratively prohibited"),
		strings.Contains(lower, "channel open failed"),
		strings.Contains(lower, "maxsessions"),
		strings.Contains(lower, "resource shortage"),
		(strings.Contains(lower, "open failed") && strings.Contains(lower, "ssh")):
		return withPrefix("远端 SSH 并发通道数已达上限（MaxSessions），请暂停部分实时日志流或关闭后台自动刷新后重试")
	case strings.Contains(lower, "unable to authenticate"),
		strings.Contains(lower, "no supported methods remain"),
		strings.Contains(lower, "permission denied (publickey"):
		return withPrefix("SSH 认证失败，请检查用户名、密码或私钥是否正确")
	case strings.Contains(lower, "cannot decode encrypted private keys"),
		strings.Contains(lower, "decryption password incorrect"),
		(strings.Contains(lower, "passphrase") && strings.Contains(lower, "private key")):
		return withPrefix("SSH 私钥口令错误或缺少口令，请检查私钥口令（Passphrase）")
	case strings.Contains(lower, "ssh: no key found"):
		return withPrefix("未识别到有效的 SSH 私钥，请粘贴完整的 PEM 或 OpenSSH 私钥内容")
	case strings.Contains(lower, "ssh: handshake failed"):
		return withPrefix("SSH 握手失败，请确认目标端口运行着 SSH 服务且未被防火墙拦截")
	}

	// 6. 磁盘空间与文件系统错误
	switch {
	case strings.Contains(lower, "no space left on device"),
		strings.Contains(lower, "enospc"),
		strings.Contains(lower, "not enough space on the disk"):
		return "磁盘空间不足，请清理磁盘后重试"
	case strings.Contains(lower, "read-only file system"), strings.Contains(lower, "erofs"):
		return "目标文件系统处于只读状态，无法写入或修改"
	case strings.Contains(lower, "being used by another process"), strings.Contains(lower, "sharing violation"):
		return "目标文件正被其他进程占用，请稍后重试"
	case strings.Contains(lower, "database is locked"), strings.Contains(lower, "sqlite_busy"):
		return "本地数据库正忙，请稍后重试"
	}

	// 7. 网络连接、超时与传输中断错误
	switch {
	case strings.Contains(lower, "connectex: no connection could be made"),
		strings.Contains(lower, "actively refused"),
		strings.Contains(lower, "connection refused"):
		return withPrefix("连接被目标主机拒绝，请检查主机地址、端口号及目标服务是否已启动")
	case strings.Contains(lower, "i/o timeout"),
		strings.Contains(lower, "context deadline exceeded"),
		strings.Contains(lower, "did not properly respond after a period of time"),
		strings.Contains(lower, "connection timed out"),
		strings.Contains(lower, "etimedout"):
		return withPrefix("网络连接或响应超时，请检查主机地址、防火墙/安全组放行策略及网络连通性")
	case strings.Contains(lower, "no such host"),
		strings.Contains(lower, "name or service not known"),
		strings.Contains(lower, "temporary failure in name resolution"),
		strings.Contains(lower, "getaddrinfow"):
		return withPrefix("无法解析主机域名，请检查主机地址拼写或 DNS 配置")
	case strings.Contains(lower, "network is unreachable"),
		strings.Contains(lower, "no route to host"):
		return withPrefix("网络不可达（无法路由到目标主机），请检查网段、VPN 或跳板机配置")
	case strings.Contains(lower, "forcibly closed by the remote host"),
		strings.Contains(lower, "connection reset by peer"),
		strings.Contains(lower, "broken pipe"),
		strings.Contains(lower, "connection lost"),
		strings.Contains(lower, "use of closed network connection"),
		strings.Contains(lower, "unexpected eof"),
		lower == "eof":
		return withPrefix("远程连接意外中断，请检查网络稳定性后重试")
	case strings.Contains(lower, "cannot find the file specified"),
		strings.Contains(lower, "cannot find the path specified"),
		strings.Contains(lower, "no such file or directory"),
		strings.Contains(lower, "ssh_fx_no_such_file"):
		return "目标文件或目录不存在"
	case strings.Contains(lower, "access is denied"),
		strings.Contains(lower, "permission denied"),
		strings.Contains(lower, "operation not permitted"),
		strings.Contains(lower, "ssh_fx_permission_denied"):
		return "权限不足，拒绝执行该操作"
	}

	return s
}
