// Package devdeck 提供 DevDeck 内嵌的前端静态资源。
package devdeck

import "embed"

// WebDist 内嵌位于 web/dist 目录下构建好的 React 前端资源。
//
//go:embed all:web/dist
var WebDist embed.FS
