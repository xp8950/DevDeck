// Package buildinfo 保存通过 -ldflags 在编译期注入的应用标识与版本元数据。
package buildinfo

// AppName 为桌面应用的显示名称。
const AppName = "DevDeck"

// Version 与 BuildTime 在发布构建时通过 -ldflags -X 覆盖。
var (
	Version   = "0.1.0-dev"
	BuildTime = "dev"
)
