import type { Geometry, Program } from 'ogl';

export interface OglSceneResources {
  gl?: WebGLRenderingContext | WebGL2RenderingContext | null;
  geometry?: Pick<Geometry, 'remove'> | null;
  program?: Pick<Program, 'program' | 'vertexShader' | 'fragmentShader' | 'remove'> | null;
}

/**
 * 零上下文创建的轻量 WebGL 环境检测，消除首屏同步创建与丢弃临时画布的 GPU 阻塞。
 */
export function isWebGLAvailable(): boolean {
  return typeof window !== 'undefined' && typeof WebGLRenderingContext !== 'undefined';
}

/**
 * 将画布帧缓冲缩减至 1×1 立即释放显存，并在上下文未丢失时主动归还上下文槽位。
 */
export function disposeOglRenderer(
  gl: WebGLRenderingContext | WebGL2RenderingContext | null | undefined,
): void {
  if (!gl) return;
  try {
    const canvas = gl.canvas as { width?: number; height?: number } | null | undefined;
    if (canvas && typeof canvas.width === 'number' && typeof canvas.height === 'number') {
      canvas.width = 1;
      canvas.height = 1;
    }
  } catch {
    // 忽略卸载阶段的画布尺寸重置异常
  }
  try {
    const lost = typeof gl.isContextLost === 'function' ? gl.isContextLost() : false;
    if (!lost) {
      gl.getExtension?.('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    // 忽略卸载阶段的上下文释放异常
  }
}

/**
 * 完整销毁 OGL 场景的几何缓冲（VBO/VAO）、着色器对象、程序对象及渲染上下文。
 */
export function disposeOglScene({ gl, geometry, program }: OglSceneResources): void {
  try {
    geometry?.remove();
  } catch {
    // 忽略几何缓冲销毁异常
  }

  if (gl && program) {
    try {
      if (program.program && program.vertexShader) {
        gl.detachShader(program.program, program.vertexShader);
      }
      if (program.vertexShader) {
        gl.deleteShader(program.vertexShader);
      }
    } catch {
      // 忽略顶点着色器销毁异常
    }
    try {
      if (program.program && program.fragmentShader) {
        gl.detachShader(program.program, program.fragmentShader);
      }
      if (program.fragmentShader) {
        gl.deleteShader(program.fragmentShader);
      }
    } catch {
      // 忽略片元着色器销毁异常
    }
  }

  try {
    program?.remove();
  } catch {
    // 忽略着色器程序销毁异常
  }

  disposeOglRenderer(gl);
}
