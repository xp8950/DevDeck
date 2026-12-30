# 安全说明

## 支持版本

当前维护版本：`0.2.x`（参见根目录 [VERSION](VERSION)）。

## 安全边界

- **仅限本机回环**：DevDeck 面向个人 Windows 桌面环境，HTTP / WebSocket 服务仅允许绑定本机回环地址（`127.0.0.1` / `localhost` / `::1`），并校验会话 Cookie、`RemoteAddr`、`Origin`、`Host` 与 `Sec-Fetch-Site`。
- **凭据本地加密**：SSH 密码 / 私钥口令、MySQL / Redis 连接密码与 AI API Key 统一以 AES-256-GCM 加密保存在 `%AppData%\DevDeck\`。请勿将该目录或其中的 `.key`、`servers.json`、`db_connections.json`、`ai.json`、`mcp.json`、`devdeck.db` 提交到代码仓库或分享给他人。
- **数据库与命令防护**：数据库连接默认开启只读保护锁（`readOnly: true`）；读写模式下对高危 SQL（无 `WHERE` 的 `UPDATE`/`DELETE`、`DROP`/`TRUNCATE`/`ALTER`）及高危/阻塞 Redis 命令实施拦截与二次确认。
- **只读 AI 与 MCP**：内置 Eino ReAct 排障 Agent（10 工具）与 MCP 服务（Stdio 及本机 `/mcp`，6 工具）保持严格只读，且所有日志、环境变量与快照摘要均经脱敏处理。

## 报告安全漏洞

如发现安全问题（凭据泄露、鉴权绕过、命令注入或路径穿越等）：

- **请勿**在公开 Issue 中贴出可利用细节或真实密钥。
- 请通过仓库 [Security Advisories](https://github.com/xp8950/DevDeck/security/advisories) 的「Report a vulnerability」私密通道提交复现步骤与影响范围。
