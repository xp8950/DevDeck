# 参与贡献

感谢你关注并愿意参与 **DevDeck** 的开发！

## 提交 Issue

- **Bug 反馈**：请尽量附上复现步骤、操作系统版本、DevDeck 版本（`.\devdeck.exe --version | Write-Output`）以及已脱敏的错误日志。
- **隐私提醒**：在贴出日志或截图前，请务必移除服务器 IP、密码、私钥、Cookie、API Key 及内部业务域名。
- **功能建议**：说明你的实际排障场景和预期交互，便于评估优先级与设计方案。

## 本地开发流程

架构分层、存储结构与安全约束请先阅读 [ARCHITECTURE.md](ARCHITECTURE.md)。

1. Fork 本仓库并创建特性分支（如 `feat/xxx` 或 `fix/xxx`）。
2. 先构建前端以生成 `embed.go` 所需的 `web/dist/`：
   ```powershell
   pnpm --dir .\web install
   pnpm --dir .\web run build
   ```
3. 提交 PR 前请确保以下检查全部通过：
   ```powershell
   gofmt -l .
   go vet ./...
   pnpm --dir .\web exec tsc --noEmit --noUnusedLocals --noUnusedParameters
   pnpm --dir .\web run build
   ```
4. Commit 信息建议使用简洁的 Conventional Commits 前缀，如 `feat:`、`fix:`、`docs:`、`refactor:`、`test:`。
