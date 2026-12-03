# MME limitations · v0.1.0-alpha.2

Everything below is known and documented rather than hidden. "Verified" in the other docs means measured or seen
working in a test; anything not listed as verified should be treated as untested.

## Platforms

- **Only verified in Chromium 156 on macOS (Apple M1)**, plus one in-app run against the NAS in the same browser.
  iPhone, iPad, Android, Windows and Linux, and Safari and Firefox on any OS, are **untested**. Expected differences:
  - **iPhone/iPad (Safari, ManagedMediaSource):** the fast path should work (MSE on the main thread, demux in a
    worker). The FFmpeg path needs `VideoEncoder` for H.264 (Safari 16.4+) and an audio encoder: Safari has no AAC
    `AudioEncoder` in some versions, so audio falls back to FLAC-in-MP4, which ManagedMediaSource may not accept.
    Untested; if neither works, the player's fallback ladder (TorBox transcode) takes over.
  - **Firefox:** no HEVC in MediaSource or WebCodecs on most systems, so HEVC files go through software decoding
    (`mme-video-modern`), which is only real-time for modest resolutions (see benchmarks). WebGPU is partial; the
    WebGL2 presenter covers tone mapping.
  - **Android:** hardware decoders vary by SoC; `probeDecode` reports what the device says. Software decoding is much
    slower than on an M1.
  - **Linux Chrome:** often no HEVC hardware decoding; same as Firefox.
- WebGPU inside workers (used for tone mapping on the FFmpeg path) is not available everywhere; it falls back to
  WebGL2 on `OffscreenCanvas`, then to no tone mapping (HDR then looks washed out on that path only).

## FFmpeg path (formats the browser can't play)

- **Software decode + hardware re-encode costs CPU and battery.** The fast path (copy, hardware decode) is always
  tried first and is far cheaper. See MME-BENCHMARKS.md for per-format speed and CPU.
- **4K software decoding** (HEVC/AV1/VP9 on devices without hardware support) is not expected to be real time on
  phones or older laptops. When MME can't keep up, playback stalls and the recovery policy eventually hands over to the
  TorBox transcode; there is no automatic resolution downscale yet.
- **Output is always 8-bit SDR H.264**: HDR sources on this path are tone mapped to SDR (correctly), never passed
  through as HDR, even on HDR displays.
- **Interlaced video** (DVD MPEG-2, broadcast VC-1) is not deinterlaced: fields are encoded as progressive frames, so
  motion shows combing. FFmpeg's deinterlacers (yadif/bwdif) aren't in the modules yet.
- **Anamorphic video** (e.g. DVD 720×576 at 16:9): the sample aspect ratio isn't carried to the re-encoded stream yet
  (libav.js's codec-parameter copy doesn't expose it), so such files display with the wrong shape.
- **Seeking** outside what's converted restarts the demuxer and decoders at the nearest key frame: a little slower
  than the fast path (1–2 s for 1080p software H.264 on the M1). Switching audio track restarts both lanes (one demux
  pass feeds both), at the same second.
- **Memory:** each FFmpeg module has its own WebAssembly heap and the range reader caches up to 48 MiB, so the FFmpeg
  path uses more RAM than the fast path.
- **Dolby Vision profile 5** (no HDR10-compatible base layer) can't be reconstructed: colours would be wrong. Profile 7/8
  play their HDR10 base layer. (On the fast path DV depends entirely on the browser, as before.)
- **HDR10+ / Dolby Vision dynamic metadata** are ignored by the tone mapper (static BT.2390 with a 1000-nit mastering
  peak unless the stream says otherwise, 250-nit target).
- **Codecs not included:** ProRes, DNxHD, HuffYUV/FFV1 and other intermediate codecs; Indeo; Sorenson SVQ1/3; many
  ADPCM variants. Adding a codec is a one-line config change plus a rebuild (`mme/codecs/`).
- **Dolby Atmos and DTS:X objects are not rendered** (by design); the channel bed plays, mixed to stereo.

## Subtitles

- **Embedded subtitles are only read on the FFmpeg path.** The fast path (MKV/MP4 played through mediabunny) doesn't
  extract subtitle tracks, and the Marquee player UI doesn't list embedded tracks yet: using them in the app needs the
  Player to expose them in its captions menu (no new UI elements, but a code change) and to switch to the FFmpeg path
  when one is picked. The SDK pieces (`subtitleTracks`, `onSubtitle`, `SubtitleOverlay`) are done and tested.
- **DVD (VobSub) and DVB bitmap subtitles** are not rendered yet (PGS is).
- The **"forced" flag** of subtitle tracks isn't detected (libav.js doesn't expose stream dispositions).
- ASS rendering uses libass's default font (Liberation Sans) plus fonts attached to the file; system fonts are only
  used where the browser's Local Font Access is available.

## Engine in general

- MME is **off by default** and labelled alpha. The legacy engine remains the default path.
- Diagnostics measure the page's JS heap; the worker's and the WASM modules' memory isn't included (process RAM from
  `sample-proc.mjs` covers it but includes the whole browser).
- Benchmarks use synthetic clips served from localhost: real network conditions (TorBox CDN, Cloudflare Tunnel) aren't
  represented except in the one in-app test.
- The SDK isn't published to npm; `mme/sdk` builds a standalone `dist/`, but the app consumes the source directly.
