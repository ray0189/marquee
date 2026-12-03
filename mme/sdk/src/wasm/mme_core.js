/* @ts-self-types="./mme_core.d.ts" */

export class BufferPlanner {
    static __wrap(ptr) {
        const obj = Object.create(BufferPlanner.prototype);
        obj.__wbg_ptr = ptr;
        BufferPlannerFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        BufferPlannerFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_bufferplanner_free(ptr, 0);
    }
    /**
     * Seconds of film worth holding ahead of the playhead on `lane`.
     * @param {number} lane
     * @returns {number}
     */
    ahead_target(lane) {
        const ret = wasm.bufferplanner_ahead_target(this.__wbg_ptr, lane);
        return ret;
    }
    /**
     * Preset per device class: 0 phone, 1 tablet, 2 desktop, 3 tv.
     * @param {number} _class
     * @returns {BufferPlanner}
     */
    static for_device(_class) {
        const ret = wasm.bufferplanner_for_device(_class);
        return BufferPlanner.__wrap(ret);
    }
    /**
     * `budget_bytes`: total bytes the page should hold ahead of the playhead across both lanes.
     * @param {number} budget_bytes
     * @param {number} min_ahead
     * @param {number} max_ahead
     */
    constructor(budget_bytes, min_ahead, max_ahead) {
        const ret = wasm.bufferplanner_new(budget_bytes, min_ahead, max_ahead);
        this.__wbg_ptr = ret;
        BufferPlannerFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Record `bytes` produced for `film_secs` seconds of film on `lane`.
     * @param {number} lane
     * @param {number} bytes
     * @param {number} film_secs
     */
    observe(lane, bytes, film_secs) {
        wasm.bufferplanner_observe(this.__wbg_ptr, lane, bytes, film_secs);
    }
    /**
     * The browser refused data on `lane`: aim lower from now on.
     * @param {number} lane
     */
    on_quota(lane) {
        wasm.bufferplanner_on_quota(this.__wbg_ptr, lane);
    }
    /**
     * @param {number} lane
     * @returns {number}
     */
    rate(lane) {
        const ret = wasm.bufferplanner_rate(this.__wbg_ptr, lane);
        return ret;
    }
    /**
     * @param {number} secs
     */
    set_max_skew(secs) {
        wasm.bufferplanner_set_max_skew(this.__wbg_ptr, secs);
    }
    /**
     * Should `lane` produce more now?
     *
     * `ahead`: seconds buffered ahead of the playhead on this lane. `queued`: seconds produced but not yet
     * appended. `this_end` / `other_end`: film time each lane has produced up to. `other_active`: the other lane
     * exists and hasn't finished.
     * @param {number} lane
     * @param {number} ahead
     * @param {number} queued
     * @param {number} this_end
     * @param {number} other_end
     * @param {boolean} other_active
     * @returns {boolean}
     */
    should_run(lane, ahead, queued, this_end, other_end, other_active) {
        const ret = wasm.bufferplanner_should_run(this.__wbg_ptr, lane, ahead, queued, this_end, other_end, other_active);
        return ret !== 0;
    }
    /**
     * @param {number} lane
     * @returns {number}
     */
    squeeze(lane) {
        const ret = wasm.bufferplanner_squeeze(this.__wbg_ptr, lane);
        return ret;
    }
}
if (Symbol.dispose) BufferPlanner.prototype[Symbol.dispose] = BufferPlanner.prototype.free;

export class CodecInfo {
    static __wrap(ptr) {
        const obj = Object.create(CodecInfo.prototype);
        obj.__wbg_ptr = ptr;
        CodecInfoFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        CodecInfoFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_codecinfo_free(ptr, 0);
    }
    /**
     * @returns {string}
     */
    get family() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.codecinfo_family(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * Can a stream at this level be `width`x`height` at `fps`? (true when the level is unknown)
     * @param {number} width
     * @param {number} height
     * @param {number} fps
     * @returns {boolean}
     */
    fits(width, height, fps) {
        const ret = wasm.codecinfo_fits(this.__wbg_ptr, width, height, fps);
        return ret !== 0;
    }
    /**
     * Is this a 4K60-class stream (level allows 3840x2160 at 60 fps)?
     * @returns {boolean}
     */
    uhd60_class() {
        const ret = wasm.codecinfo_uhd60_class(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {number}
     */
    get bit_depth() {
        const ret = wasm.__wbg_get_codecinfo_bit_depth(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {boolean}
     */
    get dolby_vision() {
        const ret = wasm.__wbg_get_codecinfo_dolby_vision(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {boolean}
     */
    get high_tier() {
        const ret = wasm.__wbg_get_codecinfo_high_tier(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {number}
     */
    get level() {
        const ret = wasm.__wbg_get_codecinfo_level(this.__wbg_ptr);
        return ret;
    }
    /**
     * Max luma samples per second the level allows (0 when unknown).
     * @returns {number}
     */
    get max_luma_rate() {
        const ret = wasm.__wbg_get_codecinfo_max_luma_rate(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {number}
     */
    get profile() {
        const ret = wasm.__wbg_get_codecinfo_profile(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {boolean}
     */
    get valid() {
        const ret = wasm.__wbg_get_codecinfo_valid(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @param {number} arg0
     */
    set bit_depth(arg0) {
        wasm.__wbg_set_codecinfo_bit_depth(this.__wbg_ptr, arg0);
    }
    /**
     * @param {boolean} arg0
     */
    set dolby_vision(arg0) {
        wasm.__wbg_set_codecinfo_dolby_vision(this.__wbg_ptr, arg0);
    }
    /**
     * @param {boolean} arg0
     */
    set high_tier(arg0) {
        wasm.__wbg_set_codecinfo_high_tier(this.__wbg_ptr, arg0);
    }
    /**
     * @param {number} arg0
     */
    set level(arg0) {
        wasm.__wbg_set_codecinfo_level(this.__wbg_ptr, arg0);
    }
    /**
     * Max luma samples per second the level allows (0 when unknown).
     * @param {number} arg0
     */
    set max_luma_rate(arg0) {
        wasm.__wbg_set_codecinfo_max_luma_rate(this.__wbg_ptr, arg0);
    }
    /**
     * @param {number} arg0
     */
    set profile(arg0) {
        wasm.__wbg_set_codecinfo_profile(this.__wbg_ptr, arg0);
    }
    /**
     * @param {boolean} arg0
     */
    set valid(arg0) {
        wasm.__wbg_set_codecinfo_valid(this.__wbg_ptr, arg0);
    }
}
if (Symbol.dispose) CodecInfo.prototype[Symbol.dispose] = CodecInfo.prototype.free;

export class Decision {
    static __wrap(ptr) {
        const obj = Object.create(Decision.prototype);
        obj.__wbg_ptr = ptr;
        DecisionFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        DecisionFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_decision_free(ptr, 0);
    }
    /**
     * @returns {number}
     */
    get action() {
        const ret = wasm.__wbg_get_decision_action(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {number}
     */
    get attempt() {
        const ret = wasm.__wbg_get_decision_attempt(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    get delay_ms() {
        const ret = wasm.__wbg_get_decision_delay_ms(this.__wbg_ptr);
        return ret;
    }
    /**
     * @param {number} arg0
     */
    set action(arg0) {
        wasm.__wbg_set_decision_action(this.__wbg_ptr, arg0);
    }
    /**
     * @param {number} arg0
     */
    set attempt(arg0) {
        wasm.__wbg_set_decision_attempt(this.__wbg_ptr, arg0);
    }
    /**
     * @param {number} arg0
     */
    set delay_ms(arg0) {
        wasm.__wbg_set_decision_delay_ms(this.__wbg_ptr, arg0);
    }
}
if (Symbol.dispose) Decision.prototype[Symbol.dispose] = Decision.prototype.free;

export class FrameStats {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        FrameStatsFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_framestats_free(ptr, 0);
    }
    /**
     * Frames per second implied by the median interval.
     * @returns {number}
     */
    fps() {
        const ret = wasm.framestats_fps(this.__wbg_ptr);
        return ret;
    }
    /**
     * Intervals longer than 1.5x the expected frame time (visible judder).
     * @param {number} expected_ms
     * @returns {number}
     */
    jank(expected_ms) {
        const ret = wasm.framestats_jank(this.__wbg_ptr, expected_ms);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    len() {
        const ret = wasm.framestats_len(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    mean() {
        const ret = wasm.framestats_mean(this.__wbg_ptr);
        return ret;
    }
    constructor() {
        const ret = wasm.framestats_new();
        this.__wbg_ptr = ret;
        FrameStatsFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Percentile (0..100) of the recorded intervals.
     * @param {number} p
     * @returns {number}
     */
    percentile(p) {
        const ret = wasm.framestats_percentile(this.__wbg_ptr, p);
        return ret;
    }
    /**
     * Record the time between two presented frames, in milliseconds.
     * @param {number} interval_ms
     */
    push(interval_ms) {
        wasm.framestats_push(this.__wbg_ptr, interval_ms);
    }
    reset() {
        wasm.framestats_reset(this.__wbg_ptr);
    }
    /**
     * @returns {number}
     */
    total() {
        const ret = wasm.framestats_total(this.__wbg_ptr);
        return ret;
    }
}
if (Symbol.dispose) FrameStats.prototype[Symbol.dispose] = FrameStats.prototype.free;

export class PgsDecoder {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        PgsDecoderFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_pgsdecoder_free(ptr, 0);
    }
    constructor() {
        const ret = wasm.pgsdecoder_new();
        this.__wbg_ptr = ret;
        PgsDecoderFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Feed bytes: a `.sup` chunk (segments with "PG" headers; `pts` ignored) or a Matroska block (bare segments
     * shown at `pts` seconds). Returns how many display sets are ready to `take()`.
     * @param {Uint8Array | number[]} data
     * @param {number} pts
     * @returns {number}
     */
    push(data, pts) {
        const val2 = +pts;
        const ptr0 = passArray8ToWasm0(data, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.pgsdecoder_push(this.__wbg_ptr, ptr0, len0, val2);
        return ret >>> 0;
    }
    /**
     * Forget everything (after a seek).
     */
    reset() {
        wasm.pgsdecoder_reset(this.__wbg_ptr);
    }
    /**
     * The oldest finished display set.
     * @returns {PgsDisplaySet | undefined}
     */
    take() {
        const ret = wasm.pgsdecoder_take(this.__wbg_ptr);
        return ret === 0 ? undefined : PgsDisplaySet.__wrap(ret);
    }
}
if (Symbol.dispose) PgsDecoder.prototype[Symbol.dispose] = PgsDecoder.prototype.free;

/**
 * Everything shown from `pts` until the next display set (no rects = clear the screen).
 */
export class PgsDisplaySet {
    static __wrap(ptr) {
        const obj = Object.create(PgsDisplaySet.prototype);
        obj.__wbg_ptr = ptr;
        PgsDisplaySetFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        PgsDisplaySetFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_pgsdisplayset_free(ptr, 0);
    }
    /**
     * @returns {number}
     */
    get height() {
        const ret = wasm.__wbg_get_pgsdisplayset_height(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {number}
     */
    get pts() {
        const ret = wasm.__wbg_get_pgsdisplayset_pts(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {number}
     */
    get width() {
        const ret = wasm.__wbg_get_pgsdisplayset_width(this.__wbg_ptr);
        return ret;
    }
    /**
     * @param {number} i
     * @returns {PgsRect | undefined}
     */
    rect(i) {
        const ret = wasm.pgsdisplayset_rect(this.__wbg_ptr, i);
        return ret === 0 ? undefined : PgsRect.__wrap(ret);
    }
    /**
     * @returns {number}
     */
    rect_count() {
        const ret = wasm.pgsdisplayset_rect_count(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @param {number} arg0
     */
    set height(arg0) {
        wasm.__wbg_set_pgsdisplayset_height(this.__wbg_ptr, arg0);
    }
    /**
     * @param {number} arg0
     */
    set pts(arg0) {
        wasm.__wbg_set_pgsdisplayset_pts(this.__wbg_ptr, arg0);
    }
    /**
     * @param {number} arg0
     */
    set width(arg0) {
        wasm.__wbg_set_pgsdisplayset_width(this.__wbg_ptr, arg0);
    }
}
if (Symbol.dispose) PgsDisplaySet.prototype[Symbol.dispose] = PgsDisplaySet.prototype.free;

/**
 * One decoded subtitle bitmap, positioned in the composition (video) coordinate space.
 */
export class PgsRect {
    static __wrap(ptr) {
        const obj = Object.create(PgsRect.prototype);
        obj.__wbg_ptr = ptr;
        PgsRectFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        PgsRectFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_pgsrect_free(ptr, 0);
    }
    /**
     * @returns {number}
     */
    get height() {
        const ret = wasm.__wbg_get_pgsrect_height(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {number}
     */
    get width() {
        const ret = wasm.__wbg_get_pgsrect_width(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {number}
     */
    get x() {
        const ret = wasm.__wbg_get_pgsrect_x(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {number}
     */
    get y() {
        const ret = wasm.__wbg_get_pgsrect_y(this.__wbg_ptr);
        return ret;
    }
    /**
     * Straight (not premultiplied) RGBA, width * height * 4 bytes: ready for `new ImageData(...)`.
     * @returns {Uint8Array}
     */
    get rgba() {
        const ret = wasm.pgsrect_rgba(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @param {number} arg0
     */
    set height(arg0) {
        wasm.__wbg_set_pgsrect_height(this.__wbg_ptr, arg0);
    }
    /**
     * @param {number} arg0
     */
    set width(arg0) {
        wasm.__wbg_set_pgsrect_width(this.__wbg_ptr, arg0);
    }
    /**
     * @param {number} arg0
     */
    set x(arg0) {
        wasm.__wbg_set_pgsrect_x(this.__wbg_ptr, arg0);
    }
    /**
     * @param {number} arg0
     */
    set y(arg0) {
        wasm.__wbg_set_pgsrect_y(this.__wbg_ptr, arg0);
    }
}
if (Symbol.dispose) PgsRect.prototype[Symbol.dispose] = PgsRect.prototype.free;

export class Recovery {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        RecoveryFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_recovery_free(ptr, 0);
    }
    /**
     * Classify an error message from the browser or mediabunny.
     * @param {string} message
     * @returns {number}
     */
    static classify(message) {
        const ptr0 = passStringToWasm0(message, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.recovery_classify(ptr0, len0);
        return ret;
    }
    constructor() {
        const ret = wasm.recovery_new();
        this.__wbg_ptr = ret;
        RecoveryFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Decide what to do about a failure of `kind` at `now_ms`.
     * @param {number} kind
     * @param {number} now_ms
     * @returns {Decision}
     */
    on_error(kind, now_ms) {
        const ret = wasm.recovery_on_error(this.__wbg_ptr, kind, now_ms);
        return Decision.__wrap(ret);
    }
    /**
     * Healthy playback for a while clears the history.
     * @param {number} now_ms
     * @param {number} healthy_for_ms
     */
    on_healthy(now_ms, healthy_for_ms) {
        wasm.recovery_on_healthy(this.__wbg_ptr, now_ms, healthy_for_ms);
    }
    /**
     * @returns {number}
     */
    total() {
        const ret = wasm.recovery_total(this.__wbg_ptr);
        return ret >>> 0;
    }
}
if (Symbol.dispose) Recovery.prototype[Symbol.dispose] = Recovery.prototype.free;

/**
 * ITU-T H.273 code points (2 = unspecified). `found` is false when no SPS / VUI colour description was present.
 */
export class VideoColor {
    static __wrap(ptr) {
        const obj = Object.create(VideoColor.prototype);
        obj.__wbg_ptr = ptr;
        VideoColorFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        VideoColorFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_videocolor_free(ptr, 0);
    }
    /**
     * @returns {number}
     */
    get bit_depth() {
        const ret = wasm.__wbg_get_videocolor_bit_depth(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {boolean}
     */
    get found() {
        const ret = wasm.__wbg_get_videocolor_found(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {boolean}
     */
    get full_range() {
        const ret = wasm.__wbg_get_videocolor_full_range(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {number}
     */
    get matrix() {
        const ret = wasm.__wbg_get_videocolor_matrix(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {number}
     */
    get primaries() {
        const ret = wasm.__wbg_get_videocolor_primaries(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {number}
     */
    get transfer() {
        const ret = wasm.__wbg_get_videocolor_transfer(this.__wbg_ptr);
        return ret;
    }
    /**
     * @param {number} arg0
     */
    set bit_depth(arg0) {
        wasm.__wbg_set_videocolor_bit_depth(this.__wbg_ptr, arg0);
    }
    /**
     * @param {boolean} arg0
     */
    set found(arg0) {
        wasm.__wbg_set_videocolor_found(this.__wbg_ptr, arg0);
    }
    /**
     * @param {boolean} arg0
     */
    set full_range(arg0) {
        wasm.__wbg_set_videocolor_full_range(this.__wbg_ptr, arg0);
    }
    /**
     * @param {number} arg0
     */
    set matrix(arg0) {
        wasm.__wbg_set_videocolor_matrix(this.__wbg_ptr, arg0);
    }
    /**
     * @param {number} arg0
     */
    set primaries(arg0) {
        wasm.__wbg_set_videocolor_primaries(this.__wbg_ptr, arg0);
    }
    /**
     * @param {number} arg0
     */
    set transfer(arg0) {
        wasm.__wbg_set_videocolor_transfer(this.__wbg_ptr, arg0);
    }
}
if (Symbol.dispose) VideoColor.prototype[Symbol.dispose] = VideoColor.prototype.free;

/**
 * Seconds buffered ahead of `t` in the range list (0 if `t` isn't inside a range).
 * @param {number} t
 * @param {Float64Array | number[]} starts
 * @param {Float64Array | number[]} ends
 * @returns {number}
 */
export function buffered_ahead(t, starts, ends) {
    const val3 = +t;
    let ptr0, len0, ptr1, len1;
    try {
        ptr0 = passArrayF64ToWasm0(starts, wasm.__wbindgen_malloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayF64ToWasm0(ends, wasm.__wbindgen_malloc);
        len1 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 8, 8); }
        if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 8, 8); }
        throw e;
    }
    const ret = wasm.buffered_ahead(val3, ptr0, len0, ptr1, len1);
    return ret;
}

/**
 * Where to jump to get past a hole near `t`, or NaN when there is nothing to do.
 *
 * A jump happens when `t` is outside every range (or within `edge` seconds of the end of the one it's in) and the
 * next range starts less than `max_gap` seconds later.
 * @param {number} t
 * @param {Float64Array | number[]} starts
 * @param {Float64Array | number[]} ends
 * @param {number} max_gap
 * @returns {number}
 */
export function gap_jump(t, starts, ends, max_gap) {
    const val3 = +t;
    const val4 = +max_gap;
    let ptr0, len0, ptr1, len1;
    try {
        ptr0 = passArrayF64ToWasm0(starts, wasm.__wbindgen_malloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayF64ToWasm0(ends, wasm.__wbindgen_malloc);
        len1 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 8, 8); }
        if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 8, 8); }
        throw e;
    }
    const ret = wasm.gap_jump(val3, ptr0, len0, ptr1, len1, val4);
    return ret;
}

/**
 * Parse a codec string such as `hvc1.2.4.L153.B0`, `avc1.640033`, `av01.0.13M.10`, `vp09.02.51.10`.
 * @param {string} s
 * @returns {CodecInfo}
 */
export function parse_codec(s) {
    const ptr0 = passStringToWasm0(s, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.parse_codec(ptr0, len0);
    return CodecInfo.__wrap(ret);
}

/**
 * @param {string} text
 * @returns {number}
 */
export function subs_cue_count(text) {
    const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.subs_cue_count(ptr0, len0);
    return ret >>> 0;
}

/**
 * Convert any supported subtitle text to WebVTT, shifted by `shift` seconds (positive shows them later).
 * @param {string} text
 * @param {number} shift
 * @returns {string}
 */
export function subs_to_vtt(text, shift) {
    let deferred3_0;
    let deferred3_1;
    try {
        const val2 = +shift;
        const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.subs_to_vtt(ptr0, len0, val2);
        deferred3_0 = ret[0];
        deferred3_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @returns {string}
 */
export function version() {
    let deferred1_0;
    let deferred1_1;
    try {
        const ret = wasm.version();
        deferred1_0 = ret[0];
        deferred1_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
    }
}

/**
 * Find the colour description in `data`: Annex B (00 00 01 start codes) or an avcC / hvcC record.
 * `codec`: "h264" or "hevc" (FFmpeg names).
 * @param {Uint8Array | number[]} data
 * @param {string} codec
 * @returns {VideoColor}
 */
export function video_color(data, codec) {
    let ptr0, len0, ptr1, len1;
    try {
        ptr0 = passArray8ToWasm0(data, wasm.__wbindgen_malloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passStringToWasm0(codec, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        len1 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
        if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
        throw e;
    }
    const ret = wasm.video_color(ptr0, len0, ptr1, len1);
    return VideoColor.__wrap(ret);
}
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg___wbindgen_throw_4c88d8bf264fd984: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            table.set(0, undefined);
            table.set(1024, undefined);
            table.set(1025, null);
            table.set(1026, true);
            table.set(1027, false);
        },
    };
    return {
        __proto__: null,
        "./mme_core_bg.js": import0,
    };
}

const BufferPlannerFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_bufferplanner_free(ptr, 1));
const CodecInfoFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_codecinfo_free(ptr, 1));
const DecisionFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_decision_free(ptr, 1));
const FrameStatsFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_framestats_free(ptr, 1));
const PgsDecoderFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_pgsdecoder_free(ptr, 1));
const PgsDisplaySetFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_pgsdisplayset_free(ptr, 1));
const PgsRectFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_pgsrect_free(ptr, 1));
const RecoveryFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_recovery_free(ptr, 1));
const VideoColorFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_videocolor_free(ptr, 1));

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedFloat64ArrayMemory0 = null;
function getFloat64ArrayMemory0() {
    if (cachedFloat64ArrayMemory0 === null || cachedFloat64ArrayMemory0.byteLength === 0) {
        cachedFloat64ArrayMemory0 = new Float64Array(wasm.memory.buffer);
    }
    return cachedFloat64ArrayMemory0;
}

function getStringFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return decodeText(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayF64ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 8, 8) >>> 0;
    getFloat64ArrayMemory0().set(arg, ptr / 8);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(bytes) {
    numBytesDecoded += bytes.length;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
        cachedTextDecoder.decode();
        numBytesDecoded = bytes.length;
    }
    return cachedTextDecoder.decode(bytes);
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedFloat64ArrayMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (!module.ok) {
            throw new Error(`failed to fetch Wasm: ${module.status} ${module.statusText} fetching '${module.url}'`);
        }

        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

let __wbg_init_promise;
async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;
    if (__wbg_init_promise === undefined) {
        __wbg_init_promise = __wbg_init_once(module_or_path);
        __wbg_init_promise.catch(() => { __wbg_init_promise = undefined; });
    }
    return __wbg_init_promise;
}

async function __wbg_init_once(module_or_path) {

    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('mme_core_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
