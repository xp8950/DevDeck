package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"strconv"
	"strings"
	"syscall"
	"time"

	"devdeck"
	"devdeck/internal/ai"
	"devdeck/internal/api"
	"devdeck/internal/buildinfo"
	"devdeck/internal/db"
	"devdeck/internal/desktop"
	"devdeck/internal/docker"
	"devdeck/internal/mcpserver"
	"devdeck/internal/store"
	"devdeck/internal/workflow"
)

func defaultDataDir() string {
	if cfgDir, err := os.UserConfigDir(); err == nil && cfgDir != "" {
		return filepath.Join(cfgDir, buildinfo.AppName)
	}
	return filepath.Join(".", ".devdeck")
}

func listenLocal(host string, preferredPort int) (net.Listener, int, error) {
	ln, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(preferredPort)))
	if err == nil {
		return ln, ln.Addr().(*net.TCPAddr).Port, nil
	}
	ln, err = net.Listen("tcp", net.JoinHostPort(host, "0"))
	if err != nil {
		return nil, 0, err
	}
	return ln, ln.Addr().(*net.TCPAddr).Port, nil
}

func generateSessionToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func setupFileLogging(dataDir string) func() {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return func() {}
	}
	logPath := filepath.Join(dataDir, "devdeck.log")
	if st, err := os.Stat(logPath); err == nil && st.Size() > 5<<20 {
		_ = os.Rename(logPath, logPath+".old")
	}
	f, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return func() {}
	}
	log.SetOutput(f)
	return func() { _ = f.Close() }
}

func newAppHTTPServer(appCtx context.Context, handler http.Handler) *http.Server {
	return &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return appCtx },
	}
}

func trimBackgroundMemory(ctx context.Context, apiSrv *api.Server, database *db.DB) {
	if apiSrv != nil {
		apiSrv.TrimIdleResources(2 * time.Minute)
	}
	ai.CloseIdleConnections()
	if database != nil {
		database.TrimMemory(ctx)
	}
	debug.FreeOSMemory()
}

func shutdownHTTPServer(httpServer *http.Server, appCancel context.CancelFunc, timeout time.Duration) {
	if appCancel != nil {
		appCancel()
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	_ = httpServer.Shutdown(ctx)
}

func tryOpenExistingInstance(dataDir string, noOpen, browserTab bool) (bool, error) {
	existingURL, pid, ok := findExistingInstance(dataDir, defaultHealthProbe)
	if !ok {
		return false, nil
	}
	if !noOpen {
		if !browserTab && desktop.FocusExistingWindow(pid) {
			return true, nil
		}
		if err := desktop.OpenAppWindow(existingURL, browserTab); err != nil {
			return true, fmt.Errorf("打开已有实例窗口失败 (%s): %w", existingURL, err)
		}
	}
	return true, nil
}

func run(mcpStdioFlag *bool) error {
	host := flag.String("host", "127.0.0.1", "监听地址（默认仅允许本机访问）")
	port := flag.Int("port", 18900, "监听端口（被占用时自动随机分配）")
	dataDir := flag.String("data-dir", defaultDataDir(), "本地加密配置目录")
	noOpen := flag.Bool("no-open", false, "启动后不自动打开窗口")
	browserTab := flag.Bool("browser-tab", false, "使用浏览器标签页而非独立应用窗口打开")
	devOrigin := flag.String("dev-origin", "", "开发模式额外允许的前端 Origin（例如 http://127.0.0.1:5173）")
	mcpStdio := flag.Bool("mcp-stdio", false, "以只读 MCP Stdio 模式运行（供 AI 客户端调用，不影响桌面窗口）")
	showVersion := flag.Bool("version", false, "显示软件版本号并退出")
	flag.Parse()
	*mcpStdioFlag = *mcpStdio

	if *showVersion {
		fmt.Printf("%s v%s (build %s)\n", buildinfo.AppName, buildinfo.Version, buildinfo.BuildTime)
		return nil
	}

	// 为桌面进程设置 Go 内存软上限，促使闲置堆内存更积极地回收归还给系统。
	if strings.TrimSpace(os.Getenv("GOMEMLIMIT")) == "" {
		debug.SetMemoryLimit(512 << 20)
	}

	if *mcpStdio {
		log.SetOutput(os.Stderr)
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		return mcpserver.RunStdio(ctx, *dataDir)
	}

	if h := strings.Trim(strings.TrimSpace(*host), "[]"); h != "localhost" && h != "127.0.0.1" && h != "::1" {
		return fmt.Errorf("出于安全考虑，--host 仅允许监听本机回环地址（127.0.0.1 / localhost / ::1），当前为 %q", *host)
	}

	closeLog := setupFileLogging(*dataDir)
	defer closeLog()

	if err := runWithLog(host, port, dataDir, noOpen, browserTab, devOrigin); err != nil {
		log.Println("启动失败:", err)
		return err
	}
	return nil
}

func runWithLog(host *string, port *int, dataDir *string, noOpen, browserTab *bool, devOrigin *string) error {
	releaseMutex, alreadyRunning, err := acquireInstanceMutex(*dataDir)
	defer releaseMutex()
	if err != nil {
		log.Printf("获取单实例互斥锁失败: %v", err)
	}
	if alreadyRunning || !*noOpen {
		reused, openErr := tryOpenExistingInstance(*dataDir, *noOpen, *browserTab)
		if openErr != nil {
			return openErr
		}
		if reused {
			return nil
		}
		if alreadyRunning {
			return fmt.Errorf("检测到另一个 %s 实例正在使用该配置目录 (%s)，请先关闭已有实例或等待其完全退出后重试", buildinfo.AppName, *dataDir)
		}
	}

	maybeMigrateDefaultStore(*dataDir)

	st, err := store.Open(*dataDir)
	if err != nil {
		return fmt.Errorf("初始化本地配置失败 (%s): %w", *dataDir, err)
	}
	database, err := db.Open(*dataDir)
	if err != nil {
		return fmt.Errorf("初始化工作流数据库失败 (%s): %w", *dataDir, err)
	}
	defer func() { _ = database.Close() }()
	if err := database.RecoverInterrupted(context.Background()); err != nil {
		log.Printf("恢复中断工作流记录失败: %v", err)
	}

	mgr := docker.NewManager(st)
	defer mgr.CloseAll()

	wfSvc := workflow.NewService(database, mgr)
	if err := wfSvc.SeedDefaults(context.Background()); err != nil {
		log.Printf("初始化默认工作流模板失败: %v", err)
	}
	wfSvc.SetScheduleAlertHandler(func(a workflow.ScheduleAlert) {
		title := "巡检异常 · " + a.WorkflowName
		var body string
		if a.Failed {
			body = "定时巡检失败：" + a.ErrorText
		} else {
			var parts []string
			if a.NewErrCount > 0 {
				parts = append(parts, fmt.Sprintf("新增 %d 类报错", a.NewErrCount))
			}
			if a.SpikeCount > 0 {
				parts = append(parts, fmt.Sprintf("%d 类频次激增", a.SpikeCount))
			}
			body = strings.Join(parts, "，")
			if a.TopTemplate != "" {
				body += "\n" + a.TopTemplate
			}
		}
		desktop.NotifyWorkflowAlert(title, body, a.WorkflowID, a.RunID)
	})
	wfSvc.StartScheduler()
	defer wfSvc.Shutdown(5 * time.Second)

	staticFS, err := fs.Sub(devdeck.WebDist, "web/dist")
	if err != nil {
		return fmt.Errorf("加载内置前端资源失败: %w", err)
	}

	sessionToken, err := generateSessionToken()
	if err != nil {
		return fmt.Errorf("生成会话凭证失败: %w", err)
	}

	ln, actualPort, err := listenLocal(*host, *port)
	if err != nil {
		return fmt.Errorf("监听端口失败: %w", err)
	}

	accessHost := normalizeLocalHost(*host)
	url := "http://" + net.JoinHostPort(accessHost, strconv.Itoa(actualPort))
	shutdownCh := make(chan struct{}, 1)

	exePath, _ := os.Executable()
	apiSrv := api.NewServer(st, mgr, staticFS)
	defer apiSrv.Close()
	apiSrv.SetWorkbench(wfSvc)
	apiSrv.SetDatabase(database)
	apiSrv.SetRuntime(api.RuntimeInfo{
		DataDir:        *dataDir,
		ListenAddr:     url,
		ExpectedPort:   actualPort,
		DevOrigin:      *devOrigin,
		SessionToken:   sessionToken,
		ExecutablePath: exePath,
		OnShutdown: func() {
			select {
			case shutdownCh <- struct{}{}:
			default:
			}
		},
	})

	if err := writeInstanceFile(*dataDir, *host, actualPort); err != nil {
		log.Printf("写入实例锁文件失败: %v", err)
	} else {
		defer removeInstanceFile(*dataDir, os.Getpid())
	}

	appCtx, appCancel := context.WithCancel(context.Background())
	defer appCancel()
	httpServer := newAppHTTPServer(appCtx, apiSrv.Handler())

	log.Printf("%s v%s 已启动: %s (配置目录: %s)", buildinfo.AppName, buildinfo.Version, url, *dataDir)

	errCh := make(chan error, 1)
	go func() {
		if serveErr := httpServer.Serve(ln); serveErr != nil && serveErr != http.ErrServerClosed {
			errCh <- serveErr
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	if !*noOpen && !*browserTab {
		closeWinCh := make(chan struct{})
		winDoneCh := make(chan struct{})
		watchDoneCh := make(chan struct{})
		var (
			exitRequested bool
			serveErrOut   error
		)
		go func() {
			defer close(watchDoneCh)
			select {
			case <-sigCh:
				log.Printf("正在关闭 %s...", buildinfo.AppName)
				exitRequested = true
				close(closeWinCh)
			case <-shutdownCh:
				log.Printf("收到界面退出指令，正在关闭 %s...", buildinfo.AppName)
				exitRequested = true
				close(closeWinCh)
			case serveErr := <-errCh:
				serveErrOut = serveErr
				exitRequested = true
				close(closeWinCh)
			case <-winDoneCh:
			}
		}()

		handled, winErr := desktop.RunAppWindow(desktop.WindowConfig{
			URL:     url,
			Title:   buildinfo.AppName,
			DataDir: *dataDir,
			CloseCh: closeWinCh,
			OnBackgroundTrim: func() {
				trimBackgroundMemory(appCtx, apiSrv, database)
			},
		})
		close(winDoneCh)
		<-watchDoneCh
		if handled {
			log.Printf("主窗口已关闭，正在停止 %s...", buildinfo.AppName)
			shutdownHTTPServer(httpServer, appCancel, 5*time.Second)
			if serveErrOut != nil {
				return fmt.Errorf("HTTP 服务异常退出: %w", serveErrOut)
			}
			return winErr
		}
		if serveErrOut != nil {
			appCancel()
			return fmt.Errorf("HTTP 服务异常退出: %w", serveErrOut)
		}
		if exitRequested {
			shutdownHTTPServer(httpServer, appCancel, 5*time.Second)
			return nil
		}
		if winErr != nil {
			log.Printf("启动原生桌面窗口失败，回退至浏览器窗口: %v", winErr)
		}
	}

	if !*noOpen {
		go func() {
			time.Sleep(250 * time.Millisecond)
			if openErr := desktop.OpenAppWindow(url, *browserTab); openErr != nil {
				log.Printf("自动打开窗口失败，请手动访问 %s: %v", url, openErr)
			}
		}()
	}

	select {
	case <-sigCh:
		log.Printf("正在关闭 %s...", buildinfo.AppName)
	case <-shutdownCh:
		log.Printf("收到界面退出指令，正在关闭 %s...", buildinfo.AppName)
	case serveErr := <-errCh:
		appCancel()
		return fmt.Errorf("HTTP 服务异常退出: %w", serveErr)
	}

	shutdownHTTPServer(httpServer, appCancel, 5*time.Second)
	return nil
}

func main() {
	var isMCPStdio bool
	if err := run(&isMCPStdio); err != nil {
		if !isMCPStdio {
			notifyFatalError(buildinfo.AppName+" 启动失败", err.Error())
		} else {
			fmt.Fprintln(os.Stderr, "MCP 启动失败:", err)
		}
		os.Exit(1)
	}
}
