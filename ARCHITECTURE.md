# DevDeck 架构速查

本文档面向开发与维护者，概述核心分层、并发限流、本地持久化结构与安全边界。

## 1. 运行时分层

```text
Windows 11 原生无边框 WebView2 外壳 (internal/desktop: Win32 系统托盘驻留与巡检异常通知唤醒桥接 / 最小化挂起渲染 / 异常降级浏览器窗口)
        │  127.0.0.1:<port> (Session Cookie + Origin/Sec-Fetch-Site 校验)
        ▼
内嵌 SPA 与本地 API 网关 (embed.go + internal/api: REST / SSE / WebSocket / /mcp)
        ├── Docker / SFTP / 终端 / 隧道 (internal/docker: 本机 Pipe/Socket 或 SSH 多路复用 + ProxyJump)
        ├── 数据库工作台 (internal/mysqlclient, internal/redisclient: 复用 SSH 隧道 + 只读/高危守卫)
        ├── 工作流与源码锚定 (internal/workflow, internal/logclean, internal/gitops: Drain3 + 四级 Git 版本锚定)
        └── AI 与只读 MCP (internal/ai: Eino 三协议流式 + 10 只读工具 ReAct；internal/mcpserver: 6 只读工具)
```

- **前端全局状态与大表渲染**：顶层 `App` 挂载跨页面 SFTP 传输队列管理器（`useFileTransferManager`），SFTP 大目录与 MySQL 2000 行 SQL 结果集统一采用定高行虚拟滚动（`useVirtualRows`）。

## 2. SSH 连接复用与通道限流

- **单连接多路复用**：每台远端主机维护单一共享 `*ssh.Client`（支持一层 `ProxyServerID` 跳板穿透），承载 Docker Socket 转发、SFTP、交互终端、本地端口转发及 MySQL / Redis 隧道拨号。
- **三级通道优先级**（`internal/docker/ssh_limiter.go`）：针对 OpenSSH 默认 `MaxSessions 10` 限制，按主机维度施行并发信号量与指数退避重试（MySQL / Redis 隧道走 `direct-tcpip` 独立转发通道，不占用 `MaxSessions` 会话槽位）：
  - `High`：交互式 SSH / 容器终端、SFTP 子系统握手与流式打包下载、手动启停或配置写入；
  - `Normal`：用户主动刷新的资源列表与状态查询；
  - `Low`：后台定时采样、多容器实时日志流（自动断线指数退避重连）。
- **精准失效判定**：远端数据库或应用层空闲 `EOF` 仅回收对应连接池连接，不误杀主机共享 SSH 客户端；仅底层 SSH 通道拨号损坏时触发 `InvalidateClientIfBroken`。

## 3. 本地存储（`%AppData%\DevDeck\`）

### 配置与密钥文件（`internal/store` AES-256-GCM 及 TOFU 指纹）

| 文件 | 用途 |
| --- | --- |
| `.key` | 本机随机生成的 32 字节主密钥（`0600`） |
| `servers.json` | SSH 主机与 ProxyJump 配置 |
| `db_connections.json` | MySQL / Redis 连接配置、加密密码与 `readOnly` 开关 |
| `ai.json` | 多供应商模型清单与加密 API Key |
| `mcp.json` | 本机 HTTP `/mcp` 开关与 Bearer Token |
| `known_hosts` | 明文 TOFU SSH 主机指纹库（`internal/docker`） |

### SQLite WAL 数据库（`devdeck.db`，`internal/db`，`v1–v10`）

采用「单写连接（`MaxOpenConns=1`）+ 并发只读连接池」分离架构；`--mcp-stdio` 通过 `OpenReadOnly` 打开（当前只读兼容范围 `v8–v10`）。

| 表名 | 引入版本 | 用途 |
| --- | --- | --- |
| `meta` / `schema_migrations` | v1 | 一次性种子标记与迁移版本记录 |
| `workflows` / `workflow_runs` / `step_runs` | v1 | 工作流 DAG 定义、运行实例与步骤记录 |
| `release_snapshots` | v1, v8 | 只读 Git 快照及 `meta_json` 环境锚定元数据 |
| `error_clusters` / `error_clusters_fts` | v1–v4, v9 | Drain3 脱敏日志聚类、外部内容 FTS5 全文索引与 `(run_id, severity)` 覆盖索引 |
| `ai_analyses` | v3, v7 | 工作流运行/聚类的 AI 诊断报告与 `messages_json` 多轮对话 |
| `terminal_history` | v5 | 按主机隔离的宿主机终端历史（入库前自动拦截含密码/Token 敏感命令） |
| `terminal_snippets` / `file_bookmarks` | v6 | 终端快捷命令片段与 SFTP 置顶目录书签 |
| `db_sql_scripts` / `db_sql_history` | v10 | 按 `(server_id, conn_id)` 隔离的 MySQL 脚本库与执行历史（删连接/删主机级联清理） |

## 4. 只读 AI Agent 与脱敏边界

- **统一脱敏（`internal/logclean/redact.go`）**：日志、容器环境变量、进程启动参数与 Git Diff 均在入库及发往 LLM / MCP 前剥离密码、私钥、Cookie、JWT、Bearer/API Token、连接串凭据及手机号。
- **Eino ReAct 10 只读工具（`internal/ai/tools.go`）**：通过闭包强制锁定当前会话的 `(serverID, workflowID, runID, repoPath, snapshotCommit)`，包含 `list_containers`、`inspect_container`、`get_container_stats`、`fetch_container_logs`、`inspect_host_health`、`get_run_clusters`、`search_history_clusters`、`list_recent_runs_and_snapshots`、`search_repo_code`、`read_repo_file`，不开放任何跨主机访问或写操作。
