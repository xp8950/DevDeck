//go:build windows

package desktop

import (
	"errors"
	"fmt"
	"log"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/edge"
	"github.com/wailsapp/go-webview2/webviewloader"
	"golang.org/x/sys/windows"
)

const (
	mainWindowClassName = "DevDeckMainWindowClass"

	wsOverlappedWindow = 0x00CF0000

	csHRedraw = 0x0002
	csVRedraw = 0x0001

	swShow     = 5
	swMinimize = 6
	swRestore  = 9
	swMaximize = 3

	swpNoSize       = 0x0001
	swpNoMove       = 0x0002
	swpNoZOrder     = 0x0004
	swpNoActivate   = 0x0010
	swpFrameChanged = 0x0020

	wmDestroy       = 0x0002
	wmMove          = 0x0003
	wmSize          = 0x0005
	wmActivate      = 0x0006
	wmClose         = 0x0010
	wmEraseBkgnd    = 0x0014
	wmGetMinMaxInfo = 0x0024
	wmSetIcon       = 0x0080
	wmNcCalcSize    = 0x0083
	wmNcLButtonDown = 0x00A1
	wmMoving        = 0x0216
	wmDpiChanged    = 0x02E0
	wmAppAction     = 0x8001

	waInactive    = 0
	sizeMinimized = 1

	htCaption  = 2
	htTop      = 12
	htTopLeft  = 13
	htTopRight = 14

	smCxSizeFrame    = 32
	smCySizeFrame    = 33
	smCxPaddedBorder = 92
	smCxIcon         = 11
	smCyIcon         = 12
	smCxSmIcon       = 49
	smCySmIcon       = 50

	imageIcon      = 1
	lrDefaultColor = 0x0000
	idcArrow       = 32512
	iconSmall      = 0
	iconBig        = 1

	monitorDefaultToNearest = 2

	dwmwaUseImmersiveDarkMode = 20
	dwmwaWindowCornerPref     = 33
	dwmwaBorderColor          = 34
	dwmwaCaptionColor         = 35
	dwmWindowCornerRound      = 2

	coinitApartmentThreaded = 0x2

	// 前端桥接异步投递至 Win32 主消息循环的窗口动作编码（避免在 COM 回调内同步重入）。
	winActionMinimize       = 1
	winActionToggleMaximize = 2
	winActionClose          = 3
	winActionDrag           = 4
	winActionResizeTop      = 5
	winActionResizeTopLeft  = 6
	winActionResizeTopRight = 7
	winActionThemeDark      = 8
	winActionThemeLight     = 9
	winActionSyncState      = 10

	// COLORREF 格式为 0x00BBGGRR。
	colorRefDarkBg      = 0x000F0C0B // #0B0C0F
	colorRefLightBg     = 0x00F9F7F6 // #F6F7F9
	colorRefDarkBorder  = 0x002D2623 // #23262D
	colorRefLightBorder = 0x00DFD9D6 // #D6D9DF
	colorRefDarkHeader  = 0x00181412 // #121418
	colorRefLightHeader = 0x00FFFFFF // #FFFFFF

	hresultInvalidArg = windows.Errno(0x80070057)
)

var (
	modKernel32 = windows.NewLazySystemDLL("kernel32.dll")
	modUser32   = windows.NewLazySystemDLL("user32.dll")
	modGdi32    = windows.NewLazySystemDLL("gdi32.dll")
	modDwmapi   = windows.NewLazySystemDLL("dwmapi.dll")
	modOle32    = windows.NewLazySystemDLL("ole32.dll")

	procGetModuleHandleW       = modKernel32.NewProc("GetModuleHandleW")
	procRegisterClassExW       = modUser32.NewProc("RegisterClassExW")
	procCreateWindowExW        = modUser32.NewProc("CreateWindowExW")
	procDefWindowProcW         = modUser32.NewProc("DefWindowProcW")
	procShowWindow             = modUser32.NewProc("ShowWindow")
	procUpdateWindow           = modUser32.NewProc("UpdateWindow")
	procDestroyWindow          = modUser32.NewProc("DestroyWindow")
	procGetMessageW            = modUser32.NewProc("GetMessageW")
	procTranslateMessage       = modUser32.NewProc("TranslateMessage")
	procDispatchMessageW       = modUser32.NewProc("DispatchMessageW")
	procPostQuitMessage        = modUser32.NewProc("PostQuitMessage")
	procPostMessageW           = modUser32.NewProc("PostMessageW")
	procSendMessageW           = modUser32.NewProc("SendMessageW")
	procReleaseCapture         = modUser32.NewProc("ReleaseCapture")
	procSetWindowPos           = modUser32.NewProc("SetWindowPos")
	procGetClientRect          = modUser32.NewProc("GetClientRect")
	procFillRect               = modUser32.NewProc("FillRect")
	procIsZoomed               = modUser32.NewProc("IsZoomed")
	procIsIconic               = modUser32.NewProc("IsIconic")
	procIsWindowVisible        = modUser32.NewProc("IsWindowVisible")
	procIsWindowEnabled        = modUser32.NewProc("IsWindowEnabled")
	procFindWindowW            = modUser32.NewProc("FindWindowW")
	procSetForegroundWindow    = modUser32.NewProc("SetForegroundWindow")
	procLoadImageW             = modUser32.NewProc("LoadImageW")
	procDestroyIcon            = modUser32.NewProc("DestroyIcon")
	procLoadCursorW            = modUser32.NewProc("LoadCursorW")
	procGetSystemMetrics       = modUser32.NewProc("GetSystemMetrics")
	procGetSystemMetricsForDpi = modUser32.NewProc("GetSystemMetricsForDpi")
	procGetDpiForWindow        = modUser32.NewProc("GetDpiForWindow")
	procMonitorFromWindow      = modUser32.NewProc("MonitorFromWindow")
	procMonitorFromPoint       = modUser32.NewProc("MonitorFromPoint")
	procGetMonitorInfoW        = modUser32.NewProc("GetMonitorInfoW")
	procCreateSolidBrush       = modGdi32.NewProc("CreateSolidBrush")
	procDeleteObject           = modGdi32.NewProc("DeleteObject")
	procDwmSetWindowAttribute  = modDwmapi.NewProc("DwmSetWindowAttribute")
	procDwmExtendFrameIntoCA   = modDwmapi.NewProc("DwmExtendFrameIntoClientArea")
	procCoInitializeEx         = modOle32.NewProc("CoInitializeEx")
	procCoUninitialize         = modOle32.NewProc("CoUninitialize")
)

type winRect struct {
	Left, Top, Right, Bottom int32
}

type winPoint struct {
	X, Y int32
}

type winMinMaxInfo struct {
	Reserved     winPoint
	MaxSize      winPoint
	MaxPosition  winPoint
	MinTrackSize winPoint
	MaxTrackSize winPoint
}

type winMonitorInfo struct {
	Size      uint32
	RcMonitor winRect
	RcWork    winRect
	Flags     uint32
}

type ncCalcSizeParams struct {
	Rgrc  [3]winRect
	Lppos uintptr
}

type dwmMargins struct {
	Left, Right, Top, Bottom int32
}

type wndClassExW struct {
	Size       uint32
	Style      uint32
	WndProc    uintptr
	ClsExtra   int32
	WndExtra   int32
	Instance   uintptr
	Icon       uintptr
	Cursor     uintptr
	Background uintptr
	MenuName   *uint16
	ClassName  *uint16
	IconSm     uintptr
}

type winMsg struct {
	Hwnd    uintptr
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      winPoint
}

type nativeWindowState struct {
	hwnd        uintptr
	chromium    *edge.Chromium
	controller  *edge.ICoreWebView2Controller
	controller2 *edge.ICoreWebView2Controller2
	webview     *edge.ICoreWebView2
	url         string
	dark        bool
	visible     bool
	closing     bool
	lastZoomed  bool
	bgBrush     uintptr
}

var (
	activeWinMu    sync.Mutex
	activeWin      *nativeWindowState
	registerClass  sync.Once
	registeredName *uint16
	registerErr    error
	wndProcPtr     uintptr
)

func init() {
	wndProcPtr = syscall.NewCallback(mainWndProc)
}

func getWindowDPI(hwnd uintptr) uint32 {
	if procGetDpiForWindow.Find() == nil && hwnd != 0 {
		if dpi, _, _ := procGetDpiForWindow.Call(hwnd); dpi > 0 {
			return uint32(dpi)
		}
	}
	return 96
}

func getMetricForDPI(metric int32, dpi uint32) int32 {
	if procGetSystemMetricsForDpi.Find() == nil {
		v, _, _ := procGetSystemMetricsForDpi.Call(uintptr(metric), uintptr(dpi))
		return int32(v)
	}
	v, _, _ := procGetSystemMetrics.Call(uintptr(metric))
	return int32(v)
}

func isWindowZoomed(hwnd uintptr) bool {
	r, _, _ := procIsZoomed.Call(hwnd)
	return r != 0
}

func isWindowIconic(hwnd uintptr) bool {
	r, _, _ := procIsIconic.Call(hwnd)
	return r != 0
}

func isWindowVisible(hwnd uintptr) bool {
	r, _, _ := procIsWindowVisible.Call(hwnd)
	return r != 0
}

func isWindowEnabled(hwnd uintptr) bool {
	r, _, _ := procIsWindowEnabled.Call(hwnd)
	return r != 0
}

func isBenignFocusError(err error) bool {
	return errors.Is(err, hresultInvalidArg) ||
		errors.Is(err, windows.ERROR_INVALID_PARAMETER) ||
		errors.Is(err, windows.ERROR_INVALID_WINDOW_HANDLE)
}

func getMonitorWorkArea(hwnd uintptr) (winRect, bool) {
	var hMon uintptr
	if hwnd != 0 {
		hMon, _, _ = procMonitorFromWindow.Call(hwnd, monitorDefaultToNearest)
	} else {
		hMon, _, _ = procMonitorFromPoint.Call(0, monitorDefaultToNearest)
	}
	if hMon == 0 {
		return winRect{}, false
	}
	var mi winMonitorInfo
	mi.Size = uint32(unsafe.Sizeof(mi))
	ok, _, _ := procGetMonitorInfoW.Call(hMon, uintptr(unsafe.Pointer(&mi)))
	if ok == 0 {
		return winRect{}, false
	}
	return mi.RcWork, true
}

func loadAppIcon(hInstance uintptr, cx, cy int32) uintptr {
	// 优先加载 go-winres 嵌入的命名图标资源 "APP"，其次回退资源 ID 1。
	if appName, err := windows.UTF16PtrFromString("APP"); err == nil {
		if h, _, _ := procLoadImageW.Call(hInstance, uintptr(unsafe.Pointer(appName)), imageIcon, uintptr(cx), uintptr(cy), lrDefaultColor); h != 0 {
			return h
		}
	}
	if h, _, _ := procLoadImageW.Call(hInstance, 1, imageIcon, uintptr(cx), uintptr(cy), lrDefaultColor); h != 0 {
		return h
	}
	return 0
}

// releaseCOM 调用任意 COM 接口的 IUnknown::Release（vtable 槽位 2）。
func releaseCOM(obj unsafe.Pointer) {
	if obj == nil {
		return
	}
	vtbl := *(*[3]uintptr)(*(*unsafe.Pointer)(obj))
	if vtbl[2] != 0 {
		_, _, _ = syscall.SyscallN(vtbl[2], uintptr(obj))
	}
}

// closeController 调用 ICoreWebView2Controller::Close（vtable 槽位 24），确保窗口关闭时立即释放 WebView2 宿主与子进程句柄。
func closeController(ctrl *edge.ICoreWebView2Controller) {
	if ctrl == nil {
		return
	}
	obj := unsafe.Pointer(ctrl)
	vtbl := *(*[26]uintptr)(*(*unsafe.Pointer)(obj))
	if vtbl[24] != 0 {
		_, _, _ = syscall.SyscallN(vtbl[24], uintptr(obj))
	}
}

// safeSetVisible 切换 WebView2 可见性，最小化时置为不可见以触发 Chromium 暂停渲染与内存回收。
func safeSetVisible(st *nativeWindowState, visible bool) {
	if st == nil || st.closing || st.controller == nil || st.visible == visible {
		return
	}
	if err := st.controller.PutIsVisible(visible); err != nil {
		log.Printf("切换 WebView2 可见状态(%v)失败: %v", visible, err)
		return
	}
	st.visible = visible
}

// safeResize 直接调用底层 PutBounds 更新视口，避免 go-webview2 包装层在瞬态错误时调用 os.Exit(1)。
func safeResize(st *nativeWindowState) {
	if st == nil || st.closing || st.hwnd == 0 || st.controller == nil {
		return
	}
	if isWindowIconic(st.hwnd) {
		return
	}
	var rc winRect
	ret, _, _ := procGetClientRect.Call(st.hwnd, uintptr(unsafe.Pointer(&rc)))
	if ret == 0 || rc.Right <= rc.Left || rc.Bottom <= rc.Top {
		return
	}
	if err := st.controller.PutBounds(edge.Rect{
		Left:   rc.Left,
		Top:    rc.Top,
		Right:  rc.Right,
		Bottom: rc.Bottom,
	}); err != nil {
		log.Printf("调整 WebView2 视口尺寸失败: %v", err)
	}
}

// safeFocus 仅在窗口可见、可用且未最小化时聚焦 WebView2，避免 E_INVALIDARG 触发闪退。
func safeFocus(st *nativeWindowState) {
	if st == nil || st.closing || st.hwnd == 0 || st.controller == nil || !st.visible {
		return
	}
	if isWindowIconic(st.hwnd) || !isWindowVisible(st.hwnd) || !isWindowEnabled(st.hwnd) {
		return
	}
	if err := st.controller.MoveFocus(edge.COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC); err != nil && !isBenignFocusError(err) {
		log.Printf("聚焦 WebView2 失败: %v", err)
	}
}

// safeEval 直接执行页面脚本，忽略瞬态错误且永不终止进程。
func safeEval(st *nativeWindowState, script string) {
	if st == nil || st.closing || st.webview == nil {
		return
	}
	if err := st.webview.ExecuteScript(script, nil); err != nil && !errors.Is(err, windows.ERROR_IO_PENDING) {
		log.Printf("执行 WebView2 脚本失败: %v", err)
	}
}

func applyWindowTheme(st *nativeWindowState, dark bool) {
	if st == nil || st.closing || st.hwnd == 0 {
		return
	}
	st.dark = dark

	var darkFlag uint32
	var borderColor uint32 = colorRefLightBorder
	var captionColor uint32 = colorRefLightHeader
	var bgRef uint32 = colorRefLightBg
	bgCol := edge.COREWEBVIEW2_COLOR{A: 255, R: 246, G: 247, B: 249}
	if dark {
		darkFlag = 1
		borderColor = colorRefDarkBorder
		captionColor = colorRefDarkHeader
		bgRef = colorRefDarkBg
		bgCol = edge.COREWEBVIEW2_COLOR{A: 255, R: 11, G: 12, B: 15}
	}

	if procDwmSetWindowAttribute.Find() == nil {
		_, _, _ = procDwmSetWindowAttribute.Call(st.hwnd, dwmwaUseImmersiveDarkMode, uintptr(unsafe.Pointer(&darkFlag)), unsafe.Sizeof(darkFlag))
		_, _, _ = procDwmSetWindowAttribute.Call(st.hwnd, dwmwaBorderColor, uintptr(unsafe.Pointer(&borderColor)), unsafe.Sizeof(borderColor))
		_, _, _ = procDwmSetWindowAttribute.Call(st.hwnd, dwmwaCaptionColor, uintptr(unsafe.Pointer(&captionColor)), unsafe.Sizeof(captionColor))
	}

	newBrush, _, _ := procCreateSolidBrush.Call(uintptr(bgRef))
	if newBrush != 0 {
		if st.bgBrush != 0 {
			_, _, _ = procDeleteObject.Call(st.bgBrush)
		}
		st.bgBrush = newBrush
	}

	if st.controller2 != nil {
		if err := st.controller2.PutDefaultBackgroundColor(bgCol); err != nil {
			log.Printf("更新 WebView2 背景色失败: %v", err)
		}
	}
}

func notifyWindowMaximizedState(st *nativeWindowState) {
	if st == nil || st.closing || st.hwnd == 0 {
		return
	}
	zoomed := isWindowZoomed(st.hwnd)
	st.lastZoomed = zoomed
	if zoomed {
		safeEval(st, "window.__devdeckWindowState && window.__devdeckWindowState(true)")
	} else {
		safeEval(st, "window.__devdeckWindowState && window.__devdeckWindowState(false)")
	}
}

func openValidatedExternalURL(raw string) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return
	}
	if !strings.EqualFold(u.Scheme, "http") && !strings.EqualFold(u.Scheme, "https") {
		return
	}
	cmd := exec.Command("rundll32", "url.dll,FileProtocolHandler", u.String())
	if err := cmd.Start(); err == nil {
		go func() { _ = cmd.Wait() }()
	}
}

func handleWebMessage(st *nativeWindowState, msg string) {
	if st == nil || st.closing || st.hwnd == 0 {
		return
	}
	var action uintptr
	switch {
	case msg == "win:minimize":
		action = winActionMinimize
	case msg == "win:maximize":
		action = winActionToggleMaximize
	case msg == "win:close":
		action = winActionClose
	case msg == "win:drag":
		action = winActionDrag
	case msg == "win:resize:top":
		action = winActionResizeTop
	case msg == "win:resize:topleft":
		action = winActionResizeTopLeft
	case msg == "win:resize:topright":
		action = winActionResizeTopRight
	case msg == "win:theme:dark":
		action = winActionThemeDark
	case msg == "win:theme:light":
		action = winActionThemeLight
	case msg == "win:sync":
		action = winActionSyncState
	case strings.HasPrefix(msg, "win:open:"):
		openValidatedExternalURL(strings.TrimPrefix(msg, "win:open:"))
		return
	default:
		return
	}
	_, _, _ = procPostMessageW.Call(st.hwnd, wmAppAction, action, 0)
}

func executeWindowAction(st *nativeWindowState, action uintptr) {
	if st == nil || st.closing || st.hwnd == 0 {
		return
	}
	switch action {
	case winActionMinimize:
		_, _, _ = procShowWindow.Call(st.hwnd, swMinimize)
	case winActionToggleMaximize:
		if isWindowZoomed(st.hwnd) {
			_, _, _ = procShowWindow.Call(st.hwnd, swRestore)
		} else {
			_, _, _ = procShowWindow.Call(st.hwnd, swMaximize)
		}
	case winActionClose:
		_, _, _ = procPostMessageW.Call(st.hwnd, wmClose, 0, 0)
	case winActionDrag:
		_, _, _ = procReleaseCapture.Call()
		_, _, _ = procSendMessageW.Call(st.hwnd, wmNcLButtonDown, htCaption, 0)
	case winActionResizeTop:
		if !isWindowZoomed(st.hwnd) {
			_, _, _ = procReleaseCapture.Call()
			_, _, _ = procSendMessageW.Call(st.hwnd, wmNcLButtonDown, htTop, 0)
		}
	case winActionResizeTopLeft:
		if !isWindowZoomed(st.hwnd) {
			_, _, _ = procReleaseCapture.Call()
			_, _, _ = procSendMessageW.Call(st.hwnd, wmNcLButtonDown, htTopLeft, 0)
		}
	case winActionResizeTopRight:
		if !isWindowZoomed(st.hwnd) {
			_, _, _ = procReleaseCapture.Call()
			_, _, _ = procSendMessageW.Call(st.hwnd, wmNcLButtonDown, htTopRight, 0)
		}
	case winActionThemeDark:
		applyWindowTheme(st, true)
	case winActionThemeLight:
		applyWindowTheme(st, false)
	case winActionSyncState:
		notifyWindowMaximizedState(st)
	}
}

// winPtr 将 Win32 回调传入的非托管内存地址转换为 unsafe.Pointer。
func winPtr(addr uintptr) unsafe.Pointer {
	return *(*unsafe.Pointer)(unsafe.Pointer(&addr))
}

func mainWndProc(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	activeWinMu.Lock()
	st := activeWin
	activeWinMu.Unlock()

	switch msg {
	case wmNcCalcSize:
		if wParam != 0 && !isWindowIconic(hwnd) {
			params := (*ncCalcSizeParams)(winPtr(lParam))
			if isWindowZoomed(hwnd) {
				if work, ok := getMonitorWorkArea(hwnd); ok {
					params.Rgrc[0] = work
				}
			} else {
				dpi := getWindowDPI(hwnd)
				frameX := getMetricForDPI(smCxSizeFrame, dpi) + getMetricForDPI(smCxPaddedBorder, dpi)
				frameY := getMetricForDPI(smCySizeFrame, dpi) + getMetricForDPI(smCxPaddedBorder, dpi)
				// 顶部保留 0px 系统栏实现无边框融合，左/右/下保留原生不可见外扩缩放抓手。
				if params.Rgrc[0].Right-params.Rgrc[0].Left > frameX*2 {
					params.Rgrc[0].Left += frameX
					params.Rgrc[0].Right -= frameX
				}
				if params.Rgrc[0].Bottom-params.Rgrc[0].Top > frameY {
					params.Rgrc[0].Bottom -= frameY
				}
			}
			return 0
		}

	case wmGetMinMaxInfo:
		mmi := (*winMinMaxInfo)(winPtr(lParam))
		dpi := getWindowDPI(hwnd)
		mmi.MinTrackSize.X = int32(920 * dpi / 96)
		mmi.MinTrackSize.Y = int32(640 * dpi / 96)
		return 0

	case wmEraseBkgnd:
		if st != nil && st.bgBrush != 0 {
			var rc winRect
			_, _, _ = procGetClientRect.Call(hwnd, uintptr(unsafe.Pointer(&rc)))
			_, _, _ = procFillRect.Call(wParam, uintptr(unsafe.Pointer(&rc)), st.bgBrush)
			return 1
		}

	case wmSize:
		if st != nil && !st.closing && st.controller != nil {
			if wParam == sizeMinimized {
				safeSetVisible(st, false)
			} else {
				safeSetVisible(st, true)
				safeResize(st)
				zoomed := isWindowZoomed(hwnd)
				if zoomed != st.lastZoomed {
					notifyWindowMaximizedState(st)
				}
			}
		}
		return 0

	case wmMove, wmMoving:
		if st != nil && !st.closing && st.controller != nil && st.visible {
			_ = st.controller.NotifyParentWindowPositionChanged()
		}

	case wmActivate:
		activeState := wParam & 0xFFFF
		minimized := (wParam >> 16) != 0
		if st != nil && !st.closing && activeState != waInactive && !minimized {
			safeFocus(st)
		}

	case wmAppAction:
		executeWindowAction(st, wParam)
		return 0

	case wmDpiChanged:
		if lParam != 0 {
			rc := (*winRect)(winPtr(lParam))
			_, _, _ = procSetWindowPos.Call(
				hwnd,
				0,
				uintptr(rc.Left),
				uintptr(rc.Top),
				uintptr(rc.Right-rc.Left),
				uintptr(rc.Bottom-rc.Top),
				swpNoZOrder|swpNoActivate,
			)
			safeResize(st)
		}
		return 0

	case wmClose:
		if st != nil {
			st.closing = true
			if st.chromium != nil {
				st.chromium.ShuttingDown()
			}
			if st.webview != nil {
				st.webview.Release()
				st.webview = nil
			}
			if st.controller2 != nil {
				releaseCOM(unsafe.Pointer(st.controller2))
				st.controller2 = nil
			}
			if st.controller != nil {
				closeController(st.controller)
				st.controller = nil
			}
		}
		_, _, _ = procDestroyWindow.Call(hwnd)
		return 0

	case wmDestroy:
		_, _, _ = procPostQuitMessage.Call(0)
		return 0
	}

	ret, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
	return ret
}

func ensureWindowClass(hInstance uintptr) (*uint16, error) {
	registerClass.Do(func() {
		name, err := windows.UTF16PtrFromString(mainWindowClassName)
		if err != nil {
			registerErr = err
			return
		}
		cursor, _, _ := procLoadCursorW.Call(0, idcArrow)
		iconBigH := loadAppIcon(hInstance, getMetricForDPI(smCxIcon, 96), getMetricForDPI(smCyIcon, 96))
		iconSmH := loadAppIcon(hInstance, getMetricForDPI(smCxSmIcon, 96), getMetricForDPI(smCySmIcon, 96))
		bgBrush, _, _ := procCreateSolidBrush.Call(colorRefDarkBg)

		wc := wndClassExW{
			Size:       uint32(unsafe.Sizeof(wndClassExW{})),
			Style:      csHRedraw | csVRedraw,
			WndProc:    wndProcPtr,
			Instance:   hInstance,
			Icon:       iconBigH,
			Cursor:     cursor,
			Background: bgBrush,
			ClassName:  name,
			IconSm:     iconSmH,
		}
		atom, _, callErr := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))
		if atom == 0 {
			registerErr = fmt.Errorf("注册主窗口类失败: %w", callErr)
			return
		}
		registeredName = name
	})
	return registeredName, registerErr
}

// FocusExistingWindow 查找已在运行中的 DevDeck 原生窗口并将其还原置顶。
func FocusExistingWindow() bool {
	cls, err := windows.UTF16PtrFromString(mainWindowClassName)
	if err != nil {
		return false
	}
	hwnd, _, _ := procFindWindowW.Call(uintptr(unsafe.Pointer(cls)), 0)
	if hwnd == 0 {
		return false
	}
	if isWindowIconic(hwnd) {
		_, _, _ = procShowWindow.Call(hwnd, swRestore)
	} else {
		_, _, _ = procShowWindow.Call(hwnd, swShow)
	}
	_, _, _ = procSetForegroundWindow.Call(hwnd)
	return true
}

// RunAppWindow 启动 Windows 原生无边框 WebView2 桌面窗口并运行消息循环。
// 当系统未安装 WebView2 Runtime 时返回 handled=false，由调用方回退至 Edge/Chrome --app 模式。
func RunAppWindow(cfg WindowConfig) (bool, error) {
	if _, err := webviewloader.GetAvailableCoreWebView2BrowserVersionString(""); err != nil {
		log.Printf("未检测到 WebView2 Runtime，回退至浏览器应用窗口模式: %v", err)
		return false, nil
	}

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	_, _, _ = procCoInitializeEx.Call(0, coinitApartmentThreaded)
	defer procCoUninitialize.Call()

	hInstance, _, _ := procGetModuleHandleW.Call(0)
	className, err := ensureWindowClass(hInstance)
	if err != nil {
		return false, err
	}

	title := cfg.Title
	if strings.TrimSpace(title) == "" {
		title = "DevDeck"
	}
	titlePtr, err := windows.UTF16PtrFromString(title)
	if err != nil {
		return false, err
	}

	// 按主屏工作区居中计算初始窗口尺寸（默认 1440x900，小屏自动收敛留边距）。
	winW, winH := int32(1440), int32(900)
	winX, winY := int32(80), int32(48)
	if work, ok := getMonitorWorkArea(0); ok {
		workW := work.Right - work.Left
		workH := work.Bottom - work.Top
		if maxW := workW * 92 / 100; winW > maxW {
			winW = maxW
		}
		if maxH := workH * 92 / 100; winH > maxH {
			winH = maxH
		}
		if winW < 960 && workW >= 960 {
			winW = 960
		}
		if winH < 680 && workH >= 680 {
			winH = 680
		}
		winX = work.Left + (workW-winW)/2
		winY = work.Top + (workH-winH)/2
	}

	hwnd, _, createErr := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(titlePtr)),
		wsOverlappedWindow,
		uintptr(winX),
		uintptr(winY),
		uintptr(winW),
		uintptr(winH),
		0,
		0,
		hInstance,
		0,
	)
	if hwnd == 0 {
		return false, fmt.Errorf("创建原生桌面窗口失败: %w", createErr)
	}

	dpi := getWindowDPI(hwnd)
	bigIconH := loadAppIcon(hInstance, getMetricForDPI(smCxIcon, dpi), getMetricForDPI(smCyIcon, dpi))
	if bigIconH != 0 {
		_, _, _ = procSendMessageW.Call(hwnd, wmSetIcon, iconBig, bigIconH)
		defer func() { _, _, _ = procDestroyIcon.Call(bigIconH) }()
	}
	smIconH := loadAppIcon(hInstance, getMetricForDPI(smCxSmIcon, dpi), getMetricForDPI(smCySmIcon, dpi))
	if smIconH != 0 {
		_, _, _ = procSendMessageW.Call(hwnd, wmSetIcon, iconSmall, smIconH)
		defer func() { _, _, _ = procDestroyIcon.Call(smIconH) }()
	}

	// 开启 Win11 原生圆角与阴影，并立刻触发 WM_NCCALCSIZE 去除系统默认标题栏。
	if procDwmSetWindowAttribute.Find() == nil {
		cornerPref := uint32(dwmWindowCornerRound)
		_, _, _ = procDwmSetWindowAttribute.Call(hwnd, dwmwaWindowCornerPref, uintptr(unsafe.Pointer(&cornerPref)), unsafe.Sizeof(cornerPref))
	}
	if procDwmExtendFrameIntoCA.Find() == nil {
		margins := dwmMargins{Bottom: 1}
		_, _, _ = procDwmExtendFrameIntoCA.Call(hwnd, uintptr(unsafe.Pointer(&margins)))
	}
	_, _, _ = procSetWindowPos.Call(hwnd, 0, 0, 0, 0, 0, swpFrameChanged|swpNoMove|swpNoSize|swpNoZOrder|swpNoActivate)

	dataPath := ""
	if strings.TrimSpace(cfg.DataDir) != "" {
		dataPath = filepath.Join(cfg.DataDir, "webview2")
		_ = os.MkdirAll(dataPath, 0o700)
	}

	chromium := edge.NewChromium()
	chromium.DataPath = dataPath
	chromium.SetErrorCallback(func(err error) {
		log.Printf("WebView2 运行异常: %v\n%s", err, string(debug.Stack()))
	})
	chromium.SetPermission(edge.CoreWebView2PermissionKindClipboardRead, edge.CoreWebView2PermissionStateAllow)

	st := &nativeWindowState{
		hwnd:     hwnd,
		chromium: chromium,
		url:      cfg.URL,
		dark:     true,
	}
	activeWinMu.Lock()
	activeWin = st
	activeWinMu.Unlock()
	defer func() {
		activeWinMu.Lock()
		if activeWin == st {
			activeWin = nil
		}
		activeWinMu.Unlock()
		if st.webview != nil {
			st.webview.Release()
			st.webview = nil
		}
		if st.controller2 != nil {
			releaseCOM(unsafe.Pointer(st.controller2))
			st.controller2 = nil
		}
		if st.controller != nil {
			closeController(st.controller)
			st.controller = nil
		}
		if st.bgBrush != 0 {
			_, _, _ = procDeleteObject.Call(st.bgBrush)
			st.bgBrush = 0
		}
	}()

	applyWindowTheme(st, true)

	chromium.MessageCallback = func(message string, _ *edge.ICoreWebView2, _ *edge.ICoreWebView2WebMessageReceivedEventArgs) {
		handleWebMessage(st, message)
	}
	chromium.ProcessFailedCallback = func(_ *edge.ICoreWebView2, args *edge.ICoreWebView2ProcessFailedEventArgs) {
		kind := edge.COREWEBVIEW2_PROCESS_FAILED_KIND(edge.COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED)
		if args != nil {
			if k, kErr := args.GetProcessFailedKind(); kErr == nil {
				kind = k
			}
		}
		log.Printf("WebView2 子进程异常退出 (kind=%d)，尝试自动恢复页面", kind)
		if !st.closing && st.webview != nil && st.url != "" {
			if navErr := st.webview.Navigate(st.url); navErr != nil {
				log.Printf("WebView2 自动恢复页面失败: %v", navErr)
			}
		}
	}

	if !chromium.Embed(hwnd) {
		_, _, _ = procDestroyWindow.Call(hwnd)
		return false, fmt.Errorf("初始化 WebView2 容器失败")
	}

	st.controller = chromium.GetController()
	if st.controller != nil {
		st.controller2 = st.controller.GetICoreWebView2Controller2()
		if wv, wvErr := st.controller.GetCoreWebView2(); wvErr == nil {
			st.webview = wv
		}
	}

	// 再次应用暗色底色并开启深色友好配置，防止首屏白闪。
	applyWindowTheme(st, true)
	if settings, sErr := chromium.GetSettings(); sErr == nil && settings != nil {
		_ = settings.PutIsStatusBarEnabled(false)
		_ = settings.PutAreDefaultContextMenusEnabled(true)
		_ = settings.PutAreDevToolsEnabled(true)
	}
	_ = chromium.PutIsSwipeNavigationEnabled(false)
	if st.webview != nil {
		if initErr := st.webview.AddScriptToExecuteOnDocumentCreated("window.__devdeckDesktop = true;", nil); initErr != nil {
			log.Printf("注入桌面端标识脚本失败: %v", initErr)
		}
	} else {
		chromium.Init("window.__devdeckDesktop = true;")
	}

	_, _, _ = procShowWindow.Call(hwnd, swShow)
	_, _, _ = procUpdateWindow.Call(hwnd)
	safeSetVisible(st, true)
	safeResize(st)
	if st.webview != nil {
		if navErr := st.webview.Navigate(cfg.URL); navErr != nil {
			log.Printf("加载页面失败: %v", navErr)
		}
	} else {
		chromium.Navigate(cfg.URL)
	}
	_, _, _ = procSetForegroundWindow.Call(hwnd)
	safeFocus(st)

	doneCh := make(chan struct{})
	defer close(doneCh)
	if cfg.CloseCh != nil {
		go func() {
			select {
			case <-cfg.CloseCh:
				_, _, _ = procPostMessageW.Call(hwnd, wmClose, 0, 0)
			case <-doneCh:
			}
		}()
	}

	var msg winMsg
	for {
		r, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(r) <= 0 {
			break
		}
		_, _, _ = procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		_, _, _ = procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}
	return true, nil
}
