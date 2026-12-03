# MME benchmarks · v0.1.0-alpha.1

Raw data: [`mme/bench/results/m1-v0.1.0-alpha.1.json`](../mme/bench/results/m1-v0.1.0-alpha.1.json) (page metrics) and
[`proc-m1-v0.1.0-alpha.1.jsonl`](../mme/bench/results/proc-m1-v0.1.0-alpha.1.jsonl) (per-second process CPU/RSS).
Regenerate the table with `node mme/bench/report.mjs <results.json> <proc.jsonl>`.

## Setup

* Apple M1, 8 GB, macOS. Chromium 156 (the Claude desktop app's built-in browser, visible and in front).
* Synthetic clips from `mme/bench/make-media.sh` (40 s each), served locally by Vite. **Localhost is far faster
  than a CDN or Cloudflare Tunnel**, so network-bound effects (start-up over a slow link, refills) are not shown.
* Each run: open, first frame, 15 s of playback, a seek to 60%, 4 s more. Muted (autoplay). Engine order rotates per
  file so no engine always inherits the previous runs' garbage.

## Playback

| file | engine | first frame ms | seek ms | fps | dropped | p95 / p99 frame ms | rebuffers | main-thread heap growth MB | CPU % over idle |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 4K60 HEVC Main10 + AC-3 5.1 (MKV) | native | 71 | 70 | 59.9 | 0/1155 | 33.7 / 35.3 | 0 | 0 | 26 |
| | legacy remux | 364 | 19 | 59.9 | 11/1156 | 18.6 / 33.4 | 0 | 541 | 27 |
| | **MME** | 492 | 28 | 59.9 | **1/1156** | 33.5 / 35.2 | 0 | **124** | 39 |
| 4K60 HEVC + AAC (MP4) | native | 77 | 68 | 59.9 | 0/1151 | 34.4 / 35.3 | 0 | 0 | 26 |
| | legacy remux | 76 | 658 | 59.9 | 0/1154 | 33.8 / 35.3 | 0 | 323 | 26 |
| | **MME** | 75 | 640 | 59.9 | 0/1152 | 18.6 / 34.2 | 0 | **144** | 26 |
| 1080p24 H.264 + E-AC-3 & AAC (MKV, 2 audio) | native | 45 | 17 | 20.0* | 0/466 | 66.6 / 66.7 | 0 | 0 | 17 |
| | legacy remux | 178 | 15 | 20.0* | 0/466 | 66.7 / 66.8 | 0 | 116 | 17 |
| | **MME** | 160 | 15 | 20.0* | 0/466 | 66.5 / 66.9 | 0 | **29** | 21 |
| 1080p30 H.264 + AAC (MP4) | native | 44 | 20 | 30.0 | 2/579 | 50.8 / 57.0 | 0 | 0 | 18 |
| | legacy remux | 61 | 83 | 30.0 | 4/581 | 50.7 / 66.6 | 0 | 124 | 20 |
| | **MME** | 61 | 77 | 30.0 | 4/578 | 50.1 / 57.4 | 0 | **39** | 19 |
| 1080p30 AV1 + Opus (WebM) | native | 51 | 180 | 30.0 | 23/641 | 50.0 / 83.2 | 0 | 0 | 37 |
| | legacy remux | 89 | 78 | 30.0 | 0/582 | 66.6 / 66.8 | 0 | 89 | 28 |
| | **MME** | 77 | 27 | 30.0 | 6/579 | 50.1 / 72.8 | 0 | **20** | 28 |

\* 24 fps content on a 60 Hz display is presented on a 3:2 cadence (alternating 33/50 ms), so the median-based fps
reads 20; frame counts confirm every frame was shown.

Extra repeats of the hardest file (4K60 Main10 + AC-3, 3 runs each, alternating order):
first frame MME 239–390 ms vs legacy 160–340 ms; dropped MME 0–2 vs legacy 0–80; heap growth MME 67–134 MB vs
legacy 39–460 MB.

### What this shows

* **Smooth 4K60 on all three paths.** Every engine holds 59.9 fps on both 4K60 HEVC clips with zero rebuffers. MME
  dropped 0–2 frames per 4K run in the repeats and 1 here, against 0–80 for the legacy remux.
* **Much less main-thread memory.** Demuxing, the 160 MB read cache and audio conversion live in the worker, so the
  page's heap grows 2–5× less with MME (20–144 MB vs 89–541 MB). The worker's own heap is not in that number, and
  whole-process RSS (below) was too noisy to show the total.
* **No main-thread long tasks** for any engine except one 56 ms blip in the MME AC-3 run.
* **Seeking** is as fast or faster with MME on four of five files (15–77 ms; 9 ms slower on 4K + AC-3). Both remux
  engines take about 650 ms to seek in the 4K MP4, whose key frames are 2 s apart; native seeks there in 68 ms.
* **Start-up** matches legacy within noise on four files. On 4K + AC-3 MME is about 100 ms slower: the worker loads
  the AC-3 decoder the first time a film needs it (later plays reuse the warm worker).
* **CPU** is the same as legacy within noise, except one 4K AC-3 run (39% vs 27%), which needs repeating before
  reading anything into it.

### Not measurable here

* **Process RAM.** `sample-proc.mjs` sums every "Claude Helper" process, and the desktop app's own memory moved by
  hundreds of MB between the idle baseline and the runs (deltas came out negative). Use a dedicated Chrome profile
  with nothing else open for RSS.
* **Phones, tablets, Windows, Linux, Safari, Firefox.** Only measured on this Mac in Chromium so far.

## WebCodecs decode headroom

Decoding the first 10 s of each video track as fast as possible in a worker (`decode.worker.ts`):

| file | acceleration | WebGPU draw | decode fps | vs real time | draw ms/frame |
| --- | --- | --- | --- | --- | --- |
| 4K60 HEVC Main10 | prefer-hardware | no | 189.6 | 3.16× | – |
| 4K60 HEVC Main10 | prefer-hardware | yes | 185.7 | 3.09× | 0.25 |
| 4K60 HEVC Main10 | prefer-software | – | not supported | – | – |
| 1080p30 H.264 | prefer-hardware | no | 733.6 | 24.45× | – |
| 1080p30 H.264 | prefer-software | no | 710.2 | 23.67× | – |
| 1080p30 AV1 | prefer-hardware | – | not supported (M1 has no AV1 decoder) | – | – |
| 1080p30 AV1 | prefer-software | no | 773.6 | 25.79× | – |

The M1 decodes 4K60 HEVC 10-bit at about 3× real time in hardware, and drawing each frame through WebGPU
(`importExternalTexture`) costs about 0.25 ms. There is no software HEVC path in Chromium here, so HEVC playback depends
on the hardware decoder. That is what MME's capability probe checks and reports.

## Functional checks (same session)

* All 15 engine × file runs played. Every audio codec in the set was handled: AAC, Opus copied; AC-3 5.1 and
  E-AC-3 decoded in the worker and re-encoded to AAC stereo.
* Audio switch (E-AC-3 converted ↔ AAC copied) during playback: the picture kept playing and only the sound lane
  restarted.
* Recovery, with failures injected through `MmeSession.injectFault`:
  * a network error on both lanes during start-up: each lane retried on its own, and playback continued;
  * a decoder error: the session restarted at the same second, and playback continued;
  * a second decoder error within the window: handed to the player's fallback ladder after 1.2 s.
* Bug found and fixed in this round: after an audio-lane failure, the video lane could fill Chrome's MSE quota while
  waiting, and the quota back-off loop blocked the restart for up to 60 s. The loop now stops as soon as its lane
  restarts, and the desktop budget is 120 MB (under Chrome's ~150 MB video quota).
