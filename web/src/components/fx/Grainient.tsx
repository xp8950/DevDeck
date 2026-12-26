/**
 * Adapted from React Bits — Grainient (ogl WebGL Shader)
 * Source: https://reactbits.dev/backgrounds/grainient
 * Satin fluid gradient warp with micro film grain dithering to eliminate dark-mode color banding.
 * Uses useThemeColors + useFxFrameLoop (24fps cap, pauses offscreen/hidden).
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
uniform vec3 uBase;
uniform vec3 uColorA;
uniform vec3 uColorB;
uniform float uGrain;
uniform float uIntensity;
varying vec2 vUv;

float hash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  vec2 uv = vUv;
  float aspect = uResolution.x / max(uResolution.y, 1.0);
  vec2 p = (uv - 0.5) * vec2(aspect, 1.0);

  float t = uTime * 0.22;
  vec2 q = p;
  q.x += sin(p.y * 2.1 + t) * 0.22 + cos(p.x * 1.4 - t * 0.7) * 0.14;
  q.y += cos(p.x * 1.9 - t * 0.85) * 0.2 + sin(p.y * 1.6 + t * 0.6) * 0.12;

  float w1 = smoothstep(-0.75, 0.85, q.x * 0.85 + q.y * 0.55);
  float w2 = smoothstep(-0.35, 0.9, sin(length(q) * 2.4 - t) * 0.5 + 0.5);
  vec3 satin = mix(uBase, uColorA, w1 * uIntensity);
  satin = mix(satin, uColorB, w2 * uIntensity * 0.68);

  // 顶部与四角轻微暗角压稳可读性
  float topLift = smoothstep(0.0, 1.0, uv.y) * 0.12 * uIntensity;
  satin = mix(satin, uColorA, topLift);

  float grain = (hash(gl_FragCoord.xy + fract(uTime * 0.37) * 100.0) - 0.5) * uGrain;
  vec3 outCol = clamp(satin + grain, 0.0, 1.0);
  gl_FragColor = vec4(outCol, 1.0);
}
`;

export default function Grainient({
  opacityDark = 0.62,
  opacityLight = 0.42,
  grainAmount = 0.045,
  className = '',
}: {
  opacityDark?: number;
  opacityLight?: number;
  grainAmount?: number;
  className?: string;
}) {
  const { enabled, isVivid } = useFxLevel();
  const colors = useThemeColors();
  const containerRef = useRef<HTMLDivElement>(null);
  const programRef = useRef<Program | null>(null);
  const rendererRef = useRef<Renderer | null>(null);
  const meshRef = useRef<Mesh | null>(null);
  const [webglOk, setWebglOk] = useState(() => isWebGLAvailable());

  useEffect(() => {
    if (!enabled || !webglOk) return;
    const container = containerRef.current;
    if (!container) return;

    let renderer: Renderer | null = null;
    try {
      renderer = new Renderer({
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        dpr: Math.min(getFxDpr(), 1.25),
      });
    } catch {
      setWebglOk(false);
      return;
    }

    const gl = renderer.gl;
    const canvas = gl.canvas as HTMLCanvasElement;
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    container.appendChild(canvas);

    const geometry = new Triangle(gl);
    const program = new Program(gl, {
      vertex: VERT,
      fragment: FRAG,
      uniforms: {
        uTime: { value: 0 },
        uResolution: { value: [1, 1] },
        uBase: { value: colors.isDark ? [0.043, 0.047, 0.059] : [0.965, 0.969, 0.976] },
        uColorA: { value: colors.accent },
        uColorB: { value: colors.info },
        uGrain: { value: grainAmount },
        uIntensity: { value: colors.isDark ? (isVivid ? 0.28 : 0.16) : isVivid ? 0.18 : 0.1 },
      },
    });
    const mesh = new Mesh(gl, { geometry, program });
    rendererRef.current = renderer;
    programRef.current = program;
    meshRef.current = mesh;

    const resize = () => {
      if (!container || !renderer) return;
      const w = Math.max(1, container.clientWidth);
      const h = Math.max(1, container.clientHeight);
      renderer.setSize(w, h);
      program.uniforms.uResolution.value = [w, h];
      renderer.render({ scene: mesh });
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(container);

    return () => {
      ro.disconnect();
      programRef.current = null;
      rendererRef.current = null;
      meshRef.current = null;
      disposeOglRenderer(gl);
      canvas.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, webglOk]);

  useEffect(() => {
    const program = programRef.current;
    if (!program) return;
    program.uniforms.uBase.value = colors.isDark ? [0.043, 0.047, 0.059] : [0.965, 0.969, 0.976];
    program.uniforms.uColorA.value = colors.accent;
    program.uniforms.uColorB.value = colors.info;
    program.uniforms.uGrain.value = grainAmount;
    program.uniforms.uIntensity.value = colors.isDark ? (isVivid ? 0.28 : 0.16) : isVivid ? 0.18 : 0.1;
  }, [colors, grainAmount, isVivid]);

  useFxFrameLoop(containerRef, {
    active: enabled && webglOk,
    maxFps: 24,
    onFrame: (elapsedSec) => {
      const program = programRef.current;
      const renderer = rendererRef.current;
      if (!program || !renderer) return;
      program.uniforms.uTime.value = elapsedSec;
      const mesh = meshRef.current;
      if (mesh) renderer.render({ scene: mesh });
    },
  });

  if (!enabled || !webglOk) return null;

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      className={`pointer-events-none absolute inset-0 overflow-hidden ${className}`}
      style={{ opacity: colors.isDark ? opacityDark : opacityLight }}
    />
  );
}
