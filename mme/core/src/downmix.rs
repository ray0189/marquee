//! Multichannel → stereo downmix (ITU-R BS.775-3 coefficients) with clipping protection.
//!
//! Why this exists: converted audio is always mixed down to stereo, and the mixer MME relied on (mediabunny's
//! resampler) only knows 1, 2, 4 and 6 channels. Any other count (3.0, 5.0, 6.1 and, most importantly, 7.1 from
//! TrueHD / DTS-HD MA / E-AC-3) fell through to "keep the first two channels": front left and right only, so the
//! centre channel (where films put the dialogue), the surrounds and the LFE vanished. Music and effects still
//! played from L/R, dialogue didn't. This module replaces that with a layout-aware matrix.
//!
//! Layouts are FFmpeg channel masks (`AV_CH_*` bits); channels are in "native order" (ascending bit), which is
//! what FFmpeg's decoders (libav.js, and mediabunny's AC-3/E-AC-3, DTS and TrueHD WASM decoders, which are FFmpeg
//! builds) and WebCodecs' AudioData produce. When a decoder reports only a channel count, `default_layout`
//! picks the layout per codec (see the table in docs/MME.md, "Audio channel layouts").
//!
//! Coefficients (BS.775 / ATSC A/52 Annex "Lo/Ro"):
//!   L = FL + 0.7071·FC + 0.7071·(SL + BL) + 0.5·BC + g·LFE   (R likewise)
//! LFE is omitted by default (g = 0): BS.775 drops it and most stereo speakers can't reproduce it anyway.
//! Height channels of a channel bed (7.1.4 and the like) fold into the same side at −3 dB. Object audio
//! (Atmos / DTS:X) is not rendered: decoders hand over the channel bed, which is what is mixed here.
//!
//! Clipping: the matrix can sum to > 1 (FL + 0.707·FC + 0.707·SL = 2.41 at worst). Default protection is a
//! peak limiter with instant attack and ~150 ms release: output never exceeds the threshold (0.98), and the
//! level of normal dialogue is untouched (a fixed normalisation would cost −7.7 dB on every 5.1 film).
//! `PROTECT_NORMALIZE` scales the matrix so no row sums above 1 instead (FFmpeg's default; quieter, no pumping).

use wasm_bindgen::prelude::*;

pub const FL: u64 = 1 << 0;
pub const FR: u64 = 1 << 1;
pub const FC: u64 = 1 << 2;
pub const LFE: u64 = 1 << 3;
pub const BL: u64 = 1 << 4;
pub const BR: u64 = 1 << 5;
pub const FLC: u64 = 1 << 6;
pub const FRC: u64 = 1 << 7;
pub const BC: u64 = 1 << 8;
pub const SL: u64 = 1 << 9;
pub const SR: u64 = 1 << 10;
pub const TC: u64 = 1 << 11;
pub const TFL: u64 = 1 << 12;
pub const TFC: u64 = 1 << 13;
pub const TFR: u64 = 1 << 14;
pub const TBL: u64 = 1 << 15;
pub const TBC: u64 = 1 << 16;
pub const TBR: u64 = 1 << 17;
pub const WL: u64 = 1 << 31;
pub const WR: u64 = 1 << 32;
pub const SDL: u64 = 1 << 33;
pub const SDR: u64 = 1 << 34;
pub const LFE2: u64 = 1 << 35;
pub const TSL: u64 = 1 << 36;
pub const TSR: u64 = 1 << 37;

pub const MONO: u64 = FC;
pub const STEREO: u64 = FL | FR;
pub const SURROUND_3_0: u64 = FL | FR | FC;
pub const QUAD: u64 = FL | FR | BL | BR;
pub const L4_0: u64 = FL | FR | FC | BC;
pub const L5_0: u64 = FL | FR | FC | BL | BR;
pub const L5_0_SIDE: u64 = FL | FR | FC | SL | SR;
pub const L5_1: u64 = L5_0 | LFE;
pub const L5_1_SIDE: u64 = L5_0_SIDE | LFE;
pub const L6_1: u64 = FL | FR | FC | LFE | BC | SL | SR;
pub const L7_1: u64 = L5_1 | SL | SR;
pub const L7_1_WIDE: u64 = L5_1 | FLC | FRC;

pub const PROTECT_LIMITER: u8 = 0;
pub const PROTECT_NORMALIZE: u8 = 1;
pub const PROTECT_NONE: u8 = 2;

const M3DB: f32 = std::f32::consts::FRAC_1_SQRT_2; // −3 dB
const M6DB: f32 = 0.5; // −6 dB (a single channel split to both sides at −3 dB each, in power terms)

/// The layout a decoder's output has when it reports only a channel count.
///
/// `codec` is the source codec as MME names it (mediabunny / FFmpeg names): ac3, eac3, dts, dtshd, truehd, mlp,
/// aac, flac, opus, vorbis, pcm-*, ... All decoders MME uses deliver channels in FFmpeg/WAVE native order; what
/// differs per codec is which layout a given count means.
pub fn default_layout(codec: &str, channels: u32) -> u64 {
    let c = codec.to_ascii_lowercase();
    let flac_like = c == "flac" || c.starts_with("pcm") || c == "alac" || c == "wavpack";
    let aac_like = c == "aac" || c.starts_with("mp4a");
    match channels {
        0 => 0,
        1 => MONO,
        2 => STEREO,
        // 3: AAC config 3 and FLAC/WAVE both mean L R C. AC-3 3/0, DTS 3/0 too. (FFmpeg's generic default
        // would be 2.1 = L R LFE; reading the third channel as centre is the safe choice for dialogue.)
        3 => SURROUND_3_0,
        // 4: FLAC/WAVE define quad (L R BL BR); AAC config 4 and AC-3 3/1 are L R C BC.
        4 => {
            if flac_like {
                QUAD
            } else {
                L4_0
            }
        }
        5 => {
            if flac_like || aac_like {
                L5_0
            } else {
                // DTS 5.0 and AC-3 3/2 decode to side surrounds; the mix treats side and back alike anyway.
                L5_0_SIDE
            }
        }
        6 => {
            if flac_like || aac_like {
                L5_1
            } else {
                L5_1_SIDE
            }
        }
        7 => L6_1,
        8 => {
            // AAC channel configuration 7 is 7.1 with front wide channels (Lc/Rc); everything else is 7.1 surround.
            if aac_like {
                L7_1_WIDE
            } else {
                L7_1
            }
        }
        // More than 8 (a 7.1.4 channel bed, for instance): best effort, FFmpeg's channel order from the front.
        n => {
            let order = [FL, FR, FC, LFE, BL, BR, SL, SR, TFL, TFR, TBL, TBR, FLC, FRC, BC, TC, TFC, TBC];
            order.iter().take(n as usize).fold(0, |m, b| m | b)
        }
    }
}

/// (left gain, right gain) of one input channel.
fn gains(ch: u64, lfe_gain: f32) -> (f32, f32) {
    match ch {
        FL | WL => (1.0, 0.0),
        FR | WR => (0.0, 1.0),
        FC => (M3DB, M3DB),
        LFE | LFE2 => (lfe_gain, lfe_gain),
        BL | SL | SDL | FLC | TFL | TBL | TSL => (M3DB, 0.0),
        BR | SR | SDR | FRC | TFR | TBR | TSR => (0.0, M3DB),
        BC | TC | TFC | TBC => (M6DB, M6DB),
        _ => (M6DB, M6DB),
    }
}

/// Mixing matrix for `channels` inputs in native order of `mask` (unused bits beyond the count are ignored; a
/// mask that names fewer channels than the data has gets the remaining channels spread to both sides at −6 dB).
/// Returns `[l0, r0, l1, r1, ...]`.
pub fn matrix(mask: u64, channels: u32, lfe_gain: f32, protect: u8) -> Vec<f32> {
    let n = channels as usize;
    let mut out = vec![0.0f32; n * 2];
    if n == 1 {
        // Mono: same signal on both sides at full level (a −3 dB pan would make mono films quieter than stereo ones).
        out[0] = 1.0;
        out[1] = 1.0;
        return out;
    }
    let bits: Vec<u64> = (0..64).map(|b| 1u64 << b).filter(|b| mask & b != 0).collect();
    for i in 0..n {
        let (l, r) = match bits.get(i) {
            Some(&b) => gains(b, lfe_gain),
            None => (M6DB, M6DB),
        };
        out[i * 2] = l;
        out[i * 2 + 1] = r;
    }
    if protect == PROTECT_NORMALIZE {
        let sl: f32 = out.iter().step_by(2).map(|x| x.abs()).sum();
        let sr: f32 = out.iter().skip(1).step_by(2).map(|x| x.abs()).sum();
        let m = sl.max(sr);
        if m > 1.0 {
            for x in out.iter_mut() {
                *x /= m;
            }
        }
    }
    out
}

/// Short human name for a layout (diagnostics).
pub fn layout_name(mask: u64) -> String {
    let named = [
        (MONO, "mono"),
        (STEREO, "stereo"),
        (SURROUND_3_0, "3.0"),
        (QUAD, "quad"),
        (L4_0, "4.0"),
        (L5_0, "5.0"),
        (L5_0_SIDE, "5.0(side)"),
        (L5_1, "5.1"),
        (L5_1_SIDE, "5.1(side)"),
        (L6_1, "6.1"),
        (L7_1, "7.1"),
        (L7_1_WIDE, "7.1(wide)"),
    ];
    for (m, n) in named {
        if m == mask {
            return n.to_string();
        }
    }
    format!("{}ch(0x{:x})", mask.count_ones(), mask)
}

/// Stereo downmixer with optional peak limiting. Input: planar f32 (`channels` planes of `frames` samples, one
/// after the other). Output: planar stereo (`frames` left samples, then `frames` right samples). Sample rate and
/// timing are untouched: one output frame per input frame, so timestamps carry over unchanged.
#[wasm_bindgen]
#[derive(Clone, Debug)]
pub struct Downmixer {
    channels: u32,
    mask: u64,
    m: Vec<f32>,
    protect: u8,
    threshold: f32,
    release: f32,
    gain: f32,
    min_gain: f32,
    limited_frames: u64,
    frames: u64,
}

#[wasm_bindgen]
impl Downmixer {
    /// `mask`: FFmpeg channel mask (0 = unknown: the codec's default for this count). A float because JavaScript
    /// numbers carry the 38 bits FFmpeg uses exactly. `protect`: 0 limiter, 1 normalise, 2 none.
    #[wasm_bindgen(constructor)]
    pub fn new(codec: &str, channels: u32, mask: f64, sample_rate: f64, lfe_gain: f32, protect: u8) -> Downmixer {
        let given = if mask.is_finite() && mask > 0.0 { mask as u64 } else { 0 };
        let mask = if given != 0 && given.count_ones() >= channels { given } else { default_layout(codec, channels) };
        let sr = if sample_rate > 0.0 { sample_rate } else { 48_000.0 };
        Downmixer {
            channels,
            mask,
            m: matrix(mask, channels, lfe_gain.clamp(0.0, 1.0), protect),
            protect,
            threshold: 0.98,
            // ~150 ms back to unity gain after a peak
            release: (1.0 - (-1.0 / (0.15 * sr)).exp()) as f32,
            gain: 1.0,
            min_gain: 1.0,
            limited_frames: 0,
            frames: 0,
        }
    }

    pub fn channels(&self) -> u32 {
        self.channels
    }

    /// The layout used (as a float mask).
    pub fn mask(&self) -> f64 {
        self.mask as f64
    }

    pub fn layout(&self) -> String {
        layout_name(self.mask)
    }

    /// `[l0, r0, l1, r1, ...]` per input channel.
    pub fn coefficients(&self) -> Vec<f32> {
        self.m.clone()
    }

    /// Mix one block. `input.len()` must be `channels * frames`.
    pub fn process(&mut self, input: &[f32], frames: usize) -> Vec<f32> {
        let n = self.channels as usize;
        let mut out = vec![0.0f32; frames * 2];
        if n == 0 || input.len() < n * frames {
            return out;
        }
        let (lo, ro) = out.split_at_mut(frames);
        for c in 0..n {
            let (gl, gr) = (self.m[c * 2], self.m[c * 2 + 1]);
            if gl == 0.0 && gr == 0.0 {
                continue;
            }
            let plane = &input[c * frames..(c + 1) * frames];
            for i in 0..frames {
                let s = plane[i];
                lo[i] += gl * s;
                ro[i] += gr * s;
            }
        }
        if self.protect == PROTECT_LIMITER {
            for i in 0..frames {
                let peak = lo[i].abs().max(ro[i].abs());
                if peak * self.gain > self.threshold {
                    self.gain = self.threshold / peak; // instant attack: never above the threshold
                    self.limited_frames += 1;
                } else {
                    self.gain += (1.0 - self.gain) * self.release;
                }
                self.min_gain = self.min_gain.min(self.gain);
                lo[i] *= self.gain;
                ro[i] *= self.gain;
            }
        }
        self.frames += frames as u64;
        out
    }

    /// Forget the limiter state (after a seek).
    pub fn reset(&mut self) {
        self.gain = 1.0;
    }

    /// Deepest gain reduction so far, in dB (0 = the limiter never acted).
    pub fn max_reduction_db(&self) -> f32 {
        -20.0 * self.min_gain.log10()
    }

    /// Share of frames where the limiter had to pull the level down.
    pub fn limited_ratio(&self) -> f64 {
        if self.frames == 0 {
            0.0
        } else {
            self.limited_frames as f64 / self.frames as f64
        }
    }
}

/// The layout (FFmpeg mask, as a float) a decoder's output has when it only reports `channels`.
#[wasm_bindgen]
pub fn default_channel_layout(codec: &str, channels: u32) -> f64 {
    default_layout(codec, channels) as f64
}

#[wasm_bindgen]
pub fn channel_layout_name(mask: f64) -> String {
    layout_name(if mask > 0.0 { mask as u64 } else { 0 })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SR: f64 = 48_000.0;
    const N: usize = 4800; // 100 ms

    /// Energy of `freq` in `x` (Goertzel), normalised to the amplitude of a pure sine at that frequency.
    fn goertzel(x: &[f32], freq: f64) -> f64 {
        let w = 2.0 * std::f64::consts::PI * freq / SR;
        let coeff = 2.0 * w.cos();
        let (mut s1, mut s2) = (0.0f64, 0.0f64);
        for &v in x {
            let s = v as f64 + coeff * s1 - s2;
            s2 = s1;
            s1 = s;
        }
        let power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
        2.0 * power.sqrt() / x.len() as f64
    }

    /// Planar block: channel `c` carries a sine at `freqs[c]` with amplitude `amp`.
    fn tones(freqs: &[f64], amp: f32) -> Vec<f32> {
        let mut v = Vec::with_capacity(freqs.len() * N);
        for &f in freqs {
            for i in 0..N {
                v.push(amp * (2.0 * std::f64::consts::PI * f * i as f64 / SR).sin() as f32);
            }
        }
        v
    }

    // Frequencies chosen as whole cycles per 100 ms block, so Goertzel bins are exact.
    const F: [f64; 8] = [500.0, 700.0, 1000.0, 60.0, 1300.0, 1700.0, 2100.0, 2500.0];

    fn mix(codec: &str, mask: u64, freqs: &[f64], amp: f32, protect: u8) -> (Vec<f32>, Vec<f32>, Downmixer) {
        let mut d = Downmixer::new(codec, freqs.len() as u32, mask as f64, SR, 0.0, protect);
        let out = d.process(&tones(freqs, amp), N);
        (out[..N].to_vec(), out[N..].to_vec(), d)
    }

    fn near(a: f64, b: f64, tol: f64) -> bool {
        (a - b).abs() <= tol
    }

    #[test]
    fn centre_reaches_both_sides_at_minus_3db_in_5_1() {
        let (l, r, _) = mix("ac3", L5_1_SIDE, &F[..6], 0.2, PROTECT_NONE);
        // FL 500 → L only; FR 700 → R only; FC 1000 → both at 0.707; LFE omitted; SL 1300 → L; SR 1700 → R
        assert!(near(goertzel(&l, 500.0), 0.2, 0.005));
        assert!(goertzel(&r, 500.0) < 0.002);
        assert!(near(goertzel(&r, 700.0), 0.2, 0.005));
        assert!(near(goertzel(&l, 1000.0), 0.2 * 0.7071, 0.005), "{}", goertzel(&l, 1000.0));
        assert!(near(goertzel(&r, 1000.0), 0.2 * 0.7071, 0.005));
        assert!(goertzel(&l, 60.0) < 0.002 && goertzel(&r, 60.0) < 0.002, "LFE must be omitted by default");
        assert!(near(goertzel(&l, 1300.0), 0.2 * 0.7071, 0.005));
        assert!(goertzel(&r, 1300.0) < 0.002);
        assert!(near(goertzel(&r, 1700.0), 0.2 * 0.7071, 0.005));
    }

    #[test]
    fn back_surround_5_1_same_as_side() {
        let (l, r, _) = mix("aac", L5_1, &F[..6], 0.2, PROTECT_NONE);
        assert!(near(goertzel(&l, 1000.0), 0.1414, 0.005) && near(goertzel(&r, 1000.0), 0.1414, 0.005));
        assert!(near(goertzel(&l, 1300.0), 0.1414, 0.005) && near(goertzel(&r, 1700.0), 0.1414, 0.005));
    }

    /// The user-visible bug: 8 channels used to keep only channels 0 and 1, losing dialogue.
    #[test]
    fn dialogue_survives_7_1() {
        let (l, r, d) = mix("truehd", 0, &F, 0.15, PROTECT_NONE);
        assert_eq!(d.layout(), "7.1");
        for out in [&l, &r] {
            assert!(near(goertzel(out, 1000.0), 0.15 * 0.7071, 0.004), "centre {}", goertzel(out, 1000.0));
        }
        // BL/BR (1300/1700) and SL/SR (2100/2500) each go to their own side
        assert!(near(goertzel(&l, 1300.0), 0.106, 0.004) && goertzel(&r, 1300.0) < 0.002);
        assert!(near(goertzel(&l, 2100.0), 0.106, 0.004) && goertzel(&r, 2100.0) < 0.002);
        assert!(near(goertzel(&r, 2500.0), 0.106, 0.004) && goertzel(&l, 2500.0) < 0.002);
        assert!(goertzel(&l, 60.0) < 0.002);
    }

    #[test]
    fn dialogue_survives_counts_the_old_mixer_dropped() {
        // 3.0, 5.0 and 6.1 (DTS-ES) all used to lose the centre channel.
        for (codec, n, centre_index) in [("dts", 3usize, 2usize), ("dts", 5, 2), ("dts", 7, 2), ("eac3", 8, 2)] {
            let mut freqs = F[..n].to_vec();
            freqs[centre_index] = 1000.0;
            let (l, r, d) = mix(codec, 0, &freqs, 0.2, PROTECT_NONE);
            for out in [&l, &r] {
                assert!(near(goertzel(out, 1000.0), 0.1414, 0.005), "{codec} {n}ch ({}): {}", d.layout(), goertzel(out, 1000.0));
            }
        }
    }

    #[test]
    fn six_one_back_centre_split() {
        let (l, r, _) = mix("dts", L6_1, &F[..7], 0.2, PROTECT_NONE);
        // BC (index 4 → 1300 Hz) to both at −6 dB
        assert!(near(goertzel(&l, 1300.0), 0.1, 0.004) && near(goertzel(&r, 1300.0), 0.1, 0.004));
    }

    #[test]
    fn flac_quad_is_quad_not_4_0() {
        assert_eq!(default_layout("flac", 4), QUAD);
        assert_eq!(default_layout("ac3", 4), L4_0);
        assert_eq!(default_layout("aac", 8), L7_1_WIDE);
        assert_eq!(default_layout("truehd", 8), L7_1);
        assert_eq!(default_layout("dts", 6), L5_1_SIDE);
        assert_eq!(default_layout("flac", 6), L5_1);
        // FLAC quad: channel 2 is a back-left surround, so it goes left only
        let (l, r, _) = mix("flac", 0, &F[..4], 0.2, PROTECT_NONE);
        assert!(near(goertzel(&l, 1000.0), 0.1414, 0.005) && goertzel(&r, 1000.0) < 0.002);
    }

    #[test]
    fn stereo_and_mono_pass_through() {
        let (l, r, _) = mix("aac", 0, &F[..2], 0.5, PROTECT_LIMITER);
        assert!(near(goertzel(&l, 500.0), 0.5, 0.005) && goertzel(&l, 700.0) < 0.002);
        assert!(near(goertzel(&r, 700.0), 0.5, 0.005));
        let (l, r, _) = mix("aac", 0, &F[..1], 0.5, PROTECT_LIMITER);
        assert!(near(goertzel(&l, 500.0), 0.5, 0.005) && near(goertzel(&r, 500.0), 0.5, 0.005));
    }

    #[test]
    fn explicit_mask_beats_count_default() {
        // A 6-channel stream that is really 5.1 with back surrounds, reported with its mask.
        let d = Downmixer::new("dts", 6, L5_1 as f64, SR, 0.0, PROTECT_NONE);
        assert_eq!(d.layout(), "5.1");
        // A mask with fewer channels than the data is ignored in favour of the default.
        let d = Downmixer::new("dts", 6, STEREO as f64, SR, 0.0, PROTECT_NONE);
        assert_eq!(d.layout(), "5.1(side)");
    }

    #[test]
    fn optional_lfe() {
        let mut d = Downmixer::new("ac3", 6, 0.0, SR, M3DB, PROTECT_NONE);
        let out = d.process(&tones(&F[..6], 0.2), N);
        assert!(near(goertzel(&out[..N], 60.0), 0.1414, 0.005));
    }

    #[test]
    fn limiter_prevents_clipping_and_keeps_quiet_levels() {
        // Every channel at 0.9 in phase: the raw mix peaks at 0.9 × 2.41 = 2.2
        let mut v = vec![0.0f32; 6 * N];
        for c in 0..6 {
            for i in 0..N {
                v[c * N + i] = 0.9 * (2.0 * std::f64::consts::PI * 1000.0 * i as f64 / SR).sin() as f32;
            }
        }
        let mut d = Downmixer::new("ac3", 6, 0.0, SR, 0.0, PROTECT_LIMITER);
        let out = d.process(&v, N);
        let peak = out.iter().fold(0.0f32, |m, x| m.max(x.abs()));
        assert!(peak <= 0.98 + 1e-6, "{peak}");
        assert!(d.max_reduction_db() > 6.0);
        // A quiet dialogue-only passage afterwards comes back to full level once the release has passed.
        let mut quiet = vec![0.0f32; 6 * N];
        for i in 0..N {
            quiet[2 * N + i] = 0.1 * (2.0 * std::f64::consts::PI * 1000.0 * i as f64 / SR).sin() as f32;
        }
        for _ in 0..10 {
            d.process(&quiet, N); // 1 s
        }
        let out = d.process(&quiet, N);
        assert!(near(goertzel(&out[..N], 1000.0), 0.0707, 0.002), "{}", goertzel(&out[..N], 1000.0));
    }

    #[test]
    fn normalize_keeps_rows_under_unity() {
        let m = matrix(L7_1, 8, 0.0, PROTECT_NORMALIZE);
        let sl: f32 = m.iter().step_by(2).sum();
        assert!(sl <= 1.0 + 1e-6, "{sl}");
        // centre still reaches both sides equally
        assert!(m[4] > 0.1 && (m[4] - m[5]).abs() < 1e-6);
    }

    #[test]
    fn frame_count_preserved() {
        let mut d = Downmixer::new("dts", 6, 0.0, SR, 0.0, PROTECT_LIMITER);
        let out = d.process(&vec![0.0; 6 * 1536], 1536);
        assert_eq!(out.len(), 2 * 1536);
        assert_eq!(d.channels(), 6);
    }

    #[test]
    fn short_input_is_silence_not_panic() {
        let mut d = Downmixer::new("dts", 6, 0.0, SR, 0.0, PROTECT_LIMITER);
        let out = d.process(&[0.5; 10], 1536);
        assert_eq!(out.len(), 3072);
        assert!(out.iter().all(|x| *x == 0.0));
    }

    #[test]
    fn names() {
        assert_eq!(layout_name(L5_1_SIDE), "5.1(side)");
        assert_eq!(layout_name(L7_1), "7.1");
        assert_eq!(channel_layout_name(default_channel_layout("eac3", 8)), "7.1");
    }
}
