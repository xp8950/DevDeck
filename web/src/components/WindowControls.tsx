import {
  closeDesktopWindow,
  minimizeDesktopWindow,
  toggleMaximizeDesktopWindow,
} from '../desktopWindow';

interface Props {
  maximized: boolean;
}

/** Windows 11 一体化无边框顶栏右侧窗口控制按钮（最小化 / 最大化还原 / 关闭）。 */
export default function WindowControls({ maximized }: Props) {
  return (
    <div
      data-no-drag="true"
      className="flex h-full shrink-0 items-center select-none"
      aria-label="窗口控制"
    >
      <span className="ml-1.5 mr-0.5 h-4 w-px bg-line" aria-hidden="true" />
      <button
        type="button"
        onClick={minimizeDesktopWindow}
        title="最小化"
        aria-label="最小化窗口"
        className="inline-flex h-full w-[44px] items-center justify-center text-fg-2 transition-colors hover:bg-fg/10 hover:text-fg active:bg-fg/15"
      >
        <svg viewBox="0 0 11 11" className="h-[11px] w-[11px]" fill="none" aria-hidden="true">
          <path d="M1 5.5H10" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" />
        </svg>
      </button>
      <button
        type="button"
        onClick={toggleMaximizeDesktopWindow}
        title={maximized ? '向下还原' : '最大化'}
        aria-label={maximized ? '向下还原窗口' : '最大化窗口'}
        className="inline-flex h-full w-[44px] items-center justify-center text-fg-2 transition-colors hover:bg-fg/10 hover:text-fg active:bg-fg/15"
      >
        {maximized ? (
          <svg viewBox="0 0 11 11" className="h-[11px] w-[11px]" fill="none" aria-hidden="true">
            <path
              d="M3.2 3.2V2.1C3.2 1.77 3.47 1.5 3.8 1.5H8.9C9.23 1.5 9.5 1.77 9.5 2.1V7.2C9.5 7.53 9.23 7.8 8.9 7.8H7.8"
              stroke="currentColor"
              strokeWidth="1.1"
            />
            <rect
              x="1.5"
              y="3.2"
              width="6.3"
              height="6.3"
              rx="0.8"
              stroke="currentColor"
              strokeWidth="1.1"
            />
          </svg>
        ) : (
          <svg viewBox="0 0 11 11" className="h-[11px] w-[11px]" fill="none" aria-hidden="true">
            <rect
              x="1.5"
              y="1.5"
              width="8"
              height="8"
              rx="1"
              stroke="currentColor"
              strokeWidth="1.15"
            />
          </svg>
        )}
      </button>
      <button
        type="button"
        onClick={closeDesktopWindow}
        title="关闭 DevDeck"
        aria-label="关闭窗口"
        className="inline-flex h-full w-[46px] items-center justify-center text-fg-2 transition-colors hover:bg-[#C42B1C] hover:text-white active:bg-[#B3261E]"
      >
        <svg viewBox="0 0 11 11" className="h-[11px] w-[11px]" fill="none" aria-hidden="true">
          <path
            d="M1.75 1.75L9.25 9.25M9.25 1.75L1.75 9.25"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
        </svg>
      </button>
    </div>
  );
}
