import DotGrid from './fx/DotGrid';
import GridScanOverlay from './fx/GridScanOverlay';

interface Props {
  dotsOpacity?: number;
  scanOpacity?: number;
  gap?: number;
}

export default function BackdropLayer({
  dotsOpacity = 1,
  scanOpacity = 1,
  gap = 28,
}: Props) {
  return (
    <div className="pointer-events-none absolute inset-0 bg-[var(--dv-canvas)]" aria-hidden="true">
      <GridScanOverlay opacity={scanOpacity} />
      <div className="absolute inset-0" style={{ opacity: dotsOpacity }}>
        <DotGrid gap={gap} />
      </div>
    </div>
  );
}
