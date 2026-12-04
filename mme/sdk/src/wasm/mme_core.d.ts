/* tslint:disable */
/* eslint-disable */

export class BufferPlanner {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Seconds of film worth holding ahead of the playhead on `lane`.
     */
    ahead_target(lane: number): number;
    /**
     * Bytes `lane` may still produce now, given `bytes_ahead` already held ahead of the playhead (appended +
     * queued) and the largest fragment seen. Room is left for two fragments (one appending, one in flight), so a
     * lane never pushes the SourceBuffer into the browser's own eviction. 0 = stop.
     */
    byte_budget(lane: number, bytes_ahead: number, max_chunk: number): number;
    /**
     * Hard byte cap of a lane.
     */
    cap(lane: number): number;
    /**
     * Preset per device class: 0 phone, 1 tablet, 2 desktop, 3 tv.
     */
    static for_device(_class: number): BufferPlanner;
    /**
     * Planner sized from a [`MemoryBudget`] (device class, device memory, preferences).
     */
    static from_budget(b: MemoryBudget): BufferPlanner;
    /**
     * Network headroom: measured throughput over the stream's bitrate (both lanes). 0 = unknown.
     */
    headroom(): number;
    network_bps(): number;
    /**
     * `budget_bytes`: total bytes the page should hold ahead of the playhead across both lanes.
     */
    constructor(budget_bytes: number, min_ahead: number, max_ahead: number);
    /**
     * Record `bytes` produced for `film_secs` seconds of film on `lane`.
     */
    observe(lane: number, bytes: number, film_secs: number): void;
    /**
     * Network throughput measured by the reader (bits per second).
     */
    observe_network(bps: number): void;
    /**
     * `film_secs` of film arrived on `lane` over `wall_secs` of real time while the lane was running.
     */
    observe_speed(lane: number, film_secs: number, wall_secs: number): void;
    /**
     * The browser refused data on `lane`: aim lower from now on.
     */
    on_quota(lane: number): void;
    /**
     * The film was sought: the next measurements describe a different part of the film.
     */
    on_seek(): void;
    /**
     * [`should_run`] with hysteresis and paused handling, for the pacing tick. Once a lane reaches its target it
     * stays off until it has drained by [`refill_window`]; `paused_secs` > 600 (ten minutes paused) holds the
     * buffer at `min_ahead` instead of filling to the full target (no data spent on a film nobody is watching).
     */
    pace(lane: number, ahead: number, queued: number, this_end: number, other_end: number, other_active: boolean, paused_secs: number): boolean;
    rate(lane: number): number;
    /**
     * Seconds to let a full lane drain before producing again (low-water = target − refill). A fast link
     * refills in big gulps rarely; a slow one tops up early so the buffer never runs low.
     */
    refill_window(lane: number): number;
    set_max_skew(secs: number): void;
    /**
     * Should `lane` produce more now?
     *
     * `ahead`: seconds buffered ahead of the playhead on this lane. `queued`: seconds produced but not yet
     * appended. `this_end` / `other_end`: film time each lane has produced up to. `other_active`: the other lane
     * exists and hasn't finished.
     */
    should_run(lane: number, ahead: number, queued: number, this_end: number, other_end: number, other_active: boolean): boolean;
    /**
     * Film seconds produced per second of real time (0 = not measured). Below 1 the lane can't keep up with
     * playback: buffering is then the pipeline (network or decoder), not the buffer size.
     */
    speed(lane: number): number;
    squeeze(lane: number): number;
}

export class CodecInfo {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Can a stream at this level be `width`x`height` at `fps`? (true when the level is unknown)
     */
    fits(width: number, height: number, fps: number): boolean;
    /**
     * Is this a 4K60-class stream (level allows 3840x2160 at 60 fps)?
     */
    uhd60_class(): boolean;
    readonly family: string;
    bit_depth: number;
    dolby_vision: boolean;
    high_tier: boolean;
    level: number;
    /**
     * Max luma samples per second the level allows (0 when unknown).
     */
    max_luma_rate: number;
    profile: number;
    valid: boolean;
}

export class Decision {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    action: number;
    attempt: number;
    delay_ms: number;
}

export class DecodeGovernor {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Output height to re-encode at (the source height until level 3).
     */
    height(): number;
    level(): number;
    constructor(content_fps: number, source_height: number);
    /**
     * Feed a measurement: `fps` decoded per busy second, `ahead` seconds buffered, at `now` (seconds).
     * Returns STEP_DOWN when the next level should be applied (then read `skip_loop_filter` / `height`).
     */
    observe(now: number, fps: number, ahead: number): number;
    /**
     * Last decode rate fed in.
     */
    rate(): number;
    /**
     * FFmpeg `skip_loop_filter` value for this level: "default", "nonref" or "all".
     */
    skip_loop_filter(): string;
    /**
     * Decode speed relative to real time (≥ 1 keeps up).
     */
    speed(): number;
}

/**
 * Stereo downmixer with optional peak limiting. Input: planar f32 (`channels` planes of `frames` samples, one
 * after the other). Output: planar stereo (`frames` left samples, then `frames` right samples). Sample rate and
 * timing are untouched: one output frame per input frame, so timestamps carry over unchanged.
 */
export class Downmixer {
    free(): void;
    [Symbol.dispose](): void;
    channels(): number;
    /**
     * `[l0, r0, l1, r1, ...]` per input channel.
     */
    coefficients(): Float32Array;
    layout(): string;
    /**
     * Share of frames where the limiter had to pull the level down.
     */
    limited_ratio(): number;
    /**
     * The layout used (as a float mask).
     */
    mask(): number;
    /**
     * Deepest gain reduction so far, in dB (0 = the limiter never acted).
     */
    max_reduction_db(): number;
    /**
     * `mask`: FFmpeg channel mask (0 = unknown: the codec's default for this count). A float because JavaScript
     * numbers carry the 38 bits FFmpeg uses exactly. `protect`: 0 limiter, 1 normalise, 2 none.
     */
    constructor(codec: string, channels: number, mask: number, sample_rate: number, lfe_gain: number, protect: number);
    /**
     * Mix one block. `input.len()` must be `channels * frames`.
     */
    process(input: Float32Array | number[], frames: number): Float32Array;
    /**
     * Forget the limiter state (after a seek).
     */
    reset(): void;
}

export class FrameStats {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Frames per second implied by the median interval.
     */
    fps(): number;
    /**
     * Intervals longer than 1.5x the expected frame time (visible judder).
     */
    jank(expected_ms: number): number;
    len(): number;
    mean(): number;
    constructor();
    /**
     * Percentile (0..100) of the recorded intervals.
     */
    percentile(p: number): number;
    /**
     * Record the time between two presented frames, in milliseconds.
     */
    push(interval_ms: number): void;
    reset(): void;
    total(): number;
}

/**
 * Memory budget per device: bytes each SourceBuffer may hold ahead of the playhead, the reader's cache, and the
 * time window. From the device class and `navigator.deviceMemory` (GB, rounded down by the browser to 0.25 … 8;
 * 0 = unknown), within what browsers accept (Chrome: ~150 MB video and ~12 MB audio per SourceBuffer; low-memory
 * Android: ~30 MB / ~2 MB; Safari's ManagedMediaSource decides itself and evicts under pressure).
 */
export class MemoryBudget {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * `class`: 0 phone, 1 tablet, 2 desktop, 3 tv. `memory_gb`: navigator.deviceMemory (0 = unknown).
     * `scale`: the viewer's buffering preference (0.5 "data saver" … 1 normal … 2 "long"): scales the time window
     * and, up to the browser limits, the byte budgets.
     */
    static for_device(_class: number, memory_gb: number, scale: number): MemoryBudget;
    audio_bytes: number;
    cache_bytes: number;
    /**
     * Bytes the worker may have in flight to the main thread.
     */
    inflight_bytes: number;
    max_ahead: number;
    min_ahead: number;
    video_bytes: number;
}

export class PgsDecoder {
    free(): void;
    [Symbol.dispose](): void;
    constructor();
    /**
     * Feed bytes: a `.sup` chunk (segments with "PG" headers; `pts` ignored) or a Matroska block (bare segments
     * shown at `pts` seconds). Returns how many display sets are ready to `take()`.
     */
    push(data: Uint8Array | number[], pts: number): number;
    /**
     * Forget everything (after a seek).
     */
    reset(): void;
    /**
     * The oldest finished display set.
     */
    take(): PgsDisplaySet | undefined;
}

/**
 * Everything shown from `pts` until the next display set (no rects = clear the screen).
 */
export class PgsDisplaySet {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    rect(i: number): PgsRect | undefined;
    rect_count(): number;
    height: number;
    pts: number;
    width: number;
}

/**
 * One decoded subtitle bitmap, positioned in the composition (video) coordinate space.
 */
export class PgsRect {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    height: number;
    width: number;
    x: number;
    y: number;
    /**
     * Straight (not premultiplied) RGBA, width * height * 4 bytes: ready for `new ImageData(...)`.
     */
    readonly rgba: Uint8Array;
}

export class Recovery {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Classify an error message from the browser or mediabunny.
     */
    static classify(message: string): number;
    constructor();
    /**
     * Decide what to do about a failure of `kind` at `now_ms`.
     */
    on_error(kind: number, now_ms: number): Decision;
    /**
     * Healthy playback for a while clears the history.
     */
    on_healthy(now_ms: number, healthy_for_ms: number): void;
    total(): number;
}

/**
 * ITU-T H.273 code points (2 = unspecified). `found` is false when no SPS / VUI colour description was present.
 */
export class VideoColor {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    bit_depth: number;
    found: boolean;
    full_range: boolean;
    matrix: number;
    primaries: number;
    transfer: number;
}

/**
 * Seconds buffered ahead of `t` in the range list (0 if `t` isn't inside a range).
 */
export function buffered_ahead(t: number, starts: Float64Array | number[], ends: Float64Array | number[]): number;

export function channel_layout_name(mask: number): string;

/**
 * The layout (FFmpeg mask, as a float) a decoder's output has when it only reports `channels`.
 */
export function default_channel_layout(codec: string, channels: number): number;

/**
 * Where to jump to get past a hole near `t`, or NaN when there is nothing to do.
 *
 * A jump happens when `t` is outside every range (or within `edge` seconds of the end of the one it's in) and the
 * next range starts less than `max_gap` seconds later.
 */
export function gap_jump(t: number, starts: Float64Array | number[], ends: Float64Array | number[], max_gap: number): number;

/**
 * Start of a hole in a lane's buffer between the playhead and data already buffered further on (the browser
 * evicted from the middle, or an append was lost), or NaN. Only holes starting within `horizon` seconds of `t`
 * and wider than `min_hole` count: those will stall playback unless the lane re-fetches from there.
 */
export function hole_ahead(t: number, starts: Float64Array | number[], ends: Float64Array | number[], horizon: number, min_hole: number): number;

/**
 * Parse a codec string such as `hvc1.2.4.L153.B0`, `avc1.640033`, `av01.0.13M.10`, `vp09.02.51.10`.
 */
export function parse_codec(s: string): CodecInfo;

export function subs_cue_count(text: string): number;

/**
 * Convert any supported subtitle text to WebVTT, shifted by `shift` seconds (positive shows them later).
 */
export function subs_to_vtt(text: string, shift: number): string;

export function version(): string;

/**
 * Find the colour description in `data`: Annex B (00 00 01 start codes) or an avcC / hvcC record.
 * `codec`: "h264" or "hevc" (FFmpeg names).
 */
export function video_color(data: Uint8Array | number[], codec: string): VideoColor;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_bufferplanner_free: (a: number, b: number) => void;
    readonly __wbg_codecinfo_free: (a: number, b: number) => void;
    readonly __wbg_decision_free: (a: number, b: number) => void;
    readonly __wbg_decodegovernor_free: (a: number, b: number) => void;
    readonly __wbg_downmixer_free: (a: number, b: number) => void;
    readonly __wbg_framestats_free: (a: number, b: number) => void;
    readonly __wbg_get_codecinfo_bit_depth: (a: number) => number;
    readonly __wbg_get_codecinfo_dolby_vision: (a: number) => number;
    readonly __wbg_get_codecinfo_high_tier: (a: number) => number;
    readonly __wbg_get_codecinfo_level: (a: number) => number;
    readonly __wbg_get_codecinfo_max_luma_rate: (a: number) => number;
    readonly __wbg_get_codecinfo_profile: (a: number) => number;
    readonly __wbg_get_codecinfo_valid: (a: number) => number;
    readonly __wbg_get_decision_action: (a: number) => number;
    readonly __wbg_get_decision_attempt: (a: number) => number;
    readonly __wbg_get_decision_delay_ms: (a: number) => number;
    readonly __wbg_get_memorybudget_audio_bytes: (a: number) => number;
    readonly __wbg_get_memorybudget_cache_bytes: (a: number) => number;
    readonly __wbg_get_memorybudget_inflight_bytes: (a: number) => number;
    readonly __wbg_get_memorybudget_max_ahead: (a: number) => number;
    readonly __wbg_get_memorybudget_min_ahead: (a: number) => number;
    readonly __wbg_get_memorybudget_video_bytes: (a: number) => number;
    readonly __wbg_get_pgsdisplayset_height: (a: number) => number;
    readonly __wbg_get_pgsdisplayset_pts: (a: number) => number;
    readonly __wbg_get_pgsdisplayset_width: (a: number) => number;
    readonly __wbg_get_pgsrect_height: (a: number) => number;
    readonly __wbg_get_pgsrect_width: (a: number) => number;
    readonly __wbg_get_pgsrect_x: (a: number) => number;
    readonly __wbg_get_pgsrect_y: (a: number) => number;
    readonly __wbg_get_videocolor_bit_depth: (a: number) => number;
    readonly __wbg_get_videocolor_found: (a: number) => number;
    readonly __wbg_get_videocolor_full_range: (a: number) => number;
    readonly __wbg_get_videocolor_matrix: (a: number) => number;
    readonly __wbg_get_videocolor_primaries: (a: number) => number;
    readonly __wbg_get_videocolor_transfer: (a: number) => number;
    readonly __wbg_memorybudget_free: (a: number, b: number) => void;
    readonly __wbg_pgsdecoder_free: (a: number, b: number) => void;
    readonly __wbg_pgsdisplayset_free: (a: number, b: number) => void;
    readonly __wbg_pgsrect_free: (a: number, b: number) => void;
    readonly __wbg_recovery_free: (a: number, b: number) => void;
    readonly __wbg_set_codecinfo_bit_depth: (a: number, b: number) => void;
    readonly __wbg_set_codecinfo_dolby_vision: (a: number, b: number) => void;
    readonly __wbg_set_codecinfo_high_tier: (a: number, b: number) => void;
    readonly __wbg_set_codecinfo_level: (a: number, b: number) => void;
    readonly __wbg_set_codecinfo_max_luma_rate: (a: number, b: number) => void;
    readonly __wbg_set_codecinfo_profile: (a: number, b: number) => void;
    readonly __wbg_set_codecinfo_valid: (a: number, b: number) => void;
    readonly __wbg_set_decision_action: (a: number, b: number) => void;
    readonly __wbg_set_decision_attempt: (a: number, b: number) => void;
    readonly __wbg_set_decision_delay_ms: (a: number, b: number) => void;
    readonly __wbg_set_memorybudget_audio_bytes: (a: number, b: number) => void;
    readonly __wbg_set_memorybudget_cache_bytes: (a: number, b: number) => void;
    readonly __wbg_set_memorybudget_inflight_bytes: (a: number, b: number) => void;
    readonly __wbg_set_memorybudget_max_ahead: (a: number, b: number) => void;
    readonly __wbg_set_memorybudget_min_ahead: (a: number, b: number) => void;
    readonly __wbg_set_memorybudget_video_bytes: (a: number, b: number) => void;
    readonly __wbg_set_pgsdisplayset_height: (a: number, b: number) => void;
    readonly __wbg_set_pgsdisplayset_pts: (a: number, b: number) => void;
    readonly __wbg_set_pgsdisplayset_width: (a: number, b: number) => void;
    readonly __wbg_set_pgsrect_height: (a: number, b: number) => void;
    readonly __wbg_set_pgsrect_width: (a: number, b: number) => void;
    readonly __wbg_set_pgsrect_x: (a: number, b: number) => void;
    readonly __wbg_set_pgsrect_y: (a: number, b: number) => void;
    readonly __wbg_set_videocolor_bit_depth: (a: number, b: number) => void;
    readonly __wbg_set_videocolor_found: (a: number, b: number) => void;
    readonly __wbg_set_videocolor_full_range: (a: number, b: number) => void;
    readonly __wbg_set_videocolor_matrix: (a: number, b: number) => void;
    readonly __wbg_set_videocolor_primaries: (a: number, b: number) => void;
    readonly __wbg_set_videocolor_transfer: (a: number, b: number) => void;
    readonly __wbg_videocolor_free: (a: number, b: number) => void;
    readonly buffered_ahead: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly bufferplanner_ahead_target: (a: number, b: number) => number;
    readonly bufferplanner_byte_budget: (a: number, b: number, c: number, d: number) => number;
    readonly bufferplanner_cap: (a: number, b: number) => number;
    readonly bufferplanner_for_device: (a: number) => number;
    readonly bufferplanner_from_budget: (a: number) => number;
    readonly bufferplanner_headroom: (a: number) => number;
    readonly bufferplanner_network_bps: (a: number) => number;
    readonly bufferplanner_new: (a: number, b: number, c: number) => number;
    readonly bufferplanner_observe: (a: number, b: number, c: number, d: number) => void;
    readonly bufferplanner_observe_network: (a: number, b: number) => void;
    readonly bufferplanner_observe_speed: (a: number, b: number, c: number, d: number) => void;
    readonly bufferplanner_on_quota: (a: number, b: number) => void;
    readonly bufferplanner_on_seek: (a: number) => void;
    readonly bufferplanner_pace: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => number;
    readonly bufferplanner_rate: (a: number, b: number) => number;
    readonly bufferplanner_refill_window: (a: number, b: number) => number;
    readonly bufferplanner_set_max_skew: (a: number, b: number) => void;
    readonly bufferplanner_should_run: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly bufferplanner_speed: (a: number, b: number) => number;
    readonly bufferplanner_squeeze: (a: number, b: number) => number;
    readonly channel_layout_name: (a: number) => [number, number];
    readonly codecinfo_family: (a: number) => [number, number];
    readonly codecinfo_fits: (a: number, b: number, c: number, d: number) => number;
    readonly codecinfo_uhd60_class: (a: number) => number;
    readonly decodegovernor_height: (a: number) => number;
    readonly decodegovernor_level: (a: number) => number;
    readonly decodegovernor_new: (a: number, b: number) => number;
    readonly decodegovernor_observe: (a: number, b: number, c: number, d: number) => number;
    readonly decodegovernor_rate: (a: number) => number;
    readonly decodegovernor_skip_loop_filter: (a: number) => [number, number];
    readonly decodegovernor_speed: (a: number) => number;
    readonly default_channel_layout: (a: number, b: number, c: number) => number;
    readonly downmixer_channels: (a: number) => number;
    readonly downmixer_coefficients: (a: number) => [number, number];
    readonly downmixer_layout: (a: number) => [number, number];
    readonly downmixer_limited_ratio: (a: number) => number;
    readonly downmixer_mask: (a: number) => number;
    readonly downmixer_max_reduction_db: (a: number) => number;
    readonly downmixer_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly downmixer_process: (a: number, b: number, c: number, d: number) => [number, number];
    readonly downmixer_reset: (a: number) => void;
    readonly framestats_fps: (a: number) => number;
    readonly framestats_jank: (a: number, b: number) => number;
    readonly framestats_len: (a: number) => number;
    readonly framestats_mean: (a: number) => number;
    readonly framestats_new: () => number;
    readonly framestats_percentile: (a: number, b: number) => number;
    readonly framestats_push: (a: number, b: number) => void;
    readonly framestats_reset: (a: number) => void;
    readonly framestats_total: (a: number) => number;
    readonly gap_jump: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
    readonly hole_ahead: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly memorybudget_for_device: (a: number, b: number, c: number) => number;
    readonly parse_codec: (a: number, b: number) => number;
    readonly pgsdecoder_new: () => number;
    readonly pgsdecoder_push: (a: number, b: number, c: number, d: number) => number;
    readonly pgsdecoder_reset: (a: number) => void;
    readonly pgsdecoder_take: (a: number) => number;
    readonly pgsdisplayset_rect: (a: number, b: number) => number;
    readonly pgsdisplayset_rect_count: (a: number) => number;
    readonly pgsrect_rgba: (a: number) => [number, number];
    readonly recovery_classify: (a: number, b: number) => number;
    readonly recovery_new: () => number;
    readonly recovery_on_error: (a: number, b: number, c: number) => number;
    readonly recovery_on_healthy: (a: number, b: number, c: number) => void;
    readonly recovery_total: (a: number) => number;
    readonly subs_cue_count: (a: number, b: number) => number;
    readonly subs_to_vtt: (a: number, b: number, c: number) => [number, number];
    readonly version: () => [number, number];
    readonly video_color: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
