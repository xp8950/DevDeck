import { lazy, Suspense } from 'react';
import ParticlesField from './fx/ParticlesField';
import { useFxLevel } from './fx/useFxLevel';

const LightRays = lazy(() => import('./fx/LightRays'));

interface Props {
  showRays?: boolean;
}

/** 欢迎页与空态背景层：单 WebGL 光源 + 文字保护柔光罩，vivid 档叠加轻量粒子。 */
export default function BackdropLayer({ showRays = false }: Props) {
  const { enabled, isVivid } = useFxLevel();
  return (
    <div
      className="dv-hero-backdrop pointer-events-none absolute inset-0 overflow-hidden"
      style={{ isolation: 'isolate' }}
      aria-hidden="true"
    >
      {showRays && enabled && (
        <Suspense fallback={null}>
          <LightRays
            opacityDark={isVivid ? 0.52 : 0.32}
            opacityLight={isVivid ? 0.24 : 0.15}
          />
          {isVivid && <ParticlesField count={26} />}
        </Suspense>
      )}
      {/* 文字阅读区柔和对比度保护罩，避免浅暗主题背景喧宾夺主 */}
      <div
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'radial-gradient(ellipse 72% 56% at 50% 42%, color-mix(in srgb, var(--bg) 72%, transparent) 0%, transparent 82%)',
        }}
      />
    </div>
  );
}
