<div align="center">

<img src="assets/icon-128.png" width="88" height="88" alt="DevDeck Logo" />

# DevDeck

**轻量、免 Agent、运行在 Windows 本地的开发者远程服务与容器排查工作台**

<p>
  <a href="https://github.com/xp8950/DevDeck/blob/main/VERSION"><img src="https://img.shields.io/badge/version-0.2.4-2563EB?style=flat-square" alt="Version" /></a>
  <img src="https://img.shields.io/badge/Go-1.26.3-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go" />
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=0F172A" alt="React 19" />
  <img src="https://img.shields.io/badge/platform-Windows%20x64-0078D6?style=flat-square&logo=windows&logoColor=white" alt="Windows x64" />
  <a href="https://github.com/xp8950/DevDeck/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-16A34A?style=flat-square" alt="MIT License" /></a>
  <a href="https://github.com/xp8950/DevDeck/issues"><img src="https://img.shields.io/github/issues/xp8950/DevDeck?style=flat-square&color=F59E0B" alt="Issues" /></a>
</p>

<p>
  <a href="#项目简介">项目简介</a> ·
  <a href="#核心功能">核心功能</a> ·
  <a href="#安全与隐私设计">安全设计</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#命令行参数">命令行参数</a> ·
  <a href="#ai-解读与只读-mcp">AI 与 MCP</a> ·
  <a href="#参与贡献">参与贡献</a>
</p>

</div>

---

## 项目简介

**DevDeck** 是一款面向日常开发与线上排障的 Windows 本地桌面工作台，基于 **Go + React 19 + TypeScript + Tailwind CSS v4 + xterm.js + SQLite (WAL / FTS5)** 构建。

日常排查远程 Linux 服务器上的 Docker 服务时，往往需要在 SSH 终端、容器日志、SFTP 客户端、Git 记录和 AI 工具之间频繁切换。DevDeck 将这些能力收拢到一个轻量的单文件桌面程序中：

- **目标服务器零安装**：通过标准 SSH（支持 **SSH 跳板机 / ProxyJump** 穿透内网 VPC）直连远端 `/var/run/docker.sock`（自动回退 `docker system dial-stdio`），无需在服务器部署 Agent 或开放额外端口。
- **开箱即用的桌面体验**：前端通过 `//go:embed` 内嵌进无黑框 GUI 二进制 `devdeck.exe`，默认运行于 Windows 11 原生无边框 WebView2 桌面窗口（自动回退浏览器应用窗口），支持**系统托盘后台驻留**、单实例唤醒、三档界面特效与交互桌宠，并提供中文 Inno Setup 安装向导。
- **先脱敏、再聚类、再分析**：内置日志噪声过滤、敏感信息脱敏、堆栈折叠与 Drain3 模板聚类，可联动只读 Git 快照进行变化对比，再交给多供应商 AI 或只读 MCP 客户端诊断。

---

## 核心功能

| 模块 | 能力说明 |
| --- | --- |
| **总览仪表盘** | 展示远程 Linux 宿主机 **实时 CPU / Load / 内存 / Swap / 磁盘分区 / 运行时长**、**Top 高占进程与监听端口速查抽屉**（自动关联所属容器、脱敏启动参数、一键转发端口）、核心资源计数、Compose 编排概览、镜像体积分布与一键清理入口。 |
| **容器管理** | 支持 **SSH 跳板机（ProxyJump）** 与主机连接配置一键克隆；异常容器置顶、**静默定时自动刷新（关 / 10s / 30s）**、批量启停 / 重启 / 删除（危险操作支持长按确认）、可视化新建容器、资源曲线、环境变量自动脱敏，以及**一键 SSH 本地端口转发**（将远端未公开内网/容器端口映射至本机 `127.0.0.1`）。 |
| **实时日志与聚合墙** | 单容器日志支持关键词 / 正则过滤与高亮、堆栈跟随、错误跳转、暂停 / 下载，以及**容器实时日志直连 AI 流式诊断面板**；多容器日志墙支持最多 **12 个容器** 同屏聚合、**按 Compose 编排栈一键快速筛选**、无时间戳异常堆栈自动归并、一键导出 `.log`、仅看报错与隐藏调试。 |
| **容器与宿主机终端** | 容器内交互终端与底部常驻宿主机多标签 SSH 终端抽屉（``Ctrl+` ``，浏览文件目录时支持一键 `cd 当前目录`），内置 **终端内 `Ctrl+F` 搜索高亮**、**自定义快捷命令片段库**及 **32px 非遮挡补全底栏**（历史命令、SFTP 路径、常用命令补全；密码提示与全屏 TUI 下自动静默）。 |
| **编排 / 镜像 / 数据卷 / 网络** | Compose 项目**在线读取/编辑 YAML、拉取最新镜像更新（`pull + up -d`）、一键下线（`down`）与工作目录/按栈日志联动**；镜像拉取、多标签未使用镜像强制移除与悬空清理；数据卷挂载点一键跳文件页浏览与匿名卷清理；自定义网络创建与管理。 |
| **SFTP 文件管理** | 远程目录浏览（**大目录虚拟滚动**）、**按主机置顶常用目录书签**、**可视化权限编辑器（八进制 + rwx 勾选）**、**本机文件与文件夹混合多选上传**（统一视图自由混选多个文件与文件夹，兼容资源管理器拖拽上传，4 并发流式直传与冲突处理）、**顶栏跨页面后台文件传输胶囊**、**文件夹 / 多选流式 `.tar.gz` 打包下载**（远端零临时文件残留）、**`.zip / .tar.gz / .tgz / .tar` 行内一键安全解压**、**多选原地打包备份**、在线文本编辑（自动 `.bak` 备份）及大目录递归删除。 |
| **MySQL / Redis 数据库** | 复用 SSH / **ProxyJump 跳板机** 隧道免公网暴露直连远端或容器内 MySQL 与 Redis；支持 **Docker 容器自动识别与免密直连**、默认**只读安全锁**；**MySQL** 支持表数据分页 / 排序 / `WHERE` 过滤 / 行内编辑与 **SQL 预览提交**、JSON 格式化抽屉、表结构 / DDL 检视、多语句 SQL 控制台（**2000 行结果集虚拟滚动**、自动补全、**持久化 SQL 脚本库 `Ctrl+S`、持久化执行历史、`.sql` 导入/导出**、高危 SQL 拦截、**AI SQL 助手**）及 `CSV / JSON / SQL` 流式导出；**Redis** 支持实例状态与 `db0-db15` 概览、有界 `SCAN` 浏览、五类键值编辑及安全分级命令控制台。 |
| **工作流与日志聚类** | 可视化配置采集行数（默认 10000 行，流式跳过 DEBUG 预过滤）、`自上次运行` 增量时间窗、噪声正则、**只读后台定时自动巡检**与**定时巡检异常/激增系统托盘通知**；支持 **Git 运行环境四级锚定**（分支 / 镜像时间回溯与环境错位告警）、快照按变更去重与 Worktree 隔离、Logback 脱敏、Drain3 聚类、`新增 / 持续 / 已恢复 / 激增` 筛选、**堆栈只读源码预览与本地 IDE 一键跳转**及 FTS5 跨历史检索。 |
| **AI 对话与只读 MCP** | 基于字节跳动 **CloudWeGo Eino** 构建统一多供应商模型底座（OpenAI / Anthropic / Gemini 三协议 **SSE 流式输出 + 随时停止生成**）与 **10 工具严格只读 ReAct 排障 Agent**（按需核查容器状态、实时指标、最新脱敏日志、宿主机健康度、报错聚类、Git 快照及**锚定版本源码检索/读取**，不支持工具调用的模型自动降级）；内置严格只读 MCP 服务（Stdio 与本机 HTTP `/mcp`）。 |

### 常用快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl+K` | 打开全局命令面板（跳转模块、主机、容器与设置） |
| ``Ctrl+` `` | 打开 / 收起底部宿主机 SSH 终端抽屉 |
| `Ctrl+F` | 在宿主机或容器终端内打开输出搜索条（支持大小写与正则） |
| `/` | 在容器页快速聚焦搜索框 |
| `1` / `2` / `3` | 切换容器详情标签（实时日志 / 容器终端 / 概览与配置） |
| `P` | 在实时日志面板暂停 / 继续日志流 |
| `Ctrl+Enter` | 在 SQL 控制台执行全文或选中 SQL 语句 |
| `Ctrl+S` | 在 SQL 控制台保存脚本，或在远程文件编辑器中保存文件 |

---

## 安全与隐私设计

- **本地凭据加密**：SSH 密码 / 私钥 / 口令、MySQL / Redis 数据库连接密码（`db_connections.json`）与 AI API Key 统一使用 **AES-256-GCM** 加密存储于 `%AppData%\DevDeck\`（请勿在共享环境中将 `--data-dir` 指向公共目录）；数据库连接默认开启**只读安全锁**，并对无 `WHERE` 的 `UPDATE` / `DELETE`、`DROP` / `TRUNCATE` / `ALTER` 以及 `FLUSHDB` / `FLUSHALL` / `SHUTDOWN` 等高危 SQL / Redis 命令实施二次拦截确认。
- **SSH 主机指纹校验**：默认启用本地持久化 TOFU `known_hosts` 指纹校验，发现远端指纹变化时主动阻断连接，并在二次确认后支持一键重置重装服务器指纹。
- **仅限本机回环访问**：HTTP / WebSocket 默认仅绑定 `127.0.0.1:18900`（端口占用时自动随机分配空闲端口），配合 `RemoteAddr` 回环校验、随机会话 Cookie 及 `Origin` / `Host` / `Sec-Fetch-Site` 检查防护跨站请求。
- **日志与提示词脱敏**：密码、私钥块、Cookie / Set-Cookie、JWT、常见 API Token、连接串凭据及手机号在入库和发送给大模型前均经过统一脱敏清洗。
- **MCP 严格只读**：内置 MCP 服务仅开放查询类工具，不提供任何容器启停、文件修改或命令执行能力。

更多安全说明见 [SECURITY.md](SECURITY.md)。

---

## 快速开始

### 方式一：安装 Windows 客户端（推荐）

从 [Releases](https://github.com/xp8950/DevDeck/releases) 下载或按下方步骤自行构建 `DevDeck-Setup-0.2.4.exe`：

- 默认安装到当前用户目录，**无需管理员权限**，可选创建桌面快捷方式。
- 交互卸载时默认询问是否保留 `%AppData%\DevDeck\` 中的加密凭据、AI 配置与历史工作流数据。

### 方式二：从源码本地运行

> **前置说明**：[embed.go](embed.go) 使用 `//go:embed all:web/dist`，首次拉取仓库后必须先构建前端生成 `web/dist/`，再执行 `go run` / `go build`。

```powershell
# 1. 安装前端依赖并首次构建 web/dist/
pnpm --dir .\web install
pnpm --dir .\web run build

# 2. 启动 Go 后端（放行 Vite 开发源）
go run ./cmd/devdeck --no-open --port 18900 --dev-origin http://127.0.0.1:5173

# 3. 另开终端启动前端热更新（首次访问前先打开一次 http://127.0.0.1:18900 以写入会话 Cookie）
pnpm --dir .\web dev
```

> 远程 SSH 主机默认要求标准 Linux / POSIX Shell 环境（用于 `dial-stdio` 回退、交互终端与大目录快速删除）。

---

## 命令行参数

| 参数 | 说明 |
| --- | --- |
| `--version` | 输出版本号并退出（GUI 子系统二进制可通过 `.\devdeck.exe --version \| Write-Output` 查看） |
| `--host 127.0.0.1` | 监听地址（安全起见仅允许本机回环地址） |
| `--port 18900` | 监听端口（被占用时自动随机分配空闲端口） |
| `--browser-tab` | 使用普通浏览器标签页打开界面 |
| `--no-open` | 仅启动本地服务，不自动弹出窗口 |
| `--data-dir <path>` | 自定义本地配置与 SQLite 数据库目录 |
| `--dev-origin <url>` | 开发模式额外放行的前端 Origin（例如 `http://127.0.0.1:5173`） |
| `--mcp-stdio` | 以只读 MCP Stdio 模式启动，供外部 AI 客户端调用 |

---

## AI 解读与只读 MCP

### 多供应商 AI 预设

支持 **OpenAI Compatible**、**Anthropic Messages**、**Google Gemini 原生** 三种协议以及任意自定义地址。内置预设包括：

- **国际主流**：OpenAI、Claude、Google Gemini、OpenRouter
- **国产主流**：DeepSeek、阿里云百炼、智谱 GLM、Kimi、火山方舟（豆包）、MiniMax
- **自定义供应商**：可自由配置协议、Base URL 与模型清单（含推理 / 视觉标记）

### 只读 MCP 工具（共 6 个）

可在应用右上角「设置 → MCP 服务」中一键复制 Stdio 或本机 HTTP（Bearer Token）配置，直接接入支持 MCP 的 AI 客户端：

| 工具名 | 说明 |
| --- | --- |
| `list_workflows` | 列出已保存的工作流模板及最近执行状态 |
| `list_runs` | 查看指定工作流的最近执行记录 |
| `get_run_summary` | 读取单次运行的步骤状态、Git 快照与重点报错聚类 |
| `get_error_clusters` | 读取某次运行（或最新运行）的报错聚类，支持仅筛选激增项 |
| `search_error_clusters` | 跨历史运行检索报错模板、Logger、Trace ID 或脱敏样本 |
| `list_git_snapshots` | 查看最近的只读 Git 变更快照 |

---

## 构建与检查

### 静态检查

```powershell
gofmt -l .
go vet ./...
pnpm --dir .\web exec tsc --noEmit --noUnusedLocals --noUnusedParameters
pnpm --dir .\web run build
```

### 一键打包 Windows 安装向导

前置依赖：Python 3.10+（含 Pillow `>= 9.1`）、`go-winres`（`go install github.com/tc-hib/go-winres@latest`）、Inno Setup 6.5+（`winget install JRSoftware.InnoSetup`）。

```powershell
.\scripts\build-installer.ps1
```

产物输出在 `dist\DevDeck-Setup-0.2.4.exe`。升级版本号只需修改根目录 [VERSION](VERSION)，脚本会自动同步至 `web/package.json`、Go 编译期元数据、Windows 文件属性与安装包名称。

---

## 目录结构

```text
cmd/devdeck/         Go 入口、单实例锁与旧配置迁移
internal/ai/         基于 CloudWeGo Eino 的多供应商模型底座、10 工具只读 ReAct 诊断 Agent 与脱敏 Prompt
internal/api/        HTTP / WebSocket 服务、鉴权中间件、MCP 与前端静态托管
internal/buildinfo/  编译期注入的应用名称、版本与构建时间
internal/capped/     有界缓冲区工具
internal/db/         SQLite WAL 连接管理、迁移（v1–v10）与 FTS5 索引
internal/desktop/    Windows 原生无边框 WebView2 桌面窗口外壳、系统托盘驻留通知与浏览器窗口回退
internal/docker/     Docker Engine API、本机管道 / SSH 通道限流、SFTP、SSH Shell 与 Compose
internal/gitops/     只读 Git 快照、环境版本锚定、快照源码检索与本地 IDE 跳转
internal/logclean/   日志去噪、敏感信息脱敏、堆栈折叠与 Drain3 聚类
internal/mcpserver/  6 个严格只读的 MCP 工具（Stdio / Streamable HTTP）
internal/mysqlclient/ MySQL SSH 隧道连接池、容器自动发现、SQL 安全守卫、表数据读写与流式导出
internal/procutil/   Windows 子进程隐藏控制台工具
internal/redisclient/ Redis SSH 隧道连接池、容器自动发现、命令安全分类守卫、有界 SCAN / 键值编辑与命令执行
internal/store/      AES-256-GCM 本地凭据加密、主机与 AI / MCP 配置存储
internal/terminal/   SSH 终端历史记录、自定义快捷命令持久化与敏感命令过滤
internal/workflow/   工作流 DAG 校验、执行器、历史摘要与对比分析
web/                 React 19 + TypeScript + Tailwind CSS v4 前端
assets/              品牌图标（.ico 与多尺寸 PNG）
scripts/             图标生成与一键打包脚本
installer/           Inno Setup 中文安装脚本
```

---

## 路线图

- [x] **v0.1.0** 完成容器 / 聚合日志墙 / Compose / 镜像 / 数据卷 / 网络 / SFTP / 宿主机终端抽屉、工作流聚类、多供应商 AI 与只读 MCP
- [x] **v0.1.1** 新增总览宿主机实时监控（CPU / Load / RAM / Swap / Disk / Uptime）、终端自定义快捷命令库与 `Ctrl+F` 搜索、SFTP 置顶书签、可视化 `chmod` 与嵌套文件夹点击/拖拽上传、SSH 指纹一键重置、只读工作流定时自动巡检与 Git 快照去重、流式日志去噪与多轮 AI 排障对话
- [x] **v0.1.2** 新增三协议 AI SSE 流式输出与停止生成、容器实时日志直连 AI 诊断侧栏、SSH 本地端口转发与顶栏活跃隧道胶囊、总览 Top 高占进程与监听端口速查抽屉、SFTP 文件夹/多选流式 `.tar.gz` 下载与 `.zip/.tar.gz` 在线安全解压、文件/文件夹统一混合多选上传及高辨识度导航图标
- [x] **v0.2.0** 升级 CloudWeGo Eino 多协议模型底座与 8 工具只读 ReAct 诊断 Agent（带单行折叠核查证据条）、新增 SSH 跳板机（ProxyJump）双跳穿透与主机配置一键克隆、Compose YAML 在线编辑/拉取更新/下线与按栈聚合日志排查闭环、MySQL / Redis 数据库工作台（SSH / ProxyJump 隧道直连、Docker 容器自动识别、AES-256-GCM 凭据加密、只读安全锁与 SQL / Redis 控制台）、SSH 通道优先级限流与多容器日志墙指数退避重连、全站统一五色品牌设计与 React Bits 视觉交互体系，以及 GitHub Actions CI / Windows 安装包自动发布
- [x] **v0.2.1** 新增 Windows 11 原生无边框 WebView2 桌面外壳与一体化标题栏、8 位 AI 娘交互桌面宠物、工作流 Git 运行环境与版本四级锚定（分支/镜像时间回溯与环境错位告警）、日志堆栈与业务 Logger 只读源码弹窗预览及本地 IDE 一键跳转、Eino ReAct 新增仓库只读源码检索工具与零参数流式调用修复、全站 UI / 提示框对齐精修及全仓中文注释瘦身
- [x] **v0.2.2** 彻底修复 Windows 原生 WebView2 窗口最小化与弹窗切换聚焦触发 `E_INVALIDARG` 闪退并补齐 COM/GDI 句柄释放、最小化挂起渲染与 Go 内存软上限；修复 Redis 空闲连接 15 秒误杀及误踢整机 SSH；升级 SQLite v9 覆盖索引与无全表扫描查询重构；前端首屏 JS 体积减半（`−50.6%`）、修复实时日志 5000 行全量重绘与多容器日志 O(N+M) 增量归并、优化桌宠待机停帧，并精简确认弹窗与悬空镜像删除提示语
- [x] **v0.2.3** 优化 MySQL SQL 控制台多语句结果标签对齐与视觉精简（统一单层胶囊居中排版、去除重复总耗时与当前库显示并统一 `ms` 格式）；升级 SQLite v10 新增按连接隔离的持久化 SQL 脚本库（支持 `Ctrl+S` 覆盖保存、另存为、搜索、重命名、删除、标签页标题同步与多标签自动刷新）、持久化 SQL 执行历史（连续去重保留最近 50 条）及本地 `.sql` 文件导入/导出
- [x] **v0.2.4** 新增跨页面全局 SFTP 文件传输管理器与顶栏按需胶囊、Windows 系统托盘常驻与工作流定时巡检异常气泡通知唤醒直达、SFTP 大目录/MySQL 结果集/实时日志全面定高虚拟滚动与 SQL 多标签 LRU 大结果集内存回收；完成全栈驻留内存、SSH/SFTP/数据库连接池自顶向下联动休眠回收、WebView2 后台低内存档位、WebGL 显存释放与全局单例观察器优化，并补齐架构设计文档 [ARCHITECTURE.md](ARCHITECTURE.md)
- [ ] 支持 SSH Agent / 证书认证等更多登录方式
- [ ] 中英文界面切换（i18n）

---

## 参与贡献

欢迎通过 [Issues](https://github.com/xp8950/DevDeck/issues) 反馈问题、提出建议或提交 Pull Request。提交前请参阅 [CONTRIBUTING.md](CONTRIBUTING.md)。

如果 DevDeck 帮你省下了日常排查时间，欢迎点亮一个 ⭐️ **Star** 支持！

---

## 致谢与协议

- 开源协议：[MIT License](LICENSE)
- AI 供应商图标：`@lobehub/icons-static-svg`（MIT License），详见 [NOTICE.txt](web/src/assets/providers/NOTICE.txt)
- 安装向导简体中文语言包：[ChineseSimplified.isl](installer/ChineseSimplified.isl)
- 核心依赖：[cloudwego/eino](https://github.com/cloudwego/eino)、[gorilla/websocket](https://github.com/gorilla/websocket)、[pkg/sftp](https://github.com/pkg/sftp)、[golang.org/x/crypto](https://pkg.go.dev/golang.org/x/crypto)、[axiomhq/drain3](https://github.com/axiomhq/drain3)、[modelcontextprotocol/go-sdk](https://github.com/modelcontextprotocol/go-sdk)、[modernc.org/sqlite](https://gitlab.com/cznic/sqlite)、[xterm.js](https://xtermjs.org/)、[Lucide](https://lucide.dev/)
