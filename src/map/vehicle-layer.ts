// A MapLibre custom layer that draws moving vehicles: a fading trail behind each
// one and a dot at its head. Geometry is rebuilt on the CPU every frame by the
// caller and drawn in two calls, so thousands of vehicles stay smooth. Positions
// are stored relative to a local origin, because single-precision web mercator
// is only good to a couple of meters at city scale.
import type {CustomLayerInterface, CustomRenderMethodInput, Map as MapLibre} from 'maplibre-gl';

/** Head styles, matched in the fragment shader. */
export const DOT = 0;
export const RING = 1;
export const GLOW = 2;

export type Rgba = [number, number, number, number];

/** Reads a CSS color, such as a theme variable's value, into 0-255 channels. */
export function parseColor(css: string, alpha = 1): Rgba {
  const value = css.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const digits = hex[1].length === 3 ? hex[1].split('').map(c => c + c).join('') : hex[1];
    return [parseInt(digits.slice(0, 2), 16), parseInt(digits.slice(2, 4), 16), parseInt(digits.slice(4, 6), 16), Math.round(alpha * 255)];
  }
  const rgb = /rgba?\(([^)]+)\)/.exec(value);
  if (rgb) {
    const [r, g, b, a = '1'] = rgb[1].split(/[\s,/]+/).filter(Boolean);
    return [Number(r), Number(g), Number(b), Math.round(Number(a) * alpha * 255)];
  }
  return [128, 128, 128, Math.round(alpha * 255)];
}

class Floats {
  data = new Float32Array(4096);
  length = 0;
  reserve(extra: number) {
    if (this.length + extra <= this.data.length) return;
    const next = new Float32Array(Math.max(this.data.length * 2, this.length + extra));
    next.set(this.data.subarray(0, this.length));
    this.data = next;
  }
}

class Bytes {
  data = new Uint8Array(4096);
  length = 0;
  reserve(extra: number) {
    if (this.length + extra <= this.data.length) return;
    const next = new Uint8Array(Math.max(this.data.length * 2, this.length + extra));
    next.set(this.data.subarray(0, this.length));
    this.data = next;
  }
}

class Indexes {
  data = new Uint32Array(4096);
  length = 0;
  reserve(extra: number) {
    if (this.length + extra <= this.data.length) return;
    const next = new Uint32Array(Math.max(this.data.length * 2, this.length + extra));
    next.set(this.data.subarray(0, this.length));
    this.data = next;
  }
}

/** One frame's geometry, in mercator units relative to the layer's origin. */
export class Frame {
  /** Strip points collected for the strip in progress: x, y, width, then color. */
  private strip: number[] = [];
  private stripColors: number[] = [];
  readonly lines = new Floats();
  readonly lineColors = new Bytes();
  readonly lineIndexes = new Indexes();
  readonly points = new Floats();
  readonly pointColors = new Bytes();
  origin: [number, number] = [0, 0];

  clear() {
    this.strip.length = 0;
    this.stripColors.length = 0;
    this.lines.length = this.lineColors.length = this.lineIndexes.length = 0;
    this.points.length = this.pointColors.length = 0;
  }

  /** Adds a point to the strip in progress. Width is in CSS pixels. */
  linePoint(x: number, y: number, width: number, color: Rgba) {
    const strip = this.strip;
    const n = strip.length;
    const px = x - this.origin[0];
    const py = y - this.origin[1];
    // Points closer than float noise only make the miter jump.
    if (n >= 3 && Math.abs(strip[n - 3] - px) < 1e-12 && Math.abs(strip[n - 2] - py) < 1e-12) return;
    strip.push(px, py, width);
    this.stripColors.push(color[0], color[1], color[2], color[3]);
  }

  /** Finishes the strip in progress. Each point becomes two vertices, one on each side. */
  endLine() {
    const strip = this.strip;
    const count = strip.length / 3;
    if (count >= 2) {
      const {lines, lineColors, lineIndexes} = this;
      const first = lines.length / 8;
      lines.reserve(count * 16);
      lineColors.reserve(count * 8);
      lineIndexes.reserve((count - 1) * 6);
      for (let i = 0; i < count; i += 1) {
        const prev = Math.max(0, i - 1) * 3;
        const next = Math.min(count - 1, i + 1) * 3;
        for (const side of [-1, 1]) {
          const at = lines.length;
          const out = lines.data;
          out[at] = strip[i * 3];
          out[at + 1] = strip[i * 3 + 1];
          out[at + 2] = strip[prev];
          out[at + 3] = strip[prev + 1];
          out[at + 4] = strip[next];
          out[at + 5] = strip[next + 1];
          out[at + 6] = side;
          out[at + 7] = strip[i * 3 + 2];
          lines.length += 8;
          lineColors.data.set(this.stripColors.slice(i * 4, i * 4 + 4), lineColors.length);
          lineColors.length += 4;
        }
      }
      for (let i = 0; i < count - 1; i += 1) {
        const v = first + i * 2;
        lineIndexes.data.set([v, v + 1, v + 2, v + 1, v + 3, v + 2], lineIndexes.length);
        lineIndexes.length += 6;
      }
    }
    strip.length = 0;
    this.stripColors.length = 0;
  }

  /** A round mark at a position. Size is its diameter in CSS pixels. */
  point(x: number, y: number, size: number, style: number, color: Rgba) {
    const {points, pointColors} = this;
    points.reserve(4);
    pointColors.reserve(4);
    const out = points.data;
    const at = points.length;
    out[at] = x - this.origin[0];
    out[at + 1] = y - this.origin[1];
    out[at + 2] = size;
    out[at + 3] = style;
    points.length += 4;
    pointColors.data.set(color, pointColors.length);
    pointColors.length += 4;
  }
}

const LINE_VERTEX = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
uniform vec2 u_half;
uniform float u_ratio;
in vec2 a_pos;
in vec2 a_prev;
in vec2 a_next;
in float a_side;
in float a_width;
in vec4 a_color;
out vec4 v_color;
out float v_across;
out float v_width;
vec2 screen(vec2 p) {
  vec4 c = u_matrix * vec4(p, 0.0, 1.0);
  return c.xy / c.w * u_half;
}
void main() {
  vec4 clip = u_matrix * vec4(a_pos, 0.0, 1.0);
  vec2 here = clip.xy / clip.w * u_half;
  vec2 a = here - screen(a_prev);
  vec2 b = screen(a_next) - here;
  if (dot(a, a) < 1e-8) a = b;
  if (dot(b, b) < 1e-8) b = a;
  vec2 da = dot(a, a) < 1e-8 ? vec2(1.0, 0.0) : normalize(a);
  vec2 db = dot(b, b) < 1e-8 ? da : normalize(b);
  vec2 na = vec2(-da.y, da.x);
  vec2 nb = vec2(-db.y, db.x);
  vec2 miter = na + nb;
  miter = dot(miter, miter) < 1e-8 ? na : normalize(miter);
  float width = a_width * u_ratio + 1.0;
  float stretch = 1.0 / max(dot(miter, na), 0.6);
  vec2 offset = miter * (width * 0.5 * stretch) * a_side;
  gl_Position = vec4((here + offset) / u_half * clip.w, clip.z, clip.w);
  v_color = a_color;
  v_across = a_side;
  v_width = width;
}`;

const LINE_FRAGMENT = `#version 300 es
precision highp float;
in vec4 v_color;
in float v_across;
in float v_width;
out vec4 fragColor;
void main() {
  float edge = (1.0 - abs(v_across)) * v_width * 0.5;
  float alpha = v_color.a * clamp(edge, 0.0, 1.0);
  fragColor = vec4(v_color.rgb * alpha, alpha);
}`;

const POINT_VERTEX = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
uniform float u_ratio;
in vec2 a_pos;
in float a_size;
in float a_style;
in vec4 a_color;
out vec4 v_color;
out float v_size;
out float v_style;
void main() {
  gl_Position = u_matrix * vec4(a_pos, 0.0, 1.0);
  v_size = a_size * u_ratio + 2.0;
  gl_PointSize = v_size;
  v_color = a_color;
  v_style = a_style;
}`;

const POINT_FRAGMENT = `#version 300 es
precision highp float;
uniform vec4 u_outline;
uniform float u_ratio;
in vec4 v_color;
in float v_size;
in float v_style;
out vec4 fragColor;
void main() {
  float r = length(gl_PointCoord - 0.5) * v_size;
  float outer = v_size * 0.5 - 1.0;
  float shape = clamp(outer - r + 0.5, 0.0, 1.0);
  if (shape <= 0.0) discard;
  int style = int(v_style + 0.5);
  vec3 color;
  float alpha;
  if (style == 1) {
    // A ring: the color, with a thin outline either side so it reads on any map.
    float line = 2.0 * u_ratio;
    float inner = outer - line;
    float ring = clamp(r - inner + 0.5, 0.0, 1.0);
    float halo = clamp(r - (inner - u_ratio) + 0.5, 0.0, 1.0);
    color = mix(u_outline.rgb, v_color.rgb, ring);
    alpha = shape * max(ring * v_color.a, halo * u_outline.a * v_color.a * 0.9);
  } else if (style == 2) {
    // A soft glow, brightest at the center and fading to nothing at the edge.
    float d = r / max(outer, 1.0);
    float fall = max(0.0, exp(-3.2 * d * d) - 0.04) / 0.96;
    color = v_color.rgb;
    alpha = shape * v_color.a * fall;
  } else {
    // A dot with an outline in the page color.
    float line = 1.25 * u_ratio;
    float inside = clamp(outer - line - r + 0.5, 0.0, 1.0);
    color = mix(u_outline.rgb, v_color.rgb, inside);
    alpha = shape * mix(u_outline.a, 1.0, inside) * v_color.a;
  }
  fragColor = vec4(color * alpha, alpha);
}`;

function compile(gl: WebGL2RenderingContext, vertex: string, fragment: string) {
  const program = gl.createProgram()!;
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(`Vehicle shader failed: ${gl.getShaderInfoLog(shader)}`);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`Vehicle program failed: ${gl.getProgramInfoLog(program)}`);
  return program;
}

/** Multiplies MapLibre's mercator matrix by a translation to the origin, in double precision. */
function shifted(matrix: ArrayLike<number>, [ox, oy]: [number, number]) {
  const out = new Float32Array(16);
  for (let i = 0; i < 16; i += 1) out[i] = matrix[i];
  for (let row = 0; row < 4; row += 1) out[12 + row] = matrix[row] * ox + matrix[4 + row] * oy + matrix[12 + row];
  return out;
}

export interface VehicleLayerOptions {
  /** Fills `frame` with this frame's geometry. Called just before drawing. */
  build: (frame: Frame) => void;
  /** Trails add light instead of covering, for a dark map. */
  additive: () => boolean;
  /** The outline drawn around each dot, usually the page color. */
  outline: () => Rgba;
}

export class VehicleLayer implements CustomLayerInterface {
  readonly id: string;
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;
  readonly frame = new Frame();
  private gl?: WebGL2RenderingContext;
  private lineProgram?: WebGLProgram;
  private pointProgram?: WebGLProgram;
  private lineVao?: WebGLVertexArrayObject;
  private pointVao?: WebGLVertexArrayObject;
  private buffers: Record<string, WebGLBuffer> = {};
  private options: VehicleLayerOptions;

  constructor(id: string, origin: [number, number], options: VehicleLayerOptions) {
    this.id = id;
    this.frame.origin = origin;
    this.options = options;
  }

  onAdd(_map: MapLibre, gl: WebGL2RenderingContext | WebGLRenderingContext) {
    if (!('createVertexArray' in gl)) throw new Error('The replay needs WebGL2.');
    this.gl = gl;
    this.lineProgram = compile(gl, LINE_VERTEX, LINE_FRAGMENT);
    this.pointProgram = compile(gl, POINT_VERTEX, POINT_FRAGMENT);
    for (const name of ['lines', 'lineColors', 'lineIndexes', 'points', 'pointColors']) this.buffers[name] = gl.createBuffer()!;

    this.lineVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.lineVao);
    const lineProgram = this.lineProgram;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.lines);
    const stride = 8 * 4;
    for (const [name, size, offset] of [['a_pos', 2, 0], ['a_prev', 2, 2], ['a_next', 2, 4], ['a_side', 1, 6], ['a_width', 1, 7]] as const) {
      const location = gl.getAttribLocation(lineProgram, name);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride, offset * 4);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.lineColors);
    const lineColor = gl.getAttribLocation(lineProgram, 'a_color');
    gl.enableVertexAttribArray(lineColor);
    gl.vertexAttribPointer(lineColor, 4, gl.UNSIGNED_BYTE, true, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.buffers.lineIndexes);

    this.pointVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.pointVao);
    const pointProgram = this.pointProgram;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.points);
    for (const [name, size, offset] of [['a_pos', 2, 0], ['a_size', 1, 2], ['a_style', 1, 3]] as const) {
      const location = gl.getAttribLocation(pointProgram, name);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, 16, offset * 4);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.pointColors);
    const pointColor = gl.getAttribLocation(pointProgram, 'a_color');
    gl.enableVertexAttribArray(pointColor);
    gl.vertexAttribPointer(pointColor, 4, gl.UNSIGNED_BYTE, true, 0, 0);
    gl.bindVertexArray(null);
  }

  render(glContext: WebGL2RenderingContext | WebGLRenderingContext, input: CustomRenderMethodInput) {
    const gl = glContext as WebGL2RenderingContext;
    if (!this.lineProgram || !this.pointProgram) return;
    const {frame} = this;
    frame.clear();
    this.options.build(frame);
    const matrix = shifted(input.defaultProjectionData.mainMatrix as unknown as ArrayLike<number>, frame.origin);
    const ratio = devicePixelRatio || 1;
    const half = [gl.drawingBufferWidth / 2, gl.drawingBufferHeight / 2];

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);

    if (frame.lineIndexes.length) {
      gl.useProgram(this.lineProgram);
      gl.bindVertexArray(this.lineVao!);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.lines);
      gl.bufferData(gl.ARRAY_BUFFER, frame.lines.data.subarray(0, frame.lines.length), gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.lineColors);
      gl.bufferData(gl.ARRAY_BUFFER, frame.lineColors.data.subarray(0, frame.lineColors.length), gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.buffers.lineIndexes);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, frame.lineIndexes.data.subarray(0, frame.lineIndexes.length), gl.DYNAMIC_DRAW);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.lineProgram, 'u_matrix'), false, matrix);
      gl.uniform2f(gl.getUniformLocation(this.lineProgram, 'u_half'), half[0], half[1]);
      gl.uniform1f(gl.getUniformLocation(this.lineProgram, 'u_ratio'), ratio);
      if (this.options.additive()) gl.blendFunc(gl.ONE, gl.ONE);
      else gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawElements(gl.TRIANGLES, frame.lineIndexes.length, gl.UNSIGNED_INT, 0);
    }

    if (frame.points.length) {
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(this.pointProgram);
      gl.bindVertexArray(this.pointVao!);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.points);
      gl.bufferData(gl.ARRAY_BUFFER, frame.points.data.subarray(0, frame.points.length), gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.pointColors);
      gl.bufferData(gl.ARRAY_BUFFER, frame.pointColors.data.subarray(0, frame.pointColors.length), gl.DYNAMIC_DRAW);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.pointProgram, 'u_matrix'), false, matrix);
      gl.uniform1f(gl.getUniformLocation(this.pointProgram, 'u_ratio'), ratio);
      const outline = this.options.outline();
      gl.uniform4f(gl.getUniformLocation(this.pointProgram, 'u_outline'), outline[0] / 255, outline[1] / 255, outline[2] / 255, outline[3] / 255);
      gl.drawArrays(gl.POINTS, 0, frame.points.length / 4);
    }
    gl.bindVertexArray(null);
  }

  onRemove(_map: MapLibre, glContext: WebGL2RenderingContext | WebGLRenderingContext) {
    const gl = glContext as WebGL2RenderingContext;
    for (const buffer of Object.values(this.buffers)) gl.deleteBuffer(buffer);
    if (this.lineVao) gl.deleteVertexArray(this.lineVao);
    if (this.pointVao) gl.deleteVertexArray(this.pointVao);
    if (this.lineProgram) gl.deleteProgram(this.lineProgram);
    if (this.pointProgram) gl.deleteProgram(this.pointProgram);
    this.buffers = {};
  }
}
