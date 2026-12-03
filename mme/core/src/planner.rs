//! Buffer planning and lane pacing.
//!
//! Browsers cap what a page may hold for MSE playback (~150 MB of video in Chrome, less on phones), so how far
//! ahead to convert is decided in bytes, not seconds: the planner measures each lane's real bitrate (bytes per
//! second of film) and turns a memory budget into a number of seconds. It also keeps the video lane from running
//! far ahead of the audio lane (memory spent on picture that can't play without sound) and shrinks its targets
//! when the browser refuses data (QuotaExceededError), recovering slowly afterwards.

use wasm_bindgen::prelude::*;

pub const VIDEO: usize = 0;
pub const AUDIO: usize = 1;

#[derive(Clone, Copy, Debug)]
struct LaneState {
    rate: f64,    // bytes per second of film (EWMA)
    squeeze: f64, // 0.25..1, shrinks on quota errors
}

impl Default for LaneState {
    fn default() -> Self {
        LaneState { rate: 0.0, squeeze: 1.0 }
    }
}

#[wasm_bindgen]
#[derive(Clone, Debug)]
pub struct BufferPlanner {
    budget: f64,
    min_ahead: f64,
    max_ahead: f64,
    max_skew: f64,
    lanes: [LaneState; 2],
}

#[wasm_bindgen]
impl BufferPlanner {
    /// `budget_bytes`: total bytes the page should hold ahead of the playhead across both lanes.
    #[wasm_bindgen(constructor)]
    pub fn new(budget_bytes: f64, min_ahead: f64, max_ahead: f64) -> BufferPlanner {
        BufferPlanner {
            budget: budget_bytes.max(8.0 * 1024.0 * 1024.0),
            min_ahead: min_ahead.max(5.0),
            max_ahead: max_ahead.max(min_ahead.max(5.0)),
            max_skew: 30.0,
            lanes: [LaneState::default(); 2],
        }
    }

    /// Preset per device class: 0 phone, 1 tablet, 2 desktop, 3 tv.
    pub fn for_device(class: u8) -> BufferPlanner {
        let mb = match class {
            0 => 80.0,
            1 => 100.0,
            3 => 90.0,
            // Chrome's MSE quota is ~150 MB for video: stay clearly under it so 4K never sits at the limit.
            _ => 120.0,
        };
        BufferPlanner::new(mb * 1024.0 * 1024.0, 60.0, 600.0)
    }

    /// Record `bytes` produced for `film_secs` seconds of film on `lane`.
    pub fn observe(&mut self, lane: usize, bytes: f64, film_secs: f64) {
        if lane > 1 || !(film_secs > 0.0) || !(bytes > 0.0) {
            return;
        }
        let r = bytes / film_secs;
        let l = &mut self.lanes[lane];
        l.rate = if l.rate > 0.0 { l.rate * 0.7 + r * 0.3 } else { r };
        l.squeeze = (l.squeeze + 0.02).min(1.0);
    }

    /// The browser refused data on `lane`: aim lower from now on.
    pub fn on_quota(&mut self, lane: usize) {
        if lane > 1 {
            return;
        }
        let l = &mut self.lanes[lane];
        l.squeeze = (l.squeeze * 0.7).max(0.25);
    }

    pub fn rate(&self, lane: usize) -> f64 {
        self.lanes.get(lane).map(|l| l.rate).unwrap_or(0.0)
    }

    pub fn squeeze(&self, lane: usize) -> f64 {
        self.lanes.get(lane).map(|l| l.squeeze).unwrap_or(1.0)
    }

    /// Seconds of film worth holding ahead of the playhead on `lane`.
    pub fn ahead_target(&self, lane: usize) -> f64 {
        let Some(l) = self.lanes.get(lane) else { return self.min_ahead };
        if l.rate <= 0.0 {
            return self.min_ahead;
        }
        // Video takes nearly all of the budget; audio (even FLAC) is light and is capped by max_ahead anyway.
        let share = if lane == VIDEO { 0.9 } else { 0.1 };
        let secs = (self.budget * share / l.rate).clamp(self.min_ahead, self.max_ahead);
        (secs * l.squeeze).max(20.0)
    }

    /// Should `lane` produce more now?
    ///
    /// `ahead`: seconds buffered ahead of the playhead on this lane. `queued`: seconds produced but not yet
    /// appended. `this_end` / `other_end`: film time each lane has produced up to. `other_active`: the other lane
    /// exists and hasn't finished.
    pub fn should_run(&self, lane: usize, ahead: f64, queued: f64, this_end: f64, other_end: f64, other_active: bool) -> bool {
        if ahead + queued > self.ahead_target(lane) {
            return false;
        }
        if lane == VIDEO && other_active && this_end > other_end + self.max_skew {
            return false;
        }
        if lane == AUDIO && other_active && this_end > other_end + self.max_skew * 2.0 {
            return false;
        }
        true
    }

    pub fn set_max_skew(&mut self, secs: f64) {
        self.max_skew = secs.max(5.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_rate_uses_minimum() {
        let p = BufferPlanner::new(140.0 * 1048576.0, 60.0, 600.0);
        assert_eq!(p.ahead_target(VIDEO), 60.0);
    }

    #[test]
    fn heavy_4k_file_gets_short_target() {
        let mut p = BufferPlanner::new(140.0 * 1048576.0, 60.0, 600.0);
        p.observe(VIDEO, 10.0 * 1048576.0, 1.0); // 10 MB per second of film (4K remux)
        let t = p.ahead_target(VIDEO);
        assert!((59.0..=61.0).contains(&t), "{t}"); // 126 MB / 10 MB/s = 12.6 s, clamped to the 60 s floor
        let mut q = BufferPlanner::new(140.0 * 1048576.0, 10.0, 600.0);
        q.observe(VIDEO, 10.0 * 1048576.0, 1.0);
        assert_eq!(q.ahead_target(VIDEO), 20.0); // 12.6 s, but never under 20 s

    }

    #[test]
    fn light_file_capped_at_max() {
        let mut p = BufferPlanner::new(140.0 * 1048576.0, 60.0, 600.0);
        p.observe(VIDEO, 100_000.0, 1.0);
        assert_eq!(p.ahead_target(VIDEO), 600.0);
    }

    #[test]
    fn quota_shrinks_then_recovers() {
        let mut p = BufferPlanner::new(140.0 * 1048576.0, 60.0, 600.0);
        p.observe(VIDEO, 100_000.0, 1.0);
        p.on_quota(VIDEO);
        assert!(p.ahead_target(VIDEO) < 600.0);
        for _ in 0..100 {
            p.observe(VIDEO, 100_000.0, 1.0);
        }
        assert_eq!(p.ahead_target(VIDEO), 600.0);
    }

    #[test]
    fn video_waits_for_audio() {
        let p = BufferPlanner::new(140.0 * 1048576.0, 60.0, 600.0);
        assert!(p.should_run(VIDEO, 5.0, 0.0, 40.0, 20.0, true));
        assert!(!p.should_run(VIDEO, 5.0, 0.0, 51.0, 20.0, true));
        assert!(p.should_run(VIDEO, 5.0, 0.0, 51.0, 20.0, false));
        assert!(!p.should_run(VIDEO, 59.0, 2.0, 0.0, 0.0, false));
    }
}
