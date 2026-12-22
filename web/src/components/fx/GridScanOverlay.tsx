/** 纯 CSS GPU 合成的蓝图制图线与极细扫描线动画。 */
export default function GridScanOverlay({ opacity = 1 }: { opacity?: number }) {
  return (
    <div
      className="pointer-events-none absolute inset-0 overflow-hidden"
      style={{ opacity, contain: 'strict' }}
      aria-hidden="true"
    >
      {/* 轻量建筑坐标细线 */}
      <div className="dv-blueprint-lines absolute inset-0" />
      {/* 仅在顶部边缘铺设柔和电光蓝渐变晕光 */}
      <div
        className="absolute inset-x-0 top-0 h-56"
        style={{
          background:
            'radial-gradient(65% 100% at 50% 0%, rgba(37, 99, 235, 0.08) 0%, rgba(56, 189, 248, 0.03) 55%, transparent 100%)',
        }}
      />
      {/* GPU 合成扫描线 */}
      <div className="dv-grid-scanline absolute inset-x-0 h-px" />
    </div>
  );
}
