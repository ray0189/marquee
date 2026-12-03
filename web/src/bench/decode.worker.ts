/// <reference lib="webworker" />
/**
 * WebCodecs decode benchmark: decode the first N seconds of a file's video track as fast as the device allows,
 * with hardware decoding preferred, optionally drawing every frame through WebGPU (importExternalTexture) to an
 * OffscreenCanvas. Reports frames per second against the source frame rate: >= 1x means real-time headroom.
 */
declare const self: DedicatedWorkerGlobalScope;
export {};

interface Req {
  src: string | Blob;
  seconds: number;
  canvas?: OffscreenCanvas;
  hardware: "prefer-hardware" | "prefer-software" | "no-preference";
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type GPU = any;

async function setupGpu(canvas: OffscreenCanvas): Promise<((f: VideoFrame) => void) | null> {
  const gpu: GPU = (navigator as any).gpu;
  if (!gpu) return null;
  const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) return null;
  const device = await adapter.requestDevice();
  const ctx: any = canvas.getContext("webgpu");
  const format = gpu.getPreferredCanvasFormat();
  ctx.configure({ device, format, alphaMode: "opaque" });
  const module = device.createShaderModule({
    code: `
      struct O { @builtin(position) p: vec4f, @location(0) uv: vec2f };
      @vertex fn vs(@builtin(vertex_index) i: u32) -> O {
        var pos = array<vec2f, 3>(vec2f(-1, -3), vec2f(-1, 1), vec2f(3, 1));
        var o: O; o.p = vec4f(pos[i], 0, 1); o.uv = (pos[i] * vec2f(0.5, -0.5)) + 0.5; return o;
      }
      @group(0) @binding(0) var s: sampler;
      @group(0) @binding(1) var t: texture_external;
      @fragment fn fs(o: O) -> @location(0) vec4f { return textureSampleBaseClampToEdge(t, s, o.uv); }`,
  });
  const pipeline = device.createRenderPipeline({ layout: "auto", vertex: { module, entryPoint: "vs" }, fragment: { module, entryPoint: "fs", targets: [{ format }] }, primitive: { topology: "triangle-list" } });
  const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
  return (frame: VideoFrame) => {
    const tex = device.importExternalTexture({ source: frame });
    const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: sampler }, { binding: 1, resource: tex }] });
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({ colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } }] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bind);
    pass.draw(3);
    pass.end();
    device.queue.submit([enc.finish()]);
  };
}

self.onmessage = async (ev: MessageEvent<Req>) => {
  const { src, seconds, canvas, hardware } = ev.data;
  try {
    const mb = await import("mediabunny");
    const input = new mb.Input({ source: typeof src === "string" ? new mb.UrlSource(src) : new mb.BlobSource(src), formats: mb.ALL_FORMATS });
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("no video track");
    const config = (await track.getDecoderConfig())!;
    const fullConfig: VideoDecoderConfig = { ...config, hardwareAcceleration: hardware };
    const support = await VideoDecoder.isConfigSupported(fullConfig);
    if (!support.supported) throw new Error(`config not supported (${config.codec}, ${hardware})`);
    const draw = canvas ? await setupGpu(canvas).catch(() => null) : null;
    const sink = new mb.EncodedPacketSink(track);
    const first = await sink.getFirstKeyPacket();
    if (!first) throw new Error("no key frame");
    const end = first.timestamp + seconds;
    // Load the packets first so the measurement is decode speed, not download speed.
    const packets: InstanceType<typeof mb.EncodedPacket>[] = [];
    for await (const p of sink.packets(first)) {
      if (p.timestamp > end) break;
      packets.push(p);
    }
    let frames = 0;
    let drawMs = 0;
    let err: unknown = null;
    const dec = new VideoDecoder({
      output: (f) => {
        frames++;
        if (draw) {
          const t = performance.now();
          try {
            draw(f);
          } catch (e) {
            err = e;
          }
          drawMs += performance.now() - t;
        }
        f.close();
      },
      error: (e) => (err = e),
    });
    dec.configure(fullConfig);
    const t0 = performance.now();
    for (const p of packets) {
      while (dec.decodeQueueSize > 16) await new Promise((r) => setTimeout(r, 0));
      if (err) break;
      dec.decode(new EncodedVideoChunk({ type: p.type, timestamp: Math.round(p.timestamp * 1e6), duration: Math.round(p.duration * 1e6), data: p.data }));
    }
    await dec.flush();
    const ms = performance.now() - t0;
    dec.close();
    input.dispose();
    if (err) throw err;
    const srcFps = packets.length / Math.max(0.001, packets[packets.length - 1].timestamp - first.timestamp + packets[packets.length - 1].duration);
    self.postMessage({
      ok: true,
      codec: config.codec,
      width: config.codedWidth,
      height: config.codedHeight,
      hardware,
      gpu: !!draw,
      frames,
      ms: Math.round(ms),
      fps: Math.round((frames / ms) * 10000) / 10,
      sourceFps: Math.round(srcFps * 100) / 100,
      realtime: Math.round((frames / ms / (srcFps / 1000)) * 100) / 100,
      drawMsPerFrame: draw && frames ? Math.round((drawMs / frames) * 100) / 100 : null,
    });
  } catch (e) {
    self.postMessage({ ok: false, error: String((e as Error)?.message ?? e) });
  }
};
