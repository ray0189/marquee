/**
 * Presenters draw decoded pictures to a canvas. One interface, three implementations, picked by what the device has:
 *
 *   webgpu  YUV planes (8-16 bit) -> linear (PQ/HLG/SDR) -> BT.2390 tone mapping -> BT.709 -> sRGB, in two passes
 *           (convert at picture size, then filtered scale to the canvas); VideoFrames zero-copy via
 *           importExternalTexture.
 *   webgl2  same maths in GLSL (integer textures), for browsers without WebGPU.
 *   2d      VideoFrame / ImageBitmap only, no HDR handling (last resort).
 */
import { colorUniforms, GLSL_COLOR, WGSL_COLOR, type PictureColor, type ToneMapOptions } from "./color";

export interface Plane {
  data: Uint8Array | Uint16Array;
  /** Samples (not bytes) per row. */
  stride: number;
}

export interface YuvPicture {
  width: number;
  height: number;
  /** Y, U (Cb), V (Cr). 8-bit pictures use Uint8Array, deeper ones Uint16Array (little-endian samples). */
  planes: [Plane, Plane, Plane];
  /** log2 chroma subsampling: 4:2:0 = [1, 1], 4:2:2 = [1, 0], 4:4:4 = [0, 0]. */
  chroma: [number, number];
  color: PictureColor;
}

export interface Presenter {
  readonly kind: "webgpu" | "webgl2" | "2d";
  drawYuv(p: YuvPicture, tone?: ToneMapOptions): void;
  drawFrame(f: VideoFrame | HTMLVideoElement | ImageBitmap): void;
  destroy(): void;
}

/** Fit `w x h` into the canvas, keeping the aspect ratio (letterbox / pillarbox). Returns [x, y, w, h] in pixels. */
function fit(cw: number, ch: number, w: number, h: number): [number, number, number, number] {
  const s = Math.min(cw / w, ch / h);
  const dw = Math.round(w * s);
  const dh = Math.round(h * s);
  return [Math.floor((cw - dw) / 2), Math.floor((ch - dh) / 2), dw, dh];
}

// ---------------------------------------------------------------------------------------------------------------------
// WebGPU

/* eslint-disable @typescript-eslint/no-explicit-any */
type GPUDev = any;

const WGSL_CONVERT = /* wgsl */ `
${WGSL_COLOR}
@group(0) @binding(0) var yT: texture_2d<u32>;
@group(0) @binding(1) var uT: texture_2d<u32>;
@group(0) @binding(2) var vT: texture_2d<u32>;
@group(0) @binding(3) var<uniform> cu: ColorU;
@group(0) @binding(4) var<uniform> chroma: vec4u;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  var p = array<vec2f, 3>(vec2f(-1.0, -3.0), vec2f(-1.0, 1.0), vec2f(3.0, 1.0));
  return vec4f(p[i], 0.0, 1.0);
}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let p = vec2i(pos.xy);
  let c = vec2i(vec2u(p) >> chroma.xy);
  let m = cu.range.w;
  let yuv = vec3f(f32(textureLoad(yT, p, 0).r), f32(textureLoad(uT, c, 0).r), f32(textureLoad(vT, c, 0).r)) / m;
  return vec4f(yuv_to_linear(yuv, cu), 1.0);
}`;

const WGSL_PRESENT = /* wgsl */ `
${WGSL_COLOR}
struct O { @builtin(position) p: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> O {
  var p = array<vec2f, 3>(vec2f(-1.0, -3.0), vec2f(-1.0, 1.0), vec2f(3.0, 1.0));
  var o: O; o.p = vec4f(p[i], 0.0, 1.0); o.uv = p[i] * vec2f(0.5, -0.5) + 0.5; return o;
}
@group(0) @binding(0) var s: sampler;
@group(0) @binding(1) var t: texture_2d<f32>;
@fragment fn fs(o: O) -> @location(0) vec4f { return vec4f(srgb_oetf(textureSample(t, s, o.uv).rgb), 1.0); }`;

const WGSL_EXTERNAL = /* wgsl */ `
struct O { @builtin(position) p: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> O {
  var p = array<vec2f, 3>(vec2f(-1.0, -3.0), vec2f(-1.0, 1.0), vec2f(3.0, 1.0));
  var o: O; o.p = vec4f(p[i], 0.0, 1.0); o.uv = p[i] * vec2f(0.5, -0.5) + 0.5; return o;
}
@group(0) @binding(0) var s: sampler;
@group(0) @binding(1) var t: texture_external;
@fragment fn fs(o: O) -> @location(0) vec4f { return textureSampleBaseClampToEdge(t, s, o.uv); }`;

class WebGpuPresenter implements Presenter {
  readonly kind = "webgpu";
  private yuvTex: any[] = [];
  private lin: any = null;
  private texKey = "";
  private colorBuf: any;
  private chromaBuf: any;
  private sampler: any;

  private constructor(
    private canvas: HTMLCanvasElement | OffscreenCanvas,
    private dev: GPUDev,
    private ctx: any,
    private convert: any,
    private present: any,
    private external: any,
  ) {
    this.colorBuf = dev.createBuffer({ size: 80, usage: 0x40 | 0x08 }); // UNIFORM | COPY_DST
    this.chromaBuf = dev.createBuffer({ size: 16, usage: 0x40 | 0x08 });
    this.sampler = dev.createSampler({ magFilter: "linear", minFilter: "linear" });
  }

  static async create(canvas: HTMLCanvasElement | OffscreenCanvas): Promise<WebGpuPresenter | null> {
    const gpu = (navigator as any).gpu;
    if (!gpu) return null;
    const adapter = await gpu.requestAdapter({ powerPreference: "low-power" }).catch(() => null);
    if (!adapter) return null;
    const dev = await adapter.requestDevice();
    const ctx = (canvas as any).getContext("webgpu");
    if (!ctx) return null;
    const format = gpu.getPreferredCanvasFormat();
    ctx.configure({ device: dev, format, alphaMode: "opaque" });
    const mk = (code: string, target: string) =>
      dev.createRenderPipeline({
        layout: "auto",
        vertex: { module: dev.createShaderModule({ code }), entryPoint: "vs" },
        fragment: { module: dev.createShaderModule({ code }), entryPoint: "fs", targets: [{ format: target }] },
        primitive: { topology: "triangle-list" },
      });
    return new WebGpuPresenter(canvas, dev, ctx, mk(WGSL_CONVERT, "rgba16float"), mk(WGSL_PRESENT, format), mk(WGSL_EXTERNAL, format));
  }

  private ensureTextures(p: YuvPicture) {
    const deep = p.planes[0].data instanceof Uint16Array;
    const key = `${p.width}x${p.height}:${p.chroma}:${deep}`;
    if (key === this.texKey) return;
    for (const t of this.yuvTex) t.destroy();
    this.lin?.destroy();
    const fmt = deep ? "r16uint" : "r8uint";
    const cw = (p.width + (1 << p.chroma[0]) - 1) >> p.chroma[0];
    const ch = (p.height + (1 << p.chroma[1]) - 1) >> p.chroma[1];
    const tex = (w: number, h: number) => this.dev.createTexture({ size: [w, h], format: fmt, usage: 0x04 | 0x02 }); // TEXTURE_BINDING | COPY_DST
    this.yuvTex = [tex(p.width, p.height), tex(cw, ch), tex(cw, ch)];
    this.lin = this.dev.createTexture({ size: [p.width, p.height], format: "rgba16float", usage: 0x10 | 0x04 }); // RENDER_ATTACHMENT | TEXTURE_BINDING
    this.texKey = key;
  }

  drawYuv(p: YuvPicture, tone: ToneMapOptions = {}) {
    this.ensureTextures(p);
    const q = this.dev.queue;
    const bps = p.planes[0].data instanceof Uint16Array ? 2 : 1;
    p.planes.forEach((pl, i) => {
      const w = i === 0 ? p.width : (p.width + (1 << p.chroma[0]) - 1) >> p.chroma[0];
      const h = i === 0 ? p.height : (p.height + (1 << p.chroma[1]) - 1) >> p.chroma[1];
      q.writeTexture({ texture: this.yuvTex[i] }, pl.data, { bytesPerRow: pl.stride * bps, rowsPerImage: h }, [w, h]);
    });
    q.writeBuffer(this.colorBuf, 0, colorUniforms(p.color, tone));
    q.writeBuffer(this.chromaBuf, 0, new Uint32Array([p.chroma[0], p.chroma[1], 0, 0]));
    const enc = this.dev.createCommandEncoder();
    const b1 = this.dev.createBindGroup({
      layout: this.convert.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.yuvTex[0].createView() },
        { binding: 1, resource: this.yuvTex[1].createView() },
        { binding: 2, resource: this.yuvTex[2].createView() },
        { binding: 3, resource: { buffer: this.colorBuf } },
        { binding: 4, resource: { buffer: this.chromaBuf } },
      ],
    });
    let pass = enc.beginRenderPass({ colorAttachments: [{ view: this.lin.createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 1] }] });
    pass.setPipeline(this.convert);
    pass.setBindGroup(0, b1);
    pass.draw(3);
    pass.end();
    const b2 = this.dev.createBindGroup({ layout: this.present.getBindGroupLayout(0), entries: [{ binding: 0, resource: this.sampler }, { binding: 1, resource: this.lin.createView() }] });
    pass = enc.beginRenderPass({ colorAttachments: [{ view: this.ctx.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 1] }] });
    const [x, y, w, h] = fit(this.canvas.width, this.canvas.height, p.width, p.height);
    pass.setViewport(x, y, w, h, 0, 1);
    pass.setPipeline(this.present);
    pass.setBindGroup(0, b2);
    pass.draw(3);
    pass.end();
    q.submit([enc.finish()]);
  }

  drawFrame(f: VideoFrame | HTMLVideoElement | ImageBitmap) {
    if (typeof ImageBitmap !== "undefined" && f instanceof ImageBitmap) {
      const t = this.dev.createTexture({ size: [f.width, f.height], format: "rgba8unorm", usage: 0x04 | 0x02 | 0x10 });
      this.dev.queue.copyExternalImageToTexture({ source: f }, { texture: t }, [f.width, f.height]);
      t.destroy(); // ImageBitmaps are rare here; external textures cover video
      return;
    }
    const ext = this.dev.importExternalTexture({ source: f });
    const bind = this.dev.createBindGroup({ layout: this.external.getBindGroupLayout(0), entries: [{ binding: 0, resource: this.sampler }, { binding: 1, resource: ext }] });
    const enc = this.dev.createCommandEncoder();
    const pass = enc.beginRenderPass({ colorAttachments: [{ view: this.ctx.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 1] }] });
    const fw = (f as VideoFrame).displayWidth ?? (f as HTMLVideoElement).videoWidth;
    const fh = (f as VideoFrame).displayHeight ?? (f as HTMLVideoElement).videoHeight;
    const [x, y, w, h] = fit(this.canvas.width, this.canvas.height, fw || this.canvas.width, fh || this.canvas.height);
    pass.setViewport(x, y, w, h, 0, 1);
    pass.setPipeline(this.external);
    pass.setBindGroup(0, bind);
    pass.draw(3);
    pass.end();
    this.dev.queue.submit([enc.finish()]);
  }

  destroy() {
    for (const t of this.yuvTex) t.destroy();
    this.lin?.destroy();
    this.colorBuf.destroy();
    this.chromaBuf.destroy();
    this.ctx.unconfigure?.();
    this.dev.destroy();
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// WebGL2

const GL_VS = `#version 300 es
in vec2 a; out vec2 uv;
void main() { uv = a * vec2(0.5, -0.5) + 0.5; gl_Position = vec4(a, 0.0, 1.0); }`;

const GL_FS = `#version 300 es
precision highp float; precision highp usampler2D;
uniform usampler2D yT, uT, vT; uniform uvec2 chroma;
in vec2 uv; out vec4 color;
${GLSL_COLOR}
void main() {
  ivec2 sz = textureSize(yT, 0);
  ivec2 p = clamp(ivec2(uv * vec2(sz)), ivec2(0), sz - 1);
  ivec2 c = ivec2(uvec2(p) >> chroma);
  vec3 yuv = vec3(float(texelFetch(yT, p, 0).r), float(texelFetch(uT, c, 0).r), float(texelFetch(vT, c, 0).r)) / u_range.w;
  color = vec4(srgb_oetf(yuv_to_linear(yuv)), 1.0);
}`;

class WebGl2Presenter implements Presenter {
  readonly kind = "webgl2";
  private tex: WebGLTexture[] = [];
  private loc: Record<string, WebGLUniformLocation | null> = {};

  private constructor(private canvas: HTMLCanvasElement | OffscreenCanvas, private gl: WebGL2RenderingContext, private prog: WebGLProgram) {
    for (const n of ["yT", "uT", "vT", "chroma", "u_r0", "u_r1", "u_r2", "u_p", "u_range"]) this.loc[n] = gl.getUniformLocation(prog, n);
    for (let i = 0; i < 3; i++) {
      const t = gl.createTexture()!;
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.tex.push(t);
    }
  }

  static create(canvas: HTMLCanvasElement | OffscreenCanvas): WebGl2Presenter | null {
    const gl = canvas.getContext("webgl2", { alpha: false, premultipliedAlpha: false }) as WebGL2RenderingContext | null;
    if (!gl) return null;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, GL_VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, GL_FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? "link");
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -3, -1, 1, 3, 1]), gl.STATIC_DRAW);
    const a = gl.getAttribLocation(prog, "a");
    gl.enableVertexAttribArray(a);
    gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);
    return new WebGl2Presenter(canvas, gl, prog);
  }

  drawYuv(p: YuvPicture, tone: ToneMapOptions = {}) {
    const gl = this.gl;
    gl.useProgram(this.prog);
    const deep = p.planes[0].data instanceof Uint16Array;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    p.planes.forEach((pl, i) => {
      const w = i === 0 ? p.width : (p.width + (1 << p.chroma[0]) - 1) >> p.chroma[0];
      const h = i === 0 ? p.height : (p.height + (1 << p.chroma[1]) - 1) >> p.chroma[1];
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, this.tex[i]);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, pl.stride);
      gl.texImage2D(gl.TEXTURE_2D, 0, deep ? gl.R16UI : gl.R8UI, w, h, 0, gl.RED_INTEGER, deep ? gl.UNSIGNED_SHORT : gl.UNSIGNED_BYTE, pl.data);
      gl.uniform1i(this.loc[["yT", "uT", "vT"][i]], i);
    });
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    const u = colorUniforms(p.color, tone);
    gl.uniform2ui(this.loc.chroma, p.chroma[0], p.chroma[1]);
    gl.uniform4fv(this.loc.u_r0, u.subarray(0, 4));
    gl.uniform4fv(this.loc.u_r1, u.subarray(4, 8));
    gl.uniform4fv(this.loc.u_r2, u.subarray(8, 12));
    gl.uniform4fv(this.loc.u_p, u.subarray(12, 16));
    gl.uniform4fv(this.loc.u_range, u.subarray(16, 20));
    const [x, y, w, h] = fit(this.canvas.width, this.canvas.height, p.width, p.height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.viewport(x, y, w, h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  drawFrame(f: VideoFrame | HTMLVideoElement | ImageBitmap) {
    // WebGL2 can't sample VideoFrames in our YUV program; draw through a 2D path is the caller's job.
    void f;
    throw new Error("drawFrame needs WebGPU or 2D");
  }

  destroy() {
    for (const t of this.tex) this.gl.deleteTexture(t);
    this.gl.deleteProgram(this.prog);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 2D

class Canvas2dPresenter implements Presenter {
  readonly kind = "2d";
  private ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  constructor(private canvas: HTMLCanvasElement | OffscreenCanvas) {
    this.ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
  }
  drawYuv() {
    throw new Error("YUV pictures need WebGPU or WebGL2");
  }
  drawFrame(f: VideoFrame | HTMLVideoElement | ImageBitmap) {
    const fw = (f as VideoFrame).displayWidth ?? (f as HTMLVideoElement).videoWidth ?? (f as ImageBitmap).width;
    const fh = (f as VideoFrame).displayHeight ?? (f as HTMLVideoElement).videoHeight ?? (f as ImageBitmap).height;
    const [x, y, w, h] = fit(this.canvas.width, this.canvas.height, fw, fh);
    this.ctx.fillStyle = "#000";
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.drawImage(f as CanvasImageSource, x, y, w, h);
  }
  destroy() {}
}

/** The best presenter this device supports (WebGPU, then WebGL2, then 2D), or the one asked for. */
export async function createPresenter(canvas: HTMLCanvasElement | OffscreenCanvas, prefer?: Presenter["kind"]): Promise<Presenter> {
  if (!prefer || prefer === "webgpu") {
    const p = await WebGpuPresenter.create(canvas).catch(() => null);
    if (p) return p;
  }
  if (!prefer || prefer === "webgl2") {
    try {
      const p = WebGl2Presenter.create(canvas);
      if (p) return p;
    } catch {
      /* no WebGL2 or shader failed: fall through */
    }
  }
  return new Canvas2dPresenter(canvas);
}
