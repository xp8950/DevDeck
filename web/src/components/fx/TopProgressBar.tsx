/** 2px 顶部无感刷新进度条：保留已有内容的同时提示后台加载中。 */
interface Props {
  visible: boolean;
  ariaLabel?: string;
  className?: string;
}

export default function TopProgressBar({
  visible,
  ariaLabel = '正在刷新数据',
  className = '',
}: Props) {
  if (!visible) return null;
  return (
    <div
      role="progressbar"
      aria-label={ariaLabel}
      aria-busy="true"
      className={`pointer-events-none absolute inset-x-0 top-0 z-20 h-[2px] overflow-hidden bg-accent-soft ${className}`}
    >
      <div className="dv-indeterminate-bar h-full w-2/5 rounded-full bg-accent" />
    </div>
  );
}
