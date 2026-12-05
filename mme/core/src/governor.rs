//! Software-decode governor: when on-device decoding (FFmpeg path) can't keep up with the film, step down the
//! work per frame instead of stalling until the player gives up.
//!
//! Inputs are the decode rate the worker measures (frames per second of *busy* time: time spent waiting on the
//! pacing gate is excluded, so a full buffer doesn't look like a slow decoder) and the seconds buffered ahead.
//! Steps, cheapest quality cost first:
//!   1. skip the in-loop deblocking filter on non-reference frames (H.264/HEVC: ~10-20% faster, barely visible)
//!   2. skip it on all frames (~25-35% faster, some blocking in dark gradients)
//!   3. re-encode at a lower resolution (each rung ~0.75× the height: 2160 → 1620 → 1080 → 810 → 720 → 540 …),
//!      which cuts the colour conversion, tone mapping and H.264 encode cost
//! A step is taken only after the rate has stayed under 0.95× the film's frame rate for `SLOW_SECS` while the
//! buffer is low, then nothing changes for `COOLDOWN_SECS` (each change restarts the lanes at the current second).
//! Native HDR / hardware paths never go through this: only the FFmpeg re-encode path does.

use wasm_bindgen::prelude::*;

const SLOW_SECS: f64 = 6.0;
const COOLDOWN_SECS: f64 = 20.0;
const LOW_BUFFER: f64 = 15.0;
const MIN_HEIGHT: u32 = 480;

pub const KEEP: u8 = 0;
pub const STEP_DOWN: u8 = 1;

#[wasm_bindgen]
#[derive(Clone, Debug)]
pub struct DecodeGovernor {
    content_fps: f64,
    source_height: u32,
    level: u32,
    slow_since: f64,
    last_change: f64,
    rate: f64,
}

#[wasm_bindgen]
impl DecodeGovernor {
    #[wasm_bindgen(constructor)]
    pub fn new(content_fps: f64, source_height: u32) -> DecodeGovernor {
        DecodeGovernor {
            content_fps: if content_fps > 1.0 { content_fps } else { 24.0 },
            source_height,
            level: 0,
            slow_since: f64::NAN,
            last_change: f64::NEG_INFINITY,
            rate: 0.0,
        }
    }

    /// Feed a measurement: `fps` decoded per busy second, `ahead` seconds buffered, at `now` (seconds).
    /// Returns STEP_DOWN when the next level should be applied (then read `skip_loop_filter` / `height`).
    pub fn observe(&mut self, now: f64, fps: f64, ahead: f64) -> u8 {
        if !(fps > 0.0) {
            return KEEP;
        }
        self.rate = fps;
        let slow = fps < self.content_fps * 0.95 && ahead < LOW_BUFFER;
        if !slow {
            self.slow_since = f64::NAN;
            return KEEP;
        }
        if self.slow_since.is_nan() {
            self.slow_since = now;
        }
        if now - self.slow_since < SLOW_SECS || now - self.last_change < COOLDOWN_SECS || !self.can_step() {
            return KEEP;
        }
        self.level += 1;
        self.last_change = now;
        self.slow_since = f64::NAN;
        STEP_DOWN
    }

    fn can_step(&self) -> bool {
        self.level < 2 || self.height_at(self.level + 1) < self.height_at(self.level)
    }

    fn height_at(&self, level: u32) -> u32 {
        let mut h = self.source_height;
        for _ in 2..level.max(2) {
            let next = ((h as f64 * 0.75) as u32) & !1;
            if next < MIN_HEIGHT {
                return h;
            }
            h = next;
        }
        h
    }

    pub fn level(&self) -> u32 {
        self.level
    }

    /// FFmpeg `skip_loop_filter` value for this level: "default", "nonref" or "all".
    pub fn skip_loop_filter(&self) -> String {
        match self.level {
            0 => "default",
            1 => "nonref",
            _ => "all",
        }
        .to_string()
    }

    /// Output height to re-encode at (the source height until level 3).
    pub fn height(&self) -> u32 {
        self.height_at(self.level)
    }

    /// Last decode rate fed in.
    pub fn rate(&self) -> f64 {
        self.rate
    }

    /// Decode speed relative to real time (≥ 1 keeps up).
    pub fn speed(&self) -> f64 {
        self.rate / self.content_fps
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_up_no_change() {
        let mut g = DecodeGovernor::new(24.0, 2160);
        for t in 0..100 {
            assert_eq!(g.observe(t as f64, 30.0, 5.0), KEEP);
        }
        assert_eq!(g.level(), 0);
        assert_eq!(g.skip_loop_filter(), "default");
    }

    #[test]
    fn slow_but_well_buffered_no_change() {
        let mut g = DecodeGovernor::new(24.0, 2160);
        for t in 0..100 {
            assert_eq!(g.observe(t as f64, 20.0, 60.0), KEEP);
        }
    }

    #[test]
    fn steps_down_with_cooldown() {
        let mut g = DecodeGovernor::new(24.0, 2160);
        let mut changes = vec![];
        for t in 0..200 {
            if g.observe(t as f64, 12.0, 2.0) == STEP_DOWN {
                changes.push((t, g.level(), g.skip_loop_filter(), g.height()));
            }
        }
        assert_eq!(changes[0].0, 6, "after SLOW_SECS");
        assert_eq!(changes[0].2, "nonref");
        assert_eq!(changes[0].3, 2160);
        assert!(changes[1].0 - changes[0].0 >= 20, "cooldown");
        assert_eq!(changes[1].2, "all");
        assert_eq!(changes[2].3, 1620);
        assert_eq!(changes[3].3, 1214);
        let last = changes.last().unwrap();
        assert!(last.3 >= 480, "never below 480p");
        assert!(g.speed() < 1.0);
    }

    #[test]
    fn recovery_resets_slow_timer() {
        let mut g = DecodeGovernor::new(25.0, 1080);
        for t in 0..5 {
            g.observe(t as f64, 10.0, 1.0);
        }
        g.observe(5.0, 30.0, 1.0); // caught up
        for t in 6..11 {
            assert_eq!(g.observe(t as f64, 10.0, 1.0), KEEP);
        }
    }

    #[test]
    fn ignores_missing_rates() {
        let mut g = DecodeGovernor::new(0.0, 1080);
        assert_eq!(g.observe(100.0, 0.0, 0.0), KEEP);
        assert_eq!(g.observe(100.0, f64::NAN, 0.0), KEEP);
    }
}
