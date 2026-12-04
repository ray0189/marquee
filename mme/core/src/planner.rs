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
    /// Observations since the last seek: the first ones after a seek replace the estimate instead of blending
    /// into one measured elsewhere in the film (a quiet opening vs a grainy battle scene differ 3-5x).
    samples: u32,
    /// Film seconds produced per wall-clock second (EWMA): network + demux + decode throughput together.
    speed: f64,
    /// Hysteresis: the lane stopped at its target and waits until it has drained to the low-water mark.
    filled: bool,
}

impl Default for LaneState {
    fn default() -> Self {
        LaneState { rate: 0.0, squeeze: 1.0, samples: 0, speed: 0.0, filled: false }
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
    /// Hard byte limits per lane (what the browser will hold: Chrome ~150 MB video / ~12 MB audio per SourceBuffer).
    caps: [f64; 2],
    /// Network throughput measured by the reader, bits per second (0 = unknown).
    net_bps: f64,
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
            caps: [budget_bytes.max(8.0 * 1024.0 * 1024.0) * 0.9, budget_bytes.max(8.0 * 1024.0 * 1024.0) * 0.1],
            net_bps: 0.0,
        }
    }

    /// Planner sized from a [`MemoryBudget`] (device class, device memory, preferences).
    pub fn from_budget(b: &MemoryBudget) -> BufferPlanner {
        let mut p = BufferPlanner::new(b.video_bytes + b.audio_bytes, b.min_ahead, b.max_ahead);
        p.caps = [b.video_bytes, b.audio_bytes];
        p
    }

    /// Hard byte cap of a lane.
    pub fn cap(&self, lane: usize) -> f64 {
        self.caps.get(lane).copied().unwrap_or(0.0)
    }

    /// Bytes `lane` may still produce now, given `bytes_ahead` already held ahead of the playhead (appended +
    /// queued) and the largest fragment seen. Room is left for two fragments (one appending, one in flight), so a
    /// lane never pushes the SourceBuffer into the browser's own eviction. 0 = stop.
    pub fn byte_budget(&self, lane: usize, bytes_ahead: f64, max_chunk: f64) -> f64 {
        let cap = self.cap(lane) * self.squeeze(lane);
        let floor: f64 = if lane == VIDEO { 16.0 } else { 2.0 } * 1024.0 * 1024.0;
        let limit = (cap - 2.0 * max_chunk.max(0.0)).max(floor.min(cap));
        (limit - bytes_ahead).max(0.0)
    }

    /// The film was sought: the next measurements describe a different part of the film.
    pub fn on_seek(&mut self) {
        for l in self.lanes.iter_mut() {
            l.samples = 0;
            l.filled = false;
        }
    }

    /// Network throughput measured by the reader (bits per second).
    pub fn observe_network(&mut self, bps: f64) {
        if bps > 0.0 && bps.is_finite() {
            self.net_bps = if self.net_bps > 0.0 { self.net_bps * 0.7 + bps * 0.3 } else { bps };
        }
    }

    /// `film_secs` of film arrived on `lane` over `wall_secs` of real time while the lane was running.
    pub fn observe_speed(&mut self, lane: usize, film_secs: f64, wall_secs: f64) {
        if lane > 1 || !(film_secs > 0.0) || !(wall_secs > 0.05) {
            return;
        }
        let v = film_secs / wall_secs;
        let l = &mut self.lanes[lane];
        l.speed = if l.speed > 0.0 { l.speed * 0.8 + v * 0.2 } else { v };
    }

    /// Film seconds produced per second of real time (0 = not measured). Below 1 the lane can't keep up with
    /// playback: buffering is then the pipeline (network or decoder), not the buffer size.
    pub fn speed(&self, lane: usize) -> f64 {
        self.lanes.get(lane).map(|l| l.speed).unwrap_or(0.0)
    }

    pub fn network_bps(&self) -> f64 {
        self.net_bps
    }

    /// Network headroom: measured throughput over the stream's bitrate (both lanes). 0 = unknown.
    pub fn headroom(&self) -> f64 {
        let bytes_per_sec = self.lanes[VIDEO].rate + self.lanes[AUDIO].rate;
        if self.net_bps <= 0.0 || bytes_per_sec <= 0.0 {
            return 0.0;
        }
        self.net_bps / 8.0 / bytes_per_sec
    }

    /// Seconds to let a full lane drain before producing again (low-water = target − refill). A fast link
    /// refills in big gulps rarely; a slow one tops up early so the buffer never runs low.
    pub fn refill_window(&self, lane: usize) -> f64 {
        let target = self.ahead_target(lane);
        let h = self.headroom();
        let frac = if h >= 4.0 {
            0.25
        } else if h >= 1.5 {
            0.12
        } else {
            0.0 // unknown or barely faster than real time: keep topping up
        };
        (target * frac).min(60.0)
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
        l.rate = if l.rate <= 0.0 {
            r
        } else if l.samples == 0 {
            // first sample after a seek: lean on it, but don't trust a single 2 s window completely
            l.rate * 0.3 + r * 0.7
        } else {
            // memory safety first: rises are followed quickly, falls slowly
            let a = if r > l.rate { 0.5 } else { 0.2 };
            l.rate * (1.0 - a) + r * a
        };
        l.samples = l.samples.saturating_add(1);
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

    /// [`should_run`] with hysteresis and paused handling, for the pacing tick. Once a lane reaches its target it
    /// stays off until it has drained by [`refill_window`]; `paused_secs` > 600 (ten minutes paused) holds the
    /// buffer at `min_ahead` instead of filling to the full target (no data spent on a film nobody is watching).
    pub fn pace(&mut self, lane: usize, ahead: f64, queued: f64, this_end: f64, other_end: f64, other_active: bool, paused_secs: f64) -> bool {
        if lane > 1 {
            return false;
        }
        let mut target = self.ahead_target(lane);
        if paused_secs > 600.0 {
            target = target.min(self.min_ahead);
        }
        let have = ahead + queued;
        let low = target - self.refill_window(lane);
        let filled = self.lanes[lane].filled;
        if have >= target || (filled && have > low) {
            self.lanes[lane].filled = true;
            return false;
        }
        self.lanes[lane].filled = false;
        self.should_run(lane, ahead, queued, this_end, other_end, other_active)
    }

    pub fn set_max_skew(&mut self, secs: f64) {
        self.max_skew = secs.max(5.0);
    }
}

/// Memory budget per device: bytes each SourceBuffer may hold ahead of the playhead, the reader's cache, and the
/// time window. From the device class and `navigator.deviceMemory` (GB, rounded down by the browser to 0.25 … 8;
/// 0 = unknown), within what browsers accept (Chrome: ~150 MB video and ~12 MB audio per SourceBuffer; low-memory
/// Android: ~30 MB / ~2 MB; Safari's ManagedMediaSource decides itself and evicts under pressure).
#[wasm_bindgen]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MemoryBudget {
    pub video_bytes: f64,
    pub audio_bytes: f64,
    pub cache_bytes: f64,
    pub min_ahead: f64,
    pub max_ahead: f64,
    /// Bytes the worker may have in flight to the main thread.
    pub inflight_bytes: f64,
}

#[wasm_bindgen]
impl MemoryBudget {
    /// `class`: 0 phone, 1 tablet, 2 desktop, 3 tv. `memory_gb`: navigator.deviceMemory (0 = unknown).
    /// `scale`: the viewer's buffering preference (0.5 "data saver" … 1 normal … 2 "long"): scales the time window
    /// and, up to the browser limits, the byte budgets.
    pub fn for_device(class: u8, memory_gb: f64, scale: f64) -> MemoryBudget {
        const MB: f64 = 1024.0 * 1024.0;
        let base_video = match class {
            0 => 70.0,
            1 => 90.0,
            3 => 80.0,
            _ => 110.0,
        };
        let mem = if memory_gb > 0.0 { memory_gb } else if class == 2 { 8.0 } else { 4.0 };
        // ≤1 GB devices get Chromium's low-memory limits; 2 GB about half; 4 GB+ the class default.
        let mem_factor = if mem <= 1.0 {
            0.3
        } else if mem < 4.0 {
            0.55
        } else {
            1.0
        };
        let scale = if scale.is_finite() { scale.clamp(0.5, 2.0) } else { 1.0 };
        // Never past Chrome's video quota (150 MB) minus headroom for its own bookkeeping.
        let video = (base_video * mem_factor * scale.min(1.25)).min(135.0) * MB;
        let audio = (if mem_factor < 0.5 { 2.0 } else { 11.0 }) * MB;
        let cache = (if mem_factor < 0.5 { 16.0 } else if mem_factor < 1.0 { 32.0 } else { 64.0 }) * MB;
        let inflight = (if class == 2 && mem_factor >= 1.0 { 8.0 } else { 4.0 }) * MB;
        // Capable devices may hold more time (low-bitrate files): up to 20 minutes on desktops with 8 GB.
        let max_ahead: f64 = if class == 2 && mem >= 8.0 { 1200.0 } else if mem_factor >= 1.0 { 600.0 } else { 300.0 } * scale;
        let min_ahead: f64 = (if mem_factor < 0.5 { 30.0 } else { 60.0 }) * scale.min(1.0);
        MemoryBudget { video_bytes: video, audio_bytes: audio, cache_bytes: cache, min_ahead, max_ahead: max_ahead.max(min_ahead), inflight_bytes: inflight }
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

    #[test]
    fn budgets_follow_device_memory_and_stay_under_browser_quota() {
        let desk = MemoryBudget::for_device(2, 8.0, 1.0);
        let phone_low = MemoryBudget::for_device(0, 1.0, 1.0);
        let phone = MemoryBudget::for_device(0, 4.0, 1.0);
        assert!(phone_low.video_bytes < phone.video_bytes && phone.video_bytes < desk.video_bytes);
        assert!(phone_low.audio_bytes <= 2.0 * 1048576.0);
        assert!(desk.audio_bytes < 12.0 * 1048576.0, "under Chrome's audio SourceBuffer quota");
        let long = MemoryBudget::for_device(2, 8.0, 2.0);
        assert!(long.video_bytes <= 135.0 * 1048576.0, "never past Chrome's video quota");
        assert!(long.max_ahead > desk.max_ahead, "longer buffering on capable devices");
        assert_eq!(desk.max_ahead, 1200.0);
        let saver = MemoryBudget::for_device(2, 8.0, 0.5);
        assert!(saver.video_bytes < desk.video_bytes && saver.max_ahead < desk.max_ahead);
        assert_eq!(MemoryBudget::for_device(2, 0.0, 1.0), desk, "unknown memory on a desktop = 8 GB");
    }

    #[test]
    fn separate_hard_byte_caps() {
        let b = MemoryBudget::for_device(2, 8.0, 1.0);
        let p = BufferPlanner::from_budget(&b);
        assert_eq!(p.cap(VIDEO), b.video_bytes);
        assert_eq!(p.cap(AUDIO), b.audio_bytes);
        // room for two 10 MB fragments is kept free
        let mb = 1048576.0;
        let room = p.byte_budget(VIDEO, 50.0 * mb, 10.0 * mb);
        assert!((room - (b.video_bytes - 20.0 * mb - 50.0 * mb)).abs() < 1.0);
        assert_eq!(p.byte_budget(VIDEO, 200.0 * mb, 10.0 * mb), 0.0);
        // a huge fragment never closes the lane completely: the floor still lets one through
        assert!(p.byte_budget(VIDEO, 0.0, 100.0 * mb) >= 16.0 * mb);
        assert!(p.byte_budget(AUDIO, 0.0, 0.0) <= b.audio_bytes);
    }

    #[test]
    fn quota_squeezes_byte_cap() {
        let mut p = BufferPlanner::from_budget(&MemoryBudget::for_device(2, 8.0, 1.0));
        let before = p.byte_budget(VIDEO, 0.0, 0.0);
        p.on_quota(VIDEO);
        assert!(p.byte_budget(VIDEO, 0.0, 0.0) < before);
    }

    #[test]
    fn seek_makes_estimate_follow_new_scene() {
        let mut p = BufferPlanner::new(120.0 * 1048576.0, 60.0, 600.0);
        for _ in 0..20 {
            p.observe(VIDEO, 1_000_000.0, 1.0);
        }
        p.on_seek();
        p.observe(VIDEO, 5_000_000.0, 1.0);
        assert!(p.rate(VIDEO) > 3_500_000.0, "{}", p.rate(VIDEO));
        // and rises are followed faster than falls
        let mut q = BufferPlanner::new(120.0 * 1048576.0, 60.0, 600.0);
        q.observe(VIDEO, 1_000_000.0, 1.0);
        q.observe(VIDEO, 1_000_000.0, 1.0);
        q.observe(VIDEO, 3_000_000.0, 1.0);
        let up = q.rate(VIDEO) - 1_000_000.0;
        let mut r = BufferPlanner::new(120.0 * 1048576.0, 60.0, 600.0);
        r.observe(VIDEO, 3_000_000.0, 1.0);
        r.observe(VIDEO, 3_000_000.0, 1.0);
        r.observe(VIDEO, 1_000_000.0, 1.0);
        let down = 3_000_000.0 - r.rate(VIDEO);
        assert!(up > down);
    }

    #[test]
    fn hysteresis_on_fast_links_only() {
        let mut p = BufferPlanner::new(120.0 * 1048576.0, 60.0, 600.0);
        p.observe(VIDEO, 1_000_000.0, 1.0); // 8 Mbit/s film
        p.observe_network(800e6); // gigabit-ish link: 100x headroom
        let t = p.ahead_target(VIDEO);
        assert!(!p.pace(VIDEO, t + 1.0, 0.0, 0.0, 0.0, false, 0.0), "full");
        assert!(!p.pace(VIDEO, t - 5.0, 0.0, 0.0, 0.0, false, 0.0), "waits for the low-water mark");
        assert!(p.pace(VIDEO, t - p.refill_window(VIDEO) - 1.0, 0.0, 0.0, 0.0, false, 0.0), "refills");
        // slow link: tops up immediately
        let mut s = BufferPlanner::new(120.0 * 1048576.0, 60.0, 600.0);
        s.observe(VIDEO, 1_000_000.0, 1.0);
        s.observe_network(9e6);
        assert_eq!(s.refill_window(VIDEO), 0.0);
        let t = s.ahead_target(VIDEO);
        assert!(!s.pace(VIDEO, t + 1.0, 0.0, 0.0, 0.0, false, 0.0));
        assert!(s.pace(VIDEO, t - 1.0, 0.0, 0.0, 0.0, false, 0.0));
        assert!(s.headroom() > 1.0 && s.headroom() < 1.2);
    }

    #[test]
    fn long_pause_holds_buffer_at_minimum() {
        let mut p = BufferPlanner::new(120.0 * 1048576.0, 60.0, 600.0);
        p.observe(VIDEO, 100_000.0, 1.0); // target 600 s
        assert!(p.pace(VIDEO, 100.0, 0.0, 0.0, 0.0, false, 30.0), "short pause keeps preloading");
        assert!(!p.pace(VIDEO, 100.0, 0.0, 0.0, 0.0, false, 900.0), "long pause stops at min_ahead");
        assert!(p.pace(VIDEO, 30.0, 0.0, 0.0, 0.0, false, 900.0));
    }

    #[test]
    fn speed_tracks_pipeline_throughput() {
        let mut p = BufferPlanner::new(120.0 * 1048576.0, 60.0, 600.0);
        assert_eq!(p.speed(AUDIO), 0.0);
        p.observe_speed(AUDIO, 10.0, 20.0); // half real time: the decoder can't keep up
        assert!((p.speed(AUDIO) - 0.5).abs() < 1e-9);
        p.observe_speed(AUDIO, 10.0, 0.01); // too short to measure: ignored
        assert!((p.speed(AUDIO) - 0.5).abs() < 1e-9);
    }
}
