import { lazy, Suspense } from 'react';
import ParticlesField from './fx/ParticlesField';
import { useFxLevel } from './fx/useFxLevel';

const LightRays = lazy(() => import('./fx/LightRays'));
const Grainient = lazy(() => import('./fx/Grainient'));

interface Props {
  showRays?: boolean;
  dotsOpacity?: number;
  scanOpacity?: number;
  gap?: number;
}

/**
 * 欢迎页与低频空态背景层（React Bits Grainient + Particle Rays 组合）：
 * - off 模式：纯静态径向渐变 .dv-hero-backdrop
 * - calm/vivid 模式（showRays）：懒加载 Grainient 防色带颗粒缎面 + LightRays 光束 + ParticlesField 飘浮微粒
 */
export default function BackdropLayer({ showRays = false }: Props) {
  const { enabled, isVivid } = useFxLevel();
  return (
    <div className="dv-hero-backdrop pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
      {showRays && enabled && (
        <Suspense fallback={null}>
          <Grainient opacityDark={isVivid ? 0.56 : 0.36} opacityLight={isVivid ? 0.32 : 0.18} />
          <LightRays
            opacityDark={isVivid ? 0.55 : 0.34}
            opacityLight={isVivid ? 0.22 : 0.14}
          />
          <ParticlesField count={isVivid ? 34 : 18} />
        </Suspense>
      )}
    </div>
  );
}
