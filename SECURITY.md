# 安全说明

## 支持版本

当前维护版本：`0.1.x`（参见根目录 [VERSION](VERSION)）。

## 安全边界

- DevDeck 仅面向受信任的个人 Windows 桌面环境，HTTP / WebSocket 服务默认且仅允许绑定本机回环地址（`127.0.0.1` / `localhost` / `::1`）。
- 远程凭据与 AI API Key 使用 AES-256-GCM 加密保存在 `%AppData%\DevDeck\`，请勿将该目录或其中的 `.key` / `servers.json` / `ai.json` / `mcp.json` / `devdeck.db` 提交到任何代码仓库或分享给他人。
- 内置 MCP 服务（Stdio 与本机 HTTP `/mcp`）保持严格只读，不提供执行命令或写文件能力。

## 报告安全漏洞

如果你发现了安全问题（例如凭据泄露、鉴权绕过、命令注入或路径穿越）：

- **请勿**在公开 Issue 中直接贴出可利用的细节或真实密钥。
- 请通过仓库 [Security Advisories](https://github.com/xp8950/DevDeck/security/advisories) 的「Report a vulnerability」私密通道提交，并附上复现步骤与影响范围。
