/** 关于弹窗顶栏拜耳抖动渐变 WebGL 背景（关闭即完整销毁显存与上下文）。 */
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
uniform vec3 uColorA;
uniform vec3 uColorB;
uniform vec3 uBase;
varying vec2 vUv;

float bayer4(vec2 p) {
  vec2 c = mod(floor(p), 4.0);
  float idx = c.x + c.y * 4.0;
  float v = 0.0;
  if (idx == 0.0) v = 0.0;
  else if (idx == 1.0) v = 8.0;
  else if (idx == 2.0) v = 2.0;
  else if (idx == 3.0) v = 10.0;
  else if (idx == 4.0) v = 12.0;
  else if (idx == 5.0) v = 4.0;
  else if (idx == 6.0) v = 14.0;
  else if (idx == 7.0) v = 6.0;
  else if (idx == 8.0) v = 3.0;
  else if (idx == 9.0) v = 11.0;
  else if (idx == 10.0) v = 1.0;
  else if (idx == 11.0) v = 9.0;
  else if (idx == 12.0) v = 15.0;
  else if (idx == 13.0) v = 7.0;
  else if (idx == 14.0) v = 13.0;
  else v = 5.0;
  return v / 16.0;
}

void main() {
  vec2 pixel = floor(gl_FragCoord.xy / 3.0);
  vec2 uv = vUv;
  float t = uTime * 0.55;
  float wave = sin(uv.x * 5.0 + t) * 0.18 + cos(uv.y * 3.0 - t * 0.8) * 0.12;
  float glow = smoothstep(0.95, 0.05, length((uv - vec2(0.5 + sin(t * 0.4) * 0.16, 0.55 + wave * 0.25)) * vec2(1.0, 1.8)));
  float threshold = bayer4(pixel);
  float dithered = step(threshold, glow * 0.92);
  vec3 tint = mix(uColorA, uColorB, clamp(uv.x * 0.75 + wave * 0.4, 0.0, 1.0));
  vec3 col = mix(uBase, tint, dithered * (0.45 + glow * 0.5));
  gl_FragColor = vec4(col, 1.0);
}
`;

export default function DitherVeil({
  active = true,
  className = '',
}: {
  active?: boolean;
  className?: string;
}) {
  const { enabled, isVivid } = useFxLevel();
  const colors = useThemeColors();
  const colorsRef = useRef(colors);
  colorsRef.current = colors;

  const containerRef = useRef<HTMLDivElement>(null);
  const programRef = useRef<Program | null>(null);
  const rendererRef = useRef<Renderer | null>(null);
  const meshRef = useRef<Mesh | null>(null);
  const contextLostRef = useRef(false);

  const [webglOk, setWebglOk] = useState(() => isWebGLAvailable());
  const [contextLost, setContextLost] = useState(false);
  const [restoreTick, setRestoreTick] = useState(0);

  const runWebgl = active && enabled && webglOk;

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !runWebgl) return;

    let renderer: Renderer | null = null;
    try {
      renderer = new Renderer({
        alpha: false,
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

    const cleanupScene = () => {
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
      const curColors = colorsRef.current;
      geometry = new Triangle(gl);
      program = new Program(gl, {
        vertex: VERT,
        fragment: FRAG,
        depthTest: false,
        depthWrite: false,
        uniforms: {
          uTime: { value: 0 },
          uResolution: { value: [Math.max(1, el.clientWidth), Math.max(1, el.clientHeight)] },
          uColorA: { value: curColors.accentNorm },
          uColorB: { value: curColors.infoNorm },
          uBase: { value: curColors.isDark ? curColors.termBgNorm : curColors.bgNorm },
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
        const w = Math.max(1, el.clientWidth);
        const h = Math.max(1, el.clientHeight);
        renderer.dpr = getFxDpr();
        renderer.setSize(w, h);
        activeProgram.uniforms.uResolution.value = [w, h];
      };
      ro = new ResizeObserver(handleResize);
      ro.observe(el);
      handleResize();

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
  }, [runWebgl, restoreTick]);

  useEffect(() => {
    const p = programRef.current;
    if (!p) return;
    p.uniforms.uColorA.value = colors.accentNorm;
    p.uniforms.uColorB.value = colors.infoNorm;
    p.uniforms.uBase.value = colors.isDark ? colors.termBgNorm : colors.bgNorm;
  }, [colors.accentNorm, colors.infoNorm, colors.isDark, colors.termBgNorm, colors.bgNorm]);

  // 位于关于弹窗内部，传入 ignoreOcclusion 豁免顶层弹窗遮挡停帧信号
  useFxFrameLoop(containerRef, {
    active: runWebgl && !contextLost,
    maxFps: 24,
    ignoreOcclusion: true,
    onFrame: (elapsed) => {
      const r = rendererRef.current;
      const p = programRef.current;
      const mesh = meshRef.current;
      if (!r || !p || !mesh || contextLostRef.current) return;
      p.uniforms.uTime.value = elapsed;
      r.render({ scene: mesh });
    },
  });

  const fallbackGradient = `radial-gradient(ellipse 75% 95% at 50% 45%, color-mix(in srgb, var(--accent) ${
    colors.isDark ? 28 : 16
  }%, transparent), color-mix(in srgb, var(--info) ${
    colors.isDark ? 12 : 8
  }%, transparent) 55%, transparent 100%)`;

  if (!runWebgl) {
    return (
      <div
        aria-hidden="true"
        style={{ background: fallbackGradient }}
        className={`pointer-events-none absolute inset-0 ${className}`}
      />
    );
  }

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      style={{
        opacity: colors.isDark ? (isVivid ? 0.96 : 0.72) : isVivid ? 0.52 : 0.34,
        background: contextLost ? fallbackGradient : undefined,
      }}
      className={`pointer-events-none absolute inset-0 overflow-hidden ${className}`}
    />
  );
}
