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
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"

	"devdeck/internal/procutil"

	"github.com/wailsapp/go-webview2/pkg/edge"
	"github.com/wailsapp/go-webview2/webviewloader"
	"golang.org/x/sys/windows"
)

const (
	mainWindowClassName = "DevDeckMainWindowClass"

	wsOverlappedWindow = 0x00CF0000

	csHRedraw = 0x0002
	csVRedraw = 0x0001

	swHide     = 0
	swShow     = 5
	swMinimize = 6
	swRestore  = 9
	swMaximize = 3

	swpNoSize       = 0x0001
	swpNoMove       = 0x0002
	swpNoZOrder     = 0x0004
	swpNoActivate   = 0x0010
	swpFrameChanged = 0x0020

	wmDestroy         = 0x0002
	wmMove            = 0x0003
	wmSize            = 0x0005
	wmActivate        = 0x0006
	wmClose           = 0x0010
	wmQueryEndSession = 0x0011
	wmEraseBkgnd      = 0x0014
	wmEndSession      = 0x0016
	wmShowWindow      = 0x0018
	wmGetMinMaxInfo   = 0x0024
	wmSetIcon         = 0x0080
	wmNcCalcSize      = 0x0083
	wmNcLButtonDown   = 0x00A1
	wmLButtonUp       = 0x0202
	wmLButtonDblClk   = 0x0203
	wmRButtonUp       = 0x0205
	wmMoving          = 0x0216
	wmDpiChanged      = 0x02E0
	wmAppAction       = 0x8001
	wmTrayCallback    = 0x8002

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
	winActionTrayOn         = 11
	winActionTrayOff        = 12
	winActionForceClose     = 13
	winActionShowAlert      = 14
	winActionRestore        = 15
	winActionSyncAlert      = 16
	winActionTrimMemory     = 17

	backgroundTrimDelay       = 20 * time.Second
	webViewMemoryTargetNormal = 0
	webViewMemoryTargetLow    = 1
	wv19PutMemoryTargetSlot   = 120

	// Win32 系统托盘常量（Shell_NotifyIconW 与右键菜单）。
	nimAdd              = 0x00000000
	nimModify           = 0x00000001
	nimDelete           = 0x00000002
	nifMessage          = 0x00000001
	nifIcon             = 0x00000002
	nifTip              = 0x00000004
	nifInfo             = 0x00000010
	niifWarning         = 0x00000002
	ninBalloonUserClick = 0x0405
	mfString            = 0x00000000
	mfSeparator         = 0x00000800
	tpmRightButton      = 0x0002
	tpmBottomAlign      = 0x0020
	tpmReturnCmd        = 0x0100
	trayIconUID         = 1
	trayMenuOpen        = 1
	trayMenuExit        = 2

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
	modShell32  = windows.NewLazySystemDLL("shell32.dll")

	procGetModuleHandleW         = modKernel32.NewProc("GetModuleHandleW")
	procRegisterClassExW         = modUser32.NewProc("RegisterClassExW")
	procCreateWindowExW          = modUser32.NewProc("CreateWindowExW")
	procDefWindowProcW           = modUser32.NewProc("DefWindowProcW")
	procShowWindow               = modUser32.NewProc("ShowWindow")
	procUpdateWindow             = modUser32.NewProc("UpdateWindow")
	procDestroyWindow            = modUser32.NewProc("DestroyWindow")
	procGetMessageW              = modUser32.NewProc("GetMessageW")
	procTranslateMessage         = modUser32.NewProc("TranslateMessage")
	procDispatchMessageW         = modUser32.NewProc("DispatchMessageW")
	procPostQuitMessage          = modUser32.NewProc("PostQuitMessage")
	procPostMessageW             = modUser32.NewProc("PostMessageW")
	procSendMessageW             = modUser32.NewProc("SendMessageW")
	procReleaseCapture           = modUser32.NewProc("ReleaseCapture")
	procSetWindowPos             = modUser32.NewProc("SetWindowPos")
	procGetClientRect            = modUser32.NewProc("GetClientRect")
	procFillRect                 = modUser32.NewProc("FillRect")
	procIsZoomed                 = modUser32.NewProc("IsZoomed")
	procIsIconic                 = modUser32.NewProc("IsIconic")
	procIsWindowVisible          = modUser32.NewProc("IsWindowVisible")
	procIsWindowEnabled          = modUser32.NewProc("IsWindowEnabled")
	procFindWindowExW            = modUser32.NewProc("FindWindowExW")
	procGetWindowThreadProcessId = modUser32.NewProc("GetWindowThreadProcessId")
	procAllowSetForegroundWindow = modUser32.NewProc("AllowSetForegroundWindow")
	procSetForegroundWindow      = modUser32.NewProc("SetForegroundWindow")
	procLoadImageW               = modUser32.NewProc("LoadImageW")
	procDestroyIcon              = modUser32.NewProc("DestroyIcon")
	procLoadCursorW              = modUser32.NewProc("LoadCursorW")
	procGetSystemMetrics         = modUser32.NewProc("GetSystemMetrics")
	procGetSystemMetricsForDpi   = modUser32.NewProc("GetSystemMetricsForDpi")
	procGetDpiForWindow          = modUser32.NewProc("GetDpiForWindow")
	procMonitorFromWindow        = modUser32.NewProc("MonitorFromWindow")
	procMonitorFromPoint         = modUser32.NewProc("MonitorFromPoint")
	procGetMonitorInfoW          = modUser32.NewProc("GetMonitorInfoW")
	procCreateSolidBrush         = modGdi32.NewProc("CreateSolidBrush")
	procDeleteObject             = modGdi32.NewProc("DeleteObject")
	procDwmSetWindowAttribute    = modDwmapi.NewProc("DwmSetWindowAttribute")
	procDwmExtendFrameIntoCA     = modDwmapi.NewProc("DwmExtendFrameIntoClientArea")
	procCoInitializeEx           = modOle32.NewProc("CoInitializeEx")
	procCoUninitialize           = modOle32.NewProc("CoUninitialize")
	procShellNotifyIconW         = modShell32.NewProc("Shell_NotifyIconW")
	procRegisterWindowMessageW   = modUser32.NewProc("RegisterWindowMessageW")
	procCreatePopupMenu          = modUser32.NewProc("CreatePopupMenu")
	procAppendMenuW              = modUser32.NewProc("AppendMenuW")
	procTrackPopupMenu           = modUser32.NewProc("TrackPopupMenu")
	procDestroyMenu              = modUser32.NewProc("DestroyMenu")
	procGetCursorPos             = modUser32.NewProc("GetCursorPos")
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

type winGUID struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

// notifyIconDataW 对应 Windows x64 的 NOTIFYICONDATAW 结构（976 字节）。
type notifyIconDataW struct {
	CbSize            uint32
	HWnd              uintptr
	UID               uint32
	UFlags            uint32
	UCallbackMessage  uint32
	HIcon             uintptr
	SzTip             [128]uint16
	DwState           uint32
	DwStateMask       uint32
	SzInfo            [256]uint16
	UVersionOrTimeout uint32
	SzInfoTitle       [64]uint16
	DwInfoFlags       uint32
	GuidItem          winGUID
	HBalloonIcon      uintptr
}

type nativeWindowState struct {
	hwnd              uintptr
	chromium          *edge.Chromium
	controller        *edge.ICoreWebView2Controller
	controller2       *edge.ICoreWebView2Controller2
	webview           *edge.ICoreWebView2
	url               string
	dark              bool
	visible           bool
	ready             bool
	closing           atomic.Bool
	forceQuit         bool
	closeToTray       bool
	trayAdded         bool
	inTrayMenu        bool
	trayIcon          uintptr
	taskbarCreatedMsg uint32
	lastZoomed        bool
	bgBrush           uintptr

	alertMu        sync.Mutex
	alertSeq       uint64
	queuedSeq      uint64
	balloonTitle   string
	balloonBody    string
	lastAlertWfID  string
	lastAlertRunID string
	queuedWfID     string
	queuedRunID    string

	onBackgroundTrim func()
	trimDelay        time.Duration
	postAction       func(hwnd, action uintptr)
	trimMu           sync.Mutex
	trimTimer        *time.Timer
	trimSeq          uint64
	trimPending      bool
	trimRunning      atomic.Bool
}

var iidICoreWebView2_19 = windows.GUID{
	Data1: 0x6921F954,
	Data2: 0x79B0,
	Data3: 0x437F,
	Data4: [8]byte{0xA9, 0x97, 0xC8, 0x58, 0x11, 0x89, 0x7C, 0x68},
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

// callCOM 包装 COM 虚表调用并标记指针参数逃逸至堆，防止 STA 消息或回调重入引发 Go 栈扩容导致栈上输出地址失效。
//
//go:uintptrescapes
func callCOM(fn uintptr, args ...uintptr) uintptr {
	r1, _, _ := syscall.SyscallN(fn, args...)
	return r1
}

// releaseCOM 调用任意 COM 接口的 IUnknown::Release（vtable 槽位 2）。
func releaseCOM(obj unsafe.Pointer) {
	if obj == nil {
		return
	}
	vtbl := *(*[3]uintptr)(*(*unsafe.Pointer)(obj))
	if vtbl[2] != 0 {
		_ = callCOM(vtbl[2], uintptr(obj))
	}
}

// closeController 调用 ICoreWebView2Controller::Close（vtable 槽位 24）并释放 COM 引用，确保窗口关闭时立即回收 WebView2 宿主与子进程句柄。
func closeController(ctrl *edge.ICoreWebView2Controller) {
	if ctrl == nil {
		return
	}
	obj := unsafe.Pointer(ctrl)
	vtbl := *(*[26]uintptr)(*(*unsafe.Pointer)(obj))
	if vtbl[24] != 0 {
		_ = callCOM(vtbl[24], uintptr(obj))
	}
	ctrl.Release()
}

// setWebViewMemoryTargetLow 在主 STA UI 线程上通过 ICoreWebView2_19::put_MemoryUsageTargetLevel 切换 WebView2 内存目标级别；旧版 Runtime 不支持时静默跳过。
func setWebViewMemoryTargetLow(wv *edge.ICoreWebView2, low bool) {
	if wv == nil {
		return
	}
	wvObj := unsafe.Pointer(wv)
	unkVtblPtr := *(*unsafe.Pointer)(wvObj)
	if unkVtblPtr == nil {
		return
	}
	unkVtbl := *(*[3]uintptr)(unkVtblPtr)
	if unkVtbl[0] == 0 {
		return
	}
	var wv19 unsafe.Pointer
	hr := callCOM(
		unkVtbl[0],
		uintptr(wvObj),
		uintptr(unsafe.Pointer(&iidICoreWebView2_19)),
		uintptr(unsafe.Pointer(&wv19)),
	)
	if hr != 0 || wv19 == nil {
		if wv19 != nil {
			releaseCOM(wv19)
		}
		return
	}
	defer releaseCOM(wv19)

	vtbl19Ptr := *(*unsafe.Pointer)(wv19)
	if vtbl19Ptr == nil {
		return
	}
	vtbl19 := *(*[121]uintptr)(vtbl19Ptr)
	if vtbl19[wv19PutMemoryTargetSlot] == 0 {
		return
	}
	level := uintptr(webViewMemoryTargetNormal)
	if low {
		level = webViewMemoryTargetLow
	}
	_ = callCOM(vtbl19[wv19PutMemoryTargetSlot], uintptr(wv19), level)
}

func postWindowAction(st *nativeWindowState, action uintptr) {
	if st == nil || st.hwnd == 0 {
		return
	}
	if st.postAction != nil {
		st.postAction(st.hwnd, action)
		return
	}
	_, _, _ = procPostMessageW.Call(st.hwnd, wmAppAction, action, 0)
}

func cancelBackgroundTrimTimer(st *nativeWindowState) {
	if st == nil {
		return
	}
	st.trimMu.Lock()
	st.trimSeq++
	st.trimPending = false
	if st.trimTimer != nil {
		st.trimTimer.Stop()
		st.trimTimer = nil
	}
	st.trimMu.Unlock()
}

func scheduleBackgroundTrimTimer(st *nativeWindowState) {
	if st == nil || st.hwnd == 0 {
		return
	}
	delay := st.trimDelay
	if delay <= 0 {
		delay = backgroundTrimDelay
	}
	st.trimMu.Lock()
	st.trimSeq++
	st.trimPending = false
	if st.trimTimer != nil {
		st.trimTimer.Stop()
	}
	seq := st.trimSeq
	st.trimTimer = time.AfterFunc(delay, func() {
		st.trimMu.Lock()
		if st.trimSeq != seq {
			st.trimMu.Unlock()
			return
		}
		st.trimPending = true
		st.trimTimer = nil
		st.trimMu.Unlock()
		postWindowAction(st, winActionTrimMemory)
	})
	st.trimMu.Unlock()
}

// safeSetVisible 切换 WebView2 可见性，隐藏或最小化满防抖窗口后降低内存目标并触发全栈后台回收。
func safeSetVisible(st *nativeWindowState, visible bool) {
	if st == nil || st.closing.Load() || st.controller == nil || st.visible == visible {
		return
	}
	if err := st.controller.PutIsVisible(visible); err != nil {
		log.Printf("切换 WebView2 可见状态(%v)失败: %v", visible, err)
		return
	}
	st.visible = visible
	if visible {
		cancelBackgroundTrimTimer(st)
		setWebViewMemoryTargetLow(st.webview, false)
	} else {
		scheduleBackgroundTrimTimer(st)
	}
}

// safeResize 直接调用底层 PutBounds 更新视口，避免 go-webview2 包装层在瞬态错误时调用 os.Exit(1)。
func safeResize(st *nativeWindowState) {
	if st == nil || st.closing.Load() || st.hwnd == 0 || st.controller == nil {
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
	if st == nil || st.closing.Load() || st.hwnd == 0 || st.controller == nil || !st.visible {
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
	if st == nil || st.closing.Load() || st.webview == nil {
		return
	}
	if err := st.webview.ExecuteScript(script, nil); err != nil && !errors.Is(err, windows.ERROR_IO_PENDING) {
		log.Printf("执行 WebView2 脚本失败: %v", err)
	}
}

func applyWindowTheme(st *nativeWindowState, dark bool) {
	if st == nil || st.closing.Load() || st.hwnd == 0 {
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
	if st == nil || st.closing.Load() || st.hwnd == 0 {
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
	procutil.HideConsole(cmd)
	if err := cmd.Start(); err == nil {
		_ = cmd.Process.Release()
	}
}

func copyUTF16Fixed(dst []uint16, s string) {
	clear(dst)
	if len(dst) <= 1 || s == "" {
		return
	}
	enc := utf16.Encode([]rune(s))
	limit := min(len(enc), len(dst)-1)
	if limit > 0 && enc[limit-1] >= 0xD800 && enc[limit-1] <= 0xDBFF {
		limit--
	}
	copy(dst[:limit], enc[:limit])
}

func addOrRestoreTrayIcon(st *nativeWindowState) {
	if st == nil || st.closing.Load() || st.hwnd == 0 || st.trayIcon == 0 {
		return
	}
	var nid notifyIconDataW
	nid.CbSize = uint32(unsafe.Sizeof(nid))
	nid.HWnd = st.hwnd
	nid.UID = trayIconUID
	nid.UFlags = nifMessage | nifIcon | nifTip
	nid.UCallbackMessage = wmTrayCallback
	nid.HIcon = st.trayIcon
	copyUTF16Fixed(nid.SzTip[:], "DevDeck")
	if st.trayAdded {
		ok, _, _ := procShellNotifyIconW.Call(nimModify, uintptr(unsafe.Pointer(&nid)))
		if ok == 0 {
			ok, _, _ = procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&nid)))
		}
		st.trayAdded = ok != 0
		return
	}
	ok, _, _ := procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&nid)))
	st.trayAdded = ok != 0
}

func removeTrayIcon(st *nativeWindowState) {
	if st == nil || !st.trayAdded || st.hwnd == 0 {
		return
	}
	var nid notifyIconDataW
	nid.CbSize = uint32(unsafe.Sizeof(nid))
	nid.HWnd = st.hwnd
	nid.UID = trayIconUID
	_, _, _ = procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&nid)))
	st.trayAdded = false
}

func showPendingTrayBalloon(st *nativeWindowState) {
	if st == nil || !st.ready || st.closing.Load() || st.hwnd == 0 {
		return
	}
	if !st.trayAdded {
		addOrRestoreTrayIcon(st)
	}
	if !st.trayAdded {
		return
	}
	st.alertMu.Lock()
	title := st.balloonTitle
	body := st.balloonBody
	st.balloonTitle = ""
	st.balloonBody = ""
	st.alertMu.Unlock()
	if title == "" && body == "" {
		return
	}

	var nid notifyIconDataW
	nid.CbSize = uint32(unsafe.Sizeof(nid))
	nid.HWnd = st.hwnd
	nid.UID = trayIconUID
	nid.UFlags = nifInfo
	nid.DwInfoFlags = niifWarning
	copyUTF16Fixed(nid.SzInfoTitle[:], title)
	copyUTF16Fixed(nid.SzInfo[:], body)
	if ok, _, _ := procShellNotifyIconW.Call(nimModify, uintptr(unsafe.Pointer(&nid))); ok == 0 {
		st.trayAdded = false
		addOrRestoreTrayIcon(st)
		if st.trayAdded {
			_, _, _ = procShellNotifyIconW.Call(nimModify, uintptr(unsafe.Pointer(&nid)))
		}
	}
}

func restoreWindowFromTray(st *nativeWindowState) {
	if st == nil || !st.ready || st.closing.Load() || st.hwnd == 0 {
		return
	}
	if isWindowIconic(st.hwnd) {
		_, _, _ = procShowWindow.Call(st.hwnd, swRestore)
	}
	if !isWindowVisible(st.hwnd) {
		_, _, _ = procShowWindow.Call(st.hwnd, swShow)
	}
	safeSetVisible(st, true)
	safeResize(st)
	notifyWindowMaximizedState(st)
	_, _, _ = procSetForegroundWindow.Call(st.hwnd)
	safeFocus(st)
}

func promoteAlertToQueuedNav(st *nativeWindowState) {
	if st == nil {
		return
	}
	st.alertMu.Lock()
	if st.lastAlertWfID != "" {
		st.alertSeq++
		st.queuedSeq = st.alertSeq
		st.queuedWfID = st.lastAlertWfID
		st.queuedRunID = st.lastAlertRunID
		st.lastAlertWfID = ""
		st.lastAlertRunID = ""
	}
	st.alertMu.Unlock()
}

func ackQueuedAlertNav(st *nativeWindowState, seq uint64) {
	if st == nil || seq == 0 {
		return
	}
	st.alertMu.Lock()
	if st.queuedSeq == seq {
		st.queuedWfID = ""
		st.queuedRunID = ""
		st.queuedSeq = 0
	}
	st.alertMu.Unlock()
}

func flushQueuedAlertNav(st *nativeWindowState) {
	if st == nil || st.closing.Load() || st.webview == nil {
		return
	}
	st.alertMu.Lock()
	seq := st.queuedSeq
	wfID := st.queuedWfID
	runID := st.queuedRunID
	st.alertMu.Unlock()
	if wfID == "" || seq == 0 {
		return
	}

	script := fmt.Sprintf(
		`(function(seq,wf,run){if(!window.__devdeckNavigateAlert||window.__devdeckLastAlertSeq===seq)return;window.__devdeckLastAlertSeq=seq;window.__devdeckNavigateAlert(wf,run);window.chrome&&window.chrome.webview&&window.chrome.webview.postMessage("win:alert:ack:"+seq);})(%d,%s,%s)`,
		seq, strconv.Quote(wfID), strconv.Quote(runID),
	)
	safeEval(st, script)
}

func showTrayContextMenu(st *nativeWindowState) {
	if st == nil || st.closing.Load() || st.hwnd == 0 || st.inTrayMenu {
		return
	}
	st.inTrayMenu = true
	defer func() { st.inTrayMenu = false }()
	menu, _, _ := procCreatePopupMenu.Call()
	if menu == 0 {
		return
	}
	defer func() { _, _, _ = procDestroyMenu.Call(menu) }()

	openText, err1 := windows.UTF16PtrFromString("打开 DevDeck")
	exitText, err2 := windows.UTF16PtrFromString("退出")
	if err1 != nil || err2 != nil {
		return
	}
	_, _, _ = procAppendMenuW.Call(menu, mfString, trayMenuOpen, uintptr(unsafe.Pointer(openText)))
	_, _, _ = procAppendMenuW.Call(menu, mfSeparator, 0, 0)
	_, _, _ = procAppendMenuW.Call(menu, mfString, trayMenuExit, uintptr(unsafe.Pointer(exitText)))

	var pt winPoint
	_, _, _ = procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	_, _, _ = procSetForegroundWindow.Call(st.hwnd)
	cmd, _, _ := procTrackPopupMenu.Call(
		menu,
		tpmRightButton|tpmBottomAlign|tpmReturnCmd,
		uintptr(pt.X),
		uintptr(pt.Y),
		0,
		st.hwnd,
		0,
	)
	// 发送空消息促使系统立即收起托盘菜单焦点。
	_, _, _ = procPostMessageW.Call(st.hwnd, 0, 0, 0)

	switch cmd {
	case trayMenuOpen:
		restoreWindowFromTray(st)
	case trayMenuExit:
		st.forceQuit = true
		_, _, _ = procPostMessageW.Call(st.hwnd, wmClose, 0, 0)
	}
}

// NotifyWorkflowAlert 向 Windows 系统托盘投递一条巡检异常通知；用户点击通知后自动唤醒窗口并跳转至对应运行页。
func NotifyWorkflowAlert(title, body, workflowID, runID string) {
	activeWinMu.Lock()
	st := activeWin
	activeWinMu.Unlock()
	if st == nil || st.closing.Load() || st.hwnd == 0 {
		return
	}
	st.alertMu.Lock()
	st.balloonTitle = strings.TrimSpace(title)
	st.balloonBody = strings.TrimSpace(body)
	st.lastAlertWfID = strings.TrimSpace(workflowID)
	st.lastAlertRunID = strings.TrimSpace(runID)
	st.alertMu.Unlock()
	_, _, _ = procPostMessageW.Call(st.hwnd, wmAppAction, winActionShowAlert, 0)
}

func parseWindowBridgeAction(msg string) (uintptr, bool) {
	switch msg {
	case "win:minimize":
		return winActionMinimize, true
	case "win:maximize":
		return winActionToggleMaximize, true
	case "win:close":
		return winActionClose, true
	case "win:drag":
		return winActionDrag, true
	case "win:resize:top":
		return winActionResizeTop, true
	case "win:resize:topleft":
		return winActionResizeTopLeft, true
	case "win:resize:topright":
		return winActionResizeTopRight, true
	case "win:theme:dark":
		return winActionThemeDark, true
	case "win:theme:light":
		return winActionThemeLight, true
	case "win:sync":
		return winActionSyncState, true
	case "win:sync-alert":
		return winActionSyncAlert, true
	case "win:tray:on":
		return winActionTrayOn, true
	case "win:tray:off":
		return winActionTrayOff, true
	default:
		return 0, false
	}
}

func handleWebMessage(st *nativeWindowState, msg string) {
	if st == nil || st.closing.Load() || st.hwnd == 0 {
		return
	}
	if strings.HasPrefix(msg, "win:open:") {
		openValidatedExternalURL(strings.TrimPrefix(msg, "win:open:"))
		return
	}
	if strings.HasPrefix(msg, "win:alert:ack:") {
		rawSeq := strings.TrimSpace(strings.TrimPrefix(msg, "win:alert:ack:"))
		if seq, err := strconv.ParseUint(rawSeq, 10, 64); err == nil {
			ackQueuedAlertNav(st, seq)
		}
		return
	}
	action, ok := parseWindowBridgeAction(msg)
	if !ok {
		return
	}
	_, _, _ = procPostMessageW.Call(st.hwnd, wmAppAction, action, 0)
}

func executeWindowAction(st *nativeWindowState, action uintptr) {
	if st == nil || st.closing.Load() || st.hwnd == 0 {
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
	case winActionSyncAlert:
		flushQueuedAlertNav(st)
	case winActionTrayOn:
		st.closeToTray = true
	case winActionTrayOff:
		st.closeToTray = false
	case winActionForceClose:
		st.forceQuit = true
		_, _, _ = procPostMessageW.Call(st.hwnd, wmClose, 0, 0)
	case winActionShowAlert:
		showPendingTrayBalloon(st)
	case winActionRestore:
		restoreWindowFromTray(st)
	case winActionTrimMemory:
		st.trimMu.Lock()
		pending := st.trimPending
		st.trimPending = false
		st.trimMu.Unlock()
		if !pending || st.visible || st.closing.Load() {
			return
		}
		setWebViewMemoryTargetLow(st.webview, true)
		if fn := st.onBackgroundTrim; fn != nil {
			if st.trimRunning.CompareAndSwap(false, true) {
				go func() {
					defer st.trimRunning.Store(false)
					fn()
				}()
			}
		}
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
		if st != nil && !st.closing.Load() && st.controller != nil {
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
		if st != nil && !st.closing.Load() && st.controller != nil && st.visible {
			_ = st.controller.NotifyParentWindowPositionChanged()
		}

	case wmActivate:
		activeState := wParam & 0xFFFF
		minimized := (wParam >> 16) != 0
		if st != nil && !st.closing.Load() && activeState != waInactive && !minimized {
			safeFocus(st)
		}

	case wmShowWindow:
		if st != nil && !st.closing.Load() && st.controller != nil {
			if wParam != 0 {
				safeSetVisible(st, true)
				safeResize(st)
			} else {
				safeSetVisible(st, false)
			}
		}
		return 0

	case wmTrayCallback:
		if st != nil && !st.closing.Load() {
			switch uint32(lParam & 0xFFFF) {
			case wmLButtonUp, wmLButtonDblClk:
				restoreWindowFromTray(st)
			case ninBalloonUserClick:
				promoteAlertToQueuedNav(st)
				restoreWindowFromTray(st)
				flushQueuedAlertNav(st)
			case wmRButtonUp:
				showTrayContextMenu(st)
			}
		}
		return 0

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

	case wmQueryEndSession:
		if st != nil {
			st.forceQuit = true
		}
		return 1

	case wmEndSession:
		if st != nil {
			if wParam != 0 {
				st.forceQuit = true
				removeTrayIcon(st)
				_, _, _ = procPostMessageW.Call(hwnd, wmClose, 0, 0)
			} else if !st.closing.Load() {
				st.forceQuit = false
			}
		}
		return 0

	case wmClose:
		if st != nil {
			if !st.ready {
				st.closing.Store(true)
				return 0
			}
			if st.closeToTray && !st.forceQuit && st.trayAdded && isWindowVisible(hwnd) {
				safeSetVisible(st, false)
				_, _, _ = procShowWindow.Call(hwnd, swHide)
				return 0
			}
			st.closing.Store(true)
			activeWinMu.Lock()
			if activeWin == st {
				activeWin = nil
			}
			activeWinMu.Unlock()
			cancelBackgroundTrimTimer(st)
			removeTrayIcon(st)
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
		if st != nil {
			removeTrayIcon(st)
		}
		_, _, _ = procPostQuitMessage.Call(0)
		return 0
	}

	if st != nil && st.ready && st.taskbarCreatedMsg != 0 && msg == st.taskbarCreatedMsg && !st.closing.Load() {
		st.trayAdded = false
		addOrRestoreTrayIcon(st)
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

// FocusExistingWindow 按目标进程 PID 查找已在运行中的 DevDeck 原生窗口，授予前台激活权限并异步投递还原指令。
func FocusExistingWindow(targetPID int) bool {
	if targetPID <= 0 {
		return false
	}
	cls, err := windows.UTF16PtrFromString(mainWindowClassName)
	if err != nil {
		return false
	}
	var prev uintptr
	for {
		hwnd, _, _ := procFindWindowExW.Call(0, prev, uintptr(unsafe.Pointer(cls)), 0)
		if hwnd == 0 {
			return false
		}
		var winPID uint32
		_, _, _ = procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&winPID)))
		if int(winPID) != targetPID {
			prev = hwnd
			continue
		}
		_, _, _ = procAllowSetForegroundWindow.Call(uintptr(winPID))
		ok, _, _ := procPostMessageW.Call(hwnd, wmAppAction, winActionRestore, 0)
		return ok != 0
	}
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

	hr, _, _ := procCoInitializeEx.Call(0, coinitApartmentThreaded)
	if int32(hr) >= 0 {
		defer procCoUninitialize.Call()
	}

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

	var taskbarCreated uint32
	if tbMsgName, tbErr := windows.UTF16PtrFromString("TaskbarCreated"); tbErr == nil {
		m, _, _ := procRegisterWindowMessageW.Call(uintptr(unsafe.Pointer(tbMsgName)))
		taskbarCreated = uint32(m)
	}
	trayIconH := smIconH
	if trayIconH == 0 {
		trayIconH = bigIconH
	}

	st := &nativeWindowState{
		hwnd:              hwnd,
		chromium:          chromium,
		url:               cfg.URL,
		dark:              true,
		closeToTray:       true,
		trayIcon:          trayIconH,
		taskbarCreatedMsg: taskbarCreated,
		onBackgroundTrim:  cfg.OnBackgroundTrim,
	}
	activeWinMu.Lock()
	activeWin = st
	activeWinMu.Unlock()
	defer func() {
		cancelBackgroundTrimTimer(st)
		removeTrayIcon(st)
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
		if env := chromium.Environment(); env != nil {
			releaseCOM(unsafe.Pointer(env))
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
		if !st.closing.Load() && st.webview != nil && st.url != "" {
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
	if st.closing.Load() {
		_, _, _ = procDestroyWindow.Call(hwnd)
		return true, nil
	}
	if st.controller == nil || st.webview == nil {
		_, _, _ = procDestroyWindow.Call(hwnd)
		return false, fmt.Errorf("获取 WebView2 核心控制器失败")
	}
	st.ready = true

	// 再次应用暗色底色并开启深色友好配置，防止首屏白闪。
	applyWindowTheme(st, true)
	if settings, sErr := chromium.GetSettings(); sErr == nil && settings != nil {
		_ = settings.PutIsStatusBarEnabled(false)
		_ = settings.PutAreDefaultContextMenusEnabled(true)
		_ = settings.PutAreDevToolsEnabled(true)
		if s6 := settings.GetICoreWebView2Settings6(); s6 != nil {
			_ = s6.PutIsSwipeNavigationEnabled(false)
			releaseCOM(unsafe.Pointer(s6))
		}
		releaseCOM(unsafe.Pointer(settings))
	}
	if initErr := st.webview.AddScriptToExecuteOnDocumentCreated("window.__devdeckDesktop = true;", nil); initErr != nil {
		log.Printf("注入桌面端标识脚本失败: %v", initErr)
	}

	addOrRestoreTrayIcon(st)
	showPendingTrayBalloon(st)
	_, _, _ = procShowWindow.Call(hwnd, swShow)
	_, _, _ = procUpdateWindow.Call(hwnd)
	safeSetVisible(st, true)
	safeResize(st)
	if navErr := st.webview.Navigate(cfg.URL); navErr != nil {
		log.Printf("加载页面失败: %v", navErr)
	}
	_, _, _ = procSetForegroundWindow.Call(hwnd)
	safeFocus(st)

	doneCh := make(chan struct{})
	defer close(doneCh)
	if cfg.CloseCh != nil {
		go func() {
			select {
			case <-cfg.CloseCh:
				_, _, _ = procPostMessageW.Call(hwnd, wmAppAction, winActionForceClose, 0)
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
