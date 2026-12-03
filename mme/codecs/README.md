# MME codec modules (FFmpeg / libav.js)

Four WebAssembly modules, each loaded only when a file needs it (see `mme/sdk/src/codecs/libav.ts`):

| Module | Size | Contents |
| --- | --- | --- |
| `mme-demux` | 1.6 MB | Demuxers: Matroska/WebM, MP4/MOV, AVI, MPEG-PS (VOB), MPEG-TS, ASF/WMV, FLV, Ogg, RealMedia, raw streams, SUP (PGS), ASS/SRT/WebVTT files; parsers for every codec below |
| `mme-audio` | 1.6 MB | MP1/2/3, AAC, AC-3/E-AC-3, DTS core + DTS-HD MA (no DTS:X objects), TrueHD/MLP (no Atmos objects), WMA 1/2/Pro/Lossless, Vorbis, Opus, FLAC, ALAC, Cook, RealAudio, ATRAC3, PCM (incl. Blu-ray and DVD LPCM) |
| `mme-video-legacy` | 2.3 MB | MPEG-1/2, MPEG-4 Part 2 (DivX/Xvid), MS-MPEG4 v1-3, H.263/H.263+, Sorenson/FLV1, VC-1, WMV 1/2/3, Theora, VP8, MJPEG, RealVideo 3/4, Cinepak, DV |
| `mme-video-modern` | 3.6 MB | Software H.264, HEVC, VP9 and AV1 (dav1d) for devices without those decoders |

`build.sh` rebuilds them from source (Emscripten 6.0.5, libav.js v6.11.9.0.2 = FFmpeg 9.0.2, dav1d 1.5.4) and copies
them into the SDK. `*.json` are the libav.js configuration fragments per module. `libav.js-mme.patch` is the only
change to upstream libav.js:

- `mk/ffmpeg.mk(.m4)`: pass `--ar=emar --nm=emnm` to FFmpeg's configure (macOS's BSD `ar` can't index WASM objects).
- `src/b-avcodec.c`, `funcs.json`, `src/p-avfcbridge.in.js`: expose and copy `block_align`, `bits_per_coded_sample`,
  `bits_per_raw_sample`, `frame_size`, padding, `video_delay` and `field_order` in codec parameters, which decoders
  such as WMA, Cook, ATRAC3 and ADPCM need when the demuxer and decoder live in different libav.js instances.

FFmpeg is configured LGPL-only (no `--enable-gpl`, no `--enable-nonfree`). Licence texts and the written offer for
the corresponding source are in `mme/sdk/THIRD_PARTY_LICENSES.md`.
