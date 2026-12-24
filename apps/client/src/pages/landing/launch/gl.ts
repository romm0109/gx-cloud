// The WebGL 2 plumbing the launch and the hero's room share: programs, pictures to draw into, words
// printed as textures, and the bloom that makes bright things glow.
import { DOWN, QUAD, UP } from './shaders';

export interface Picture {
  tex: WebGLTexture;
  fb: WebGLFramebuffer;
  w: number;
  h: number;
}
export interface Program {
  p: WebGLProgram;
  /** Where the program keeps this uniform. */
  u: (name: string) => WebGLUniformLocation | null;
}

/** Null when a shader doesn't link. */
export function createProgram(
  gl: WebGL2RenderingContext,
  vertex: string,
  fragment: string,
): Program | null {
  const p = gl.createProgram();
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(p, shader);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const why = (gl.getAttachedShaders(p) ?? [])
      .map((s) => gl.getShaderInfoLog(s))
      .join('\n');
    console.warn('landing: a shader did not link', why);
    return null;
  }
  const found = new Map<string, WebGLUniformLocation | null>();
  const u = (name: string) => {
    if (!found.has(name)) found.set(name, gl.getUniformLocation(p, name));
    return found.get(name)!;
  };
  return { p, u };
}

/** Prints `texts` (text, x, y) in white on black, as a texture. */
export function printWords(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
  texts: [string, number, number][],
  font: string,
): WebGLTexture {
  const paper = document.createElement('canvas');
  paper.width = width;
  paper.height = height;
  const pen = paper.getContext('2d');
  if (pen) {
    pen.fillRect(0, 0, width, height);
    pen.fillStyle = '#fff';
    pen.font = font;
    pen.textBaseline = 'middle';
    for (const [text, x, y] of texts) pen.fillText(text, x, y);
  }
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, paper);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(
    gl.TEXTURE_2D,
    gl.TEXTURE_MIN_FILTER,
    gl.LINEAR_MIPMAP_LINEAR,
  );
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

export interface Light {
  /** Everything is drawn here first, brighter than a screen can show where it can be. */
  picture: Picture;
  /** Draws what glows around the bright parts of `picture` into `glow`. */
  bloom: () => void;
  glow: Picture;
  drop: () => void;
}

/** The pictures for a canvas this size. Null when they can't be drawn into. */
export function createLight(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
): Light | null {
  const hdr =
    !!gl.getExtension('EXT_color_buffer_float') ||
    !!gl.getExtension('EXT_color_buffer_half_float');
  const format = hdr ? gl.RGBA16F : gl.RGBA8;
  const target = (w: number, h: number): Picture => {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h);
    for (const [k, v] of [
      [gl.TEXTURE_MIN_FILTER, gl.LINEAR],
      [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
      [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
    ] as const)
      gl.texParameteri(gl.TEXTURE_2D, k, v);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      tex,
      0,
    );
    return { tex, fb, w, h };
  };
  const down = createProgram(gl, QUAD, DOWN);
  const up = createProgram(gl, QUAD, UP);
  if (!down || !up) return null;
  const picture = target(width, height);
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
    return null;
  const halves = [1, 2, 3, 4, 5, 6].map((i) =>
    target(Math.max(1, width >> i), Math.max(1, height >> i)),
  );
  const empty = gl.createVertexArray();

  const bloom = () => {
    gl.disable(gl.BLEND);
    gl.bindVertexArray(empty);
    gl.activeTexture(gl.TEXTURE0);
    gl.useProgram(down.p);
    let from = picture;
    halves.forEach((to, n) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, to.fb);
      gl.viewport(0, 0, to.w, to.h);
      gl.bindTexture(gl.TEXTURE_2D, from.tex);
      gl.uniform2f(down.u('px'), 1 / from.w, 1 / from.h);
      gl.uniform1f(down.u('first'), n === 0 ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      from = to;
    });
    gl.useProgram(up.p);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    for (let n = halves.length - 1; n > 0; n--) {
      const [src, to] = [halves[n]!, halves[n - 1]!];
      gl.bindFramebuffer(gl.FRAMEBUFFER, to.fb);
      gl.viewport(0, 0, to.w, to.h);
      gl.bindTexture(gl.TEXTURE_2D, src.tex);
      gl.uniform2f(up.u('px'), 1 / src.w, 1 / src.h);
      gl.uniform2f(up.u('res'), to.w, to.h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.disable(gl.BLEND);
  };
  const drop = () => {
    for (const { tex, fb } of [picture, ...halves]) {
      gl.deleteTexture(tex);
      gl.deleteFramebuffer(fb);
    }
    gl.deleteProgram(down.p);
    gl.deleteProgram(up.p);
    gl.deleteVertexArray(empty);
  };
  return { picture, bloom, glow: halves[0]!, drop };
}
