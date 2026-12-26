/**
 * Adapted from React Bits — Light Rays (ogl WebGL Shader)
 * Source: https://reactbits.dev/backgrounds/light-rays
 * Top-down volumetric rays colored by DevDeck CSS tokens (--accent / --info).
 * Suspends offscreen/hidden and cleanly releases WebGL context on unmount.
 */
import { useEffect, useRef, useState } from 'react';
import { Mesh, Program, Renderer, Triangle } from 'ogl';
import { getFxDpr, useFxFrameLoop } from './useFxFrameLoop';
import { useFxLevel } from './useFxLevel';
import { useThemeColors } from './useThemeColors';
import { disposeOglRenderer, isWebGLAvailable } from './webglUtils';

const VERT = /* glsl */ `
attribute vec2 position;
varying vec2 vUv;
void main() {
  vUv = position * 0.5 + 0.5;
  gl_Position = vec4(position, 0.0, 1.0);
}
`;

const FRAG = /* glsl */ `
precision mediump float;
uniform float uTime;
uniform vec2 uResolution;
uniform vec2 uMouse;
uniform vec3 uColorA;
uniform vec3 uColorB;
varying vec2 vUv;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float rayValue(vec2 origin, vec2 dir, float seed, float t) {
  vec2 toPt = vUv - origin;
  float len = length(toPt);
  vec2 n = toPt / max(len, 0.0001);
  float angle = atan(n.x, -n.y);
  float cone = smoothstep(1.3, 0.0, abs(angle - (dir.x - 0.5) * 0.45));
  float wave1 = sin(angle * seed + t * 0.55) * 0.5 + 0.5;
  float wave2 = sin(angle * (seed * 1.7) - t * 0.35 + 1.4) * 0.5 + 0.5;
  float rays = pow(wave1 * 0.65 + wave2 * 0.35, 3.0);
  float falloff = smoothstep(1.25, 0.0, len);
  return rays * cone * falloff;
}

void main() {
  vec2 origin = vec2(0.5 + (uMouse.x - 0.5) * 0.14, 1.08);
  float t = uTime * 0.7;
  float r1 = rayValue(origin, uMouse, 11.0, t);
  float r2 = rayValue(origin, uMouse, 17.5, t * 0.8 + 2.1);
  float beam = r1 * 0.65 + r2 * 0.45;
  float topGlow = smoothstep(0.95, 0.0, length((vUv - origin) * vec2(0.85, 1.35)));
  vec3 col = mix(uColorA, uColorB, clamp(vUv.x * 0.8 + sin(t * 0.25) * 0.2, 0.0, 1.0));
  float grain = (hash(gl_FragCoord.xy + fract(uTime)) - 0.5) * 0.03;
  float alpha = clamp(beam * 0.78 + topGlow * 0.48 + grain, 0.0, 1.0);
  gl_FragColor = vec4(col * alpha, alpha);
}
`;

export default function LightRays({
  opacityDark = 0.5,
  opacityLight = 0.2,
  className = '',
}: {
  opacityDark?: number;
  opacityLight?: number;
  className?: string;
}) {
  const { enabled } = useFxLevel();
  const colors = useThemeColors();
  const containerRef = useRef<HTMLDivElement>(null);
  const programRef = useRef<Program | null>(null);
  const rendererRef = useRef<Renderer | null>(null);
  const mouseRef = useRef<[number, number]>([0.5, 0.5]);
  const [webglOk, setWebglOk] = useState(() => isWebGLAvailable());

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !enabled || !webglOk) return;

    let renderer: Renderer | null = null;
    try {
      renderer = new Renderer({ alpha: true, antialias: false, dpr: getFxDpr() });
    } catch {
      setWebglOk(false);
      return;
    }

    const gl = renderer.gl;
    gl.clearColor(0, 0, 0, 0);
    gl.canvas.style.width = '100%';
    gl.canvas.style.height = '100%';
    gl.canvas.style.display = 'block';
    el.appendChild(gl.canvas);

    const geometry = new Triangle(gl);
    const program = new Program(gl, {
      vertex: VERT,
      fragment: FRAG,
      uniforms: {
        uTime: { value: 0 },
        uResolution: { value: [el.clientWidth || 1, el.clientHeight || 1] },
        uMouse: { value: [0.5, 0.5] },
        uColorA: { value: colors.accentNorm },
        uColorB: { value: colors.infoNorm },
      },
      transparent: true,
    });
    const mesh = new Mesh(gl, { geometry, program });
    rendererRef.current = renderer;
    programRef.current = program;

    const handleResize = () => {
      if (!el || !renderer) return;
      const w = Math.max(1, el.clientWidth);
      const h = Math.max(1, el.clientHeight);
      renderer.setSize(w, h);
      program.uniforms.uResolution.value = [w, h];
    };
    const ro = new ResizeObserver(handleResize);
    ro.observe(el);
    handleResize();

    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      const rect = el.getBoundingClientRect();
      mouseRef.current = [
        Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width))),
        Math.max(0, Math.min(1, 1 - (e.clientY - rect.top) / Math.max(1, rect.height))),
      ];
    };
    window.addEventListener('pointermove', onMove, { passive: true });

    // 渲染首帧，避免静止态黑屏
    renderer.render({ scene: mesh });

    const renderHolder = { mesh };
    (rendererRef.current as unknown as { __mesh?: Mesh }).__mesh = renderHolder.mesh;

    return () => {
      window.removeEventListener('pointermove', onMove);
      ro.disconnect();
      if (gl.canvas.parentNode === el) el.removeChild(gl.canvas);
      disposeOglRenderer(gl);
      rendererRef.current = null;
      programRef.current = null;
    };
  }, [enabled, webglOk]);

  // 主题变化时同步更新 uniform 色值
  useEffect(() => {
    const p = programRef.current;
    if (!p) return;
    p.uniforms.uColorA.value = colors.accentNorm;
    p.uniforms.uColorB.value = colors.infoNorm;
  }, [colors.accentNorm, colors.infoNorm]);

  useFxFrameLoop(containerRef, {
    active: enabled && webglOk,
    maxFps: 30,
    onFrame: (elapsed) => {
      const r = rendererRef.current;
      const p = programRef.current;
      const mesh = (r as unknown as { __mesh?: Mesh } | null)?.__mesh;
      if (!r || !p || !mesh) return;
      p.uniforms.uTime.value = elapsed;
      const cur = p.uniforms.uMouse.value as [number, number];
      cur[0] += (mouseRef.current[0] - cur[0]) * 0.08;
      cur[1] += (mouseRef.current[1] - cur[1]) * 0.08;
      r.render({ scene: mesh });
    },
  });

  if (!enabled || !webglOk) {
    return <div className={`dv-hero-backdrop pointer-events-none ${className}`} aria-hidden="true" />;
  }

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      style={{
        opacity: colors.isDark ? opacityDark : opacityLight,
        mixBlendMode: colors.isDark ? 'screen' : 'multiply',
      }}
      className={`pointer-events-none absolute inset-0 overflow-hidden ${className}`}
    />
  );
}
