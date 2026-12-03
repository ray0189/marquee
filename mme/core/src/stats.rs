//! Frame-pacing statistics for diagnostics and benchmarks.

use wasm_bindgen::prelude::*;

const CAP: usize = 4096;

#[wasm_bindgen]
#[derive(Clone, Debug, Default)]
pub struct FrameStats {
    ring: Vec<f64>,
    head: usize,
    count: u64,
}

#[wasm_bindgen]
impl FrameStats {
    #[wasm_bindgen(constructor)]
    pub fn new() -> FrameStats {
        FrameStats { ring: Vec::with_capacity(CAP), head: 0, count: 0 }
    }

    /// Record the time between two presented frames, in milliseconds.
    pub fn push(&mut self, interval_ms: f64) {
        if !interval_ms.is_finite() || interval_ms < 0.0 {
            return;
        }
        if self.ring.len() < CAP {
            self.ring.push(interval_ms);
        } else {
            self.ring[self.head] = interval_ms;
            self.head = (self.head + 1) % CAP;
        }
        self.count += 1;
    }

    pub fn len(&self) -> u32 {
        self.ring.len() as u32
    }

    pub fn total(&self) -> f64 {
        self.count as f64
    }

    pub fn mean(&self) -> f64 {
        if self.ring.is_empty() {
            return 0.0;
        }
        self.ring.iter().sum::<f64>() / self.ring.len() as f64
    }

    /// Percentile (0..100) of the recorded intervals.
    pub fn percentile(&self, p: f64) -> f64 {
        if self.ring.is_empty() {
            return 0.0;
        }
        let mut v = self.ring.clone();
        v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let rank = (p.clamp(0.0, 100.0) / 100.0) * (v.len() - 1) as f64;
        let (lo, hi) = (rank.floor() as usize, rank.ceil() as usize);
        v[lo] + (v[hi] - v[lo]) * (rank - lo as f64)
    }

    /// Intervals longer than 1.5x the expected frame time (visible judder).
    pub fn jank(&self, expected_ms: f64) -> u32 {
        if expected_ms <= 0.0 {
            return 0;
        }
        self.ring.iter().filter(|&&x| x > expected_ms * 1.5).count() as u32
    }

    /// Frames per second implied by the median interval.
    pub fn fps(&self) -> f64 {
        let m = self.percentile(50.0);
        if m > 0.0 {
            1000.0 / m
        } else {
            0.0
        }
    }

    pub fn reset(&mut self) {
        self.ring.clear();
        self.head = 0;
        self.count = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentiles_and_jank() {
        let mut s = FrameStats::new();
        for _ in 0..98 {
            s.push(16.7);
        }
        s.push(50.0);
        s.push(100.0);
        assert!((s.percentile(50.0) - 16.7).abs() < 1e-9);
        assert!(s.percentile(99.5) > 50.0);
        assert_eq!(s.jank(16.7), 2);
        assert!((s.fps() - 59.88).abs() < 0.01);
    }

    #[test]
    fn ring_wraps() {
        let mut s = FrameStats::new();
        for i in 0..(CAP + 10) {
            s.push(i as f64);
        }
        assert_eq!(s.len() as usize, CAP);
        assert_eq!(s.total() as usize, CAP + 10);
    }
}
