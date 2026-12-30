/** 令牌配色的自顶向下体积光束 WebGL 背景。 */
import { useEffect, useRef, useState } from 'react';
import { Mesh, Program, Renderer, Triangle } from 'ogl';
import { getFxDpr, useFxFrameLoop } from './useFxFrameLoop';
import { useFxLevel } from './useFxLevel';
import { useThemeColors } from './useThemeColors';
import { disposeOglScene, isWebGLAvailable } from './webglUtils';

const VERT = `
attribute vec2 position;
varying vec2 vUv;
void main() {
  vUv = position * 0.5 + 0.5;
  gl_Position = vec4(position, 0.0, 1.0);
}
`;

const FRAG = `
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
  const colorsRef = useRef(colors);
  colorsRef.current = colors;

  const containerRef = useRef<HTMLDivElement>(null);
  const programRef = useRef<Program | null>(null);
  const rendererRef = useRef<Renderer | null>(null);
  const meshRef = useRef<Mesh | null>(null);
  const contextLostRef = useRef(false);

  const mouseRef = useRef<[number, number]>([0.5, 0.5]);
  const pointerClientRef = useRef<{ x: number; y: number; dirty: boolean }>({
    x: 0,
    y: 0,
    dirty: false,
  });
  const boundsRef = useRef<{
    left: number;
    top: number;
    width: number;
    height: number;
    dirty: boolean;
  }>({
    left: 0,
    top: 0,
    width: 1,
    height: 1,
    dirty: false,
  });

  const [webglOk, setWebglOk] = useState(() => isWebGLAvailable());
  const [contextLost, setContextLost] = useState(false);
  const [restoreTick, setRestoreTick] = useState(0);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !enabled || !webglOk) return;

    let renderer: Renderer | null = null;
    try {
      renderer = new Renderer({
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'low-power',
        dpr: getFxDpr(),
      });
    } catch {
      setWebglOk(false);
      return;
    }

    const gl = renderer.gl;
    contextLostRef.current = false;
    setContextLost(false);

    gl.clearColor(0, 0, 0, 0);
    gl.canvas.style.width = '100%';
    gl.canvas.style.height = '100%';
    gl.canvas.style.display = 'block';
    el.appendChild(gl.canvas);

    const onContextLost = (e: Event) => {
      e.preventDefault();
      contextLostRef.current = true;
      setContextLost(true);
    };
    const onContextRestored = () => {
      contextLostRef.current = false;
      setContextLost(false);
      setRestoreTick((t) => t + 1);
    };
    gl.canvas.addEventListener('webglcontextlost', onContextLost);
    gl.canvas.addEventListener('webglcontextrestored', onContextRestored);

    let geometry: Triangle | null = null;
    let program: Program | null = null;
    let ro: ResizeObserver | null = null;

    // 指针移动回调仅记录客户端坐标，避免读取布局导致同步重排
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      pointerClientRef.current.x = e.clientX;
      pointerClientRef.current.y = e.clientY;
      pointerClientRef.current.dirty = true;
    };
    const onScroll = () => {
      boundsRef.current.dirty = true;
    };

    const cleanupScene = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('scroll', onScroll, true);
      gl.canvas.removeEventListener('webglcontextlost', onContextLost);
      gl.canvas.removeEventListener('webglcontextrestored', onContextRestored);
      ro?.disconnect();
      if (gl.canvas.parentNode === el) el.removeChild(gl.canvas);
      disposeOglScene({ gl, geometry, program });
      rendererRef.current = null;
      programRef.current = null;
      meshRef.current = null;
    };

    if (gl.isContextLost()) {
      contextLostRef.current = true;
      setContextLost(true);
      return cleanupScene;
    }

    try {
      geometry = new Triangle(gl);
      program = new Program(gl, {
        vertex: VERT,
        fragment: FRAG,
        depthTest: false,
        depthWrite: false,
        transparent: true,
        uniforms: {
          uTime: { value: 0 },
          uResolution: { value: [Math.max(1, el.clientWidth), Math.max(1, el.clientHeight)] },
          uMouse: { value: [0.5, 0.5] },
          uColorA: { value: colorsRef.current.accentNorm },
          uColorB: { value: colorsRef.current.infoNorm },
        },
      });
      if (!(program as { uniformLocations?: unknown }).uniformLocations) {
        if (gl.isContextLost()) {
          contextLostRef.current = true;
          setContextLost(true);
          return cleanupScene;
        }
        cleanupScene();
        setWebglOk(false);
        return;
      }
      const mesh = new Mesh(gl, { geometry, program });
      rendererRef.current = renderer;
      programRef.current = program;
      meshRef.current = mesh;

      const activeProgram = program;
      const handleResize = () => {
        if (!el || !renderer || contextLostRef.current) return;
        const rect = el.getBoundingClientRect();
        const w = Math.max(1, Math.round(rect.width || el.clientWidth || 1));
        const h = Math.max(1, Math.round(rect.height || el.clientHeight || 1));
        boundsRef.current = {
          left: rect.left,
          top: rect.top,
          width: w,
          height: h,
          dirty: false,
        };
        renderer.dpr = getFxDpr();
        renderer.setSize(w, h);
        activeProgram.uniforms.uResolution.value = [w, h];
      };
      ro = new ResizeObserver(handleResize);
      ro.observe(el);
      handleResize();

      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('scroll', onScroll, { passive: true, capture: true });

      // 渲染首帧，避免静止态黑屏
      renderer.render({ scene: mesh });
    } catch {
      if (gl.isContextLost()) {
        contextLostRef.current = true;
        setContextLost(true);
        return cleanupScene;
      }
      cleanupScene();
      setWebglOk(false);
      return;
    }

    return cleanupScene;
  }, [enabled, webglOk, restoreTick]);

  // 主题变化时同步更新着色器色值
  useEffect(() => {
    const p = programRef.current;
    if (!p) return;
    p.uniforms.uColorA.value = colors.accentNorm;
    p.uniforms.uColorB.value = colors.infoNorm;
  }, [colors.accentNorm, colors.infoNorm]);

  useFxFrameLoop(containerRef, {
    active: enabled && webglOk && !contextLost,
    maxFps: 30,
    onFrame: (elapsed) => {
      const r = rendererRef.current;
      const p = programRef.current;
      const mesh = meshRef.current;
      if (!r || !p || !mesh || contextLostRef.current) return;

      const pt = pointerClientRef.current;
      if (pt.dirty) {
        pt.dirty = false;
        const b = boundsRef.current;
        if (b.dirty && containerRef.current) {
          const rect = containerRef.current.getBoundingClientRect();
          b.left = rect.left;
          b.top = rect.top;
          b.width = Math.max(1, rect.width || b.width);
          b.height = Math.max(1, rect.height || b.height);
          b.dirty = false;
        }
        mouseRef.current[0] = Math.max(0, Math.min(1, (pt.x - b.left) / b.width));
        mouseRef.current[1] = Math.max(0, Math.min(1, 1 - (pt.y - b.top) / b.height));
      }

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
      className={`pointer-events-none absolute inset-0 overflow-hidden ${
        contextLost ? 'dv-hero-backdrop' : ''
      } ${className}`}
    />
  );
}
