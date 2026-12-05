# MME licence audit and third-party notices

**MME itself** (`mme/core`, `mme/sdk`, `mme/codecs` scripts) is MIT-licensed, like Marquee.

Audit dates: 2026-11-29 (first audit); re-checked 2026-12-05 (Phase 5), see "2026-12-05 re-check" below. Method: the full production dependency tree of the web app (`npm ls --omit=dev --all`) with
each package's declared licence, the Rust crates compiled into the WASM core (`cargo metadata`), the configure flags
of every FFmpeg build, and a check that no GPL code ends up in the built bundle.

## Result

| Component | Licence | Shipped how | Obligations / status |
| --- | --- | --- | --- |
| MME core (Rust → WASM) | MIT | `mme_core_bg.wasm` | — |
| wasm-bindgen, cfg-if, bumpalo, proc-macro2, quote, syn, unicode-ident, rustversion | MIT OR Apache-2.0 (unicode-ident also Unicode-3.0) | compiled into the core / build only | notices below |
| **FFmpeg 9.0.2** via **libav.js 6.11.9** (4 MME modules) | **LGPL-2.1-or-later** (libav.js wrapper: ISC/LGPL) | separate, replaceable `.wasm` files loaded at run time | see "LGPL" below |
| dav1d 1.5.4 (in `mme-video-modern`) | BSD-2-Clause | inside that module | notice below |
| zlib 1.3.2 (in `mme-demux`) | Zlib | inside that module | notice below |
| mediabunny 1.65.2 + @mediabunny/ac3, dts, truehd | MPL-2.0 (the codec packages bundle LGPL-2.1+ FFmpeg builds, no GPL/nonfree parts) | npm, unmodified | MPL: source available upstream, unmodified; LGPL as below |
| @mediabunny/flac-encoder | MPL-2.0 + libFLAC (BSD-style, Xiph) | npm, unmodified | notices in the package |
| JASSUB 2.5.38 (libass and friends) | LGPL-2.1+ AND (FTL OR GPL-2.0+) AND MIT, MIT-Modern-Variant, ISC, NTP, Zlib, BSL-1.0 | npm, unmodified, separate worker + `.wasm` | **FreeType taken under the FTL** (not GPL); LGPL as below |
| abslink | Apache-2.0 | JASSUB dependency | notice in package |
| throughput, lfa-ponyfill | MIT | JASSUB dependencies | — |
| **rvfc-polyfill 1.0.8** | **GPL-3.0** | **not shipped**: aliased to an empty MIT shim | — |
| hls.js | Apache-2.0 | existing app | — |
| React, react-router, @vidstack/react, floating-ui, media-captions, scheduler | MIT | existing app | — |
| lucide-react, qrcode.react | ISC | existing app | — |
| Fraunces, Inter fonts | OFL-1.1 | existing app | — |

### The one problem found

`jassub` imports `rvfc-polyfill`, which is **GPL-3.0**. Bundling it would put GPL obligations on the whole app. It
only polyfills `HTMLVideoElement.requestVideoFrameCallback`, which every MME target already implements natively
(Chrome/Edge 83+, Safari 15.4+ incl. iOS/iPadOS, Firefox 132+, Android Chrome/WebView). Both the app
(`web/vite.config.ts`) and the SDK build (`mme/sdk/vite.config.ts`) alias it to `mme/sdk/src/shims/rvfc-polyfill.ts`,
an empty MIT module. **Anyone bundling the SDK themselves must add the same alias.** A check of the built
`web/dist/assets` finds no GPL text or `rvfc-polyfill` code.

### LGPL (FFmpeg, libass in JASSUB)

- The LGPL code is in separate WebAssembly files fetched at run time, never merged into MME's own code, so a user can
  replace them (the web equivalent of dynamic linking): `codecs/libav/*.wasm`, JASSUB's `jassub-worker*.wasm`.
- FFmpeg is configured without `--enable-gpl`, `--enable-version3` or `--enable-nonfree` (see
  `mme/codecs/*.json` and `build.sh`).
- Corresponding source: FFmpeg 9.0.2 (https://ffmpeg.org/releases/), libav.js v6.11.9.0.2
  (https://github.com/Yahweasel/libav.js), dav1d 1.5.4 (https://code.videolan.org/videolan/dav1d), plus MME's only
  modification, `mme/codecs/libav.js-mme.patch`. `mme/codecs/build.sh` rebuilds the exact modules.
- **Written offer:** for three years from distribution, the corresponding source of the LGPL components in any MME
  build is available on request from the distributor of that build.
- Notices to show users (an "Open-source licences" page) are listed in this file; the full licence texts are in the
  upstream packages (`node_modules/*/LICENSE`, `licenses/` folders) and `.build/libav.js/LICENSE.md`.

### Not shipped by MME

- Dolby Atmos and DTS:X object rendering (out of scope): FFmpeg's TrueHD and DTS decoders output the channel bed only,
  and MME mixes converted audio down to stereo.
- No x264/x265 or other GPL encoders: re-encoding uses the browser's own WebCodecs encoder.
- Synthetic benchmark media is generated locally and git-ignored; no third-party media is in the repository.

## 2026-12-05 re-check (what was verified, what is still open)

Verified from package metadata in `web/node_modules` and `mme/core/Cargo.lock` + `~/.cargo/registry` manifests:

| Package | Version | Declared licence (verified) |
| --- | --- | --- |
| mediabunny, @mediabunny/ac3, @mediabunny/dts, @mediabunny/truehd, @mediabunny/flac-encoder | 1.65.2 | MPL-2.0 (codec packages ship `licenses/ffmpeg/COPYING.LGPLv2.1`, flac-encoder `licenses/libflac/COPYING.Xiph`) |
| jassub | 2.5.38 | LGPL-2.1-or-later AND (FTL OR GPL-2.0-or-later) AND MIT AND MIT-Modern-Variant AND ISC AND NTP AND Zlib AND BSL-1.0 |
| wasm-bindgen (+ -macro, -macro-support, -shared) | 0.2.130 | MIT OR Apache-2.0 |
| bumpalo 3.20.4, cfg-if 1.0.5, proc-macro2 1.0.107, quote 1.0.47, rustversion 1.0.23, syn 3.0.10 | | MIT OR Apache-2.0 |
| unicode-ident | 1.0.27 | (MIT OR Apache-2.0) AND Unicode-3.0 |

Phase 5 added **no new dependency** (the downmix, planner, governor and subtitle code is MME's own, MIT).

Checked in the production build (`web/dist`, 2026-12-05): the only "GPL" strings are the LGPL-2.1 licence text inside
the libav.js loaders; no `rvfc-polyfill` code. The libav.js FFmpeg modules are separate `.wasm` files. **Note:** the
mediabunny AC-3/DTS/TrueHD packages embed their FFmpeg (LGPL) WebAssembly *inside* their JavaScript chunk
(`mediabunny-ac3-*.js` etc.), not as a separate `.wasm`; the chunk is still a separate, replaceable file loaded on
demand, but replacing the LGPL part means replacing that whole MPL-2.0 chunk (both are unmodified upstream builds).

What this audit can **not** confirm, and what an operator distributing Marquee/MME still has to do:

- **FFmpeg configure flags** of the committed `mme/codecs/*` modules: the JSON configs and `build.sh` contain no
  `--enable-gpl` / `--enable-nonfree` / `--enable-version3`, but the build directory (`mme/codecs/.build/`) is not in
  the repository, so the binaries were not rebuilt or compared in this audit. Reproducing them with `build.sh`
  (Emscripten; not run on this machine) is the way to verify.
- **mediabunny's FFmpeg builds**: their configure flags are upstream's; their `licenses/ffmpeg` folder ships only the
  LGPL text, which is consistent with an LGPL build but was not verified from the build scripts.
- **Corresponding source (LGPL §6)**: the upstream source links and `mme/codecs/libav.js-mme.patch` are listed above.
  The written offer must name a real contact of whoever distributes a build; MME's repository can't do that for them.
- **Notices shown to users**: Marquee has **no "Open-source licences" page** yet (checked: no such view in
  `web/src`). LGPL/MPL/BSD/Apache notices should be reachable from the app (e.g. serve this file and the upstream
  licence texts under `/licenses/`). Open item for the UI work.
- **libav.js wrapper licence** is taken from upstream source headers (ISC) in the first audit; not re-checked here.

## Notices

- **wasm-bindgen** and the Rust crates above: Copyright (c) their authors, MIT License / Apache License 2.0.
- **libav.js**: Copyright (C) 2019-2026 Yahweasel and contributors. ISC licence for the wrapper (per source file); built FFmpeg parts LGPL.
- **FFmpeg**: Copyright (c) the FFmpeg developers. GNU Lesser General Public License v2.1 or later.
- **dav1d**: Copyright © 2018-2025, VideoLAN and dav1d authors. BSD 2-Clause.
- **zlib**: (C) 1995-2026 Jean-loup Gailly and Mark Adler. Zlib licence.
- **mediabunny**: Copyright (c) Vanilagy. Mozilla Public License 2.0.
- **libFLAC**: Copyright (C) Xiph.Org Foundation and contributors. BSD-style licence.
- **JASSUB / libass / FreeType / HarfBuzz / FriBidi / fontconfig**: see `jassub/LICENSE`; FreeType under the FreeType
  Project Licence (FTL).
- **abslink**: Apache License 2.0. **throughput**, **lfa-ponyfill**: MIT.
