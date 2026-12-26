let cachedWebglSupport: boolean | null = null;

export function isWebGLAvailable(): boolean {
  if (cachedWebglSupport !== null) return cachedWebglSupport;
  if (typeof document === 'undefined') {
    cachedWebglSupport = false;
    return false;
  }
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    cachedWebglSupport = Boolean(gl);
    if (gl && 'getExtension' in gl) {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    cachedWebglSupport = false;
  }
  return cachedWebglSupport;
}

export function disposeOglRenderer(gl: WebGLRenderingContext | WebGL2RenderingContext | null): void {
  if (!gl) return;
  try {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    // 忽略卸载阶段的 WebGL 异常
  }
}
