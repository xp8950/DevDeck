package desktop

// WindowConfig 描述原生桌面窗口的启动参数与关闭信号。
type WindowConfig struct {
	URL     string
	Title   string
	DataDir string
	CloseCh <-chan struct{}
}
