package desktop

// WindowConfig 描述原生桌面窗口的启动参数、关闭信号与后台内存回收回调。
type WindowConfig struct {
	URL              string
	Title            string
	DataDir          string
	CloseCh          <-chan struct{}
	OnBackgroundTrim func()
}
