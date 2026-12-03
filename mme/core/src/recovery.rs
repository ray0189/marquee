//! Automatic recovery policy: what to do when a lane fails.
//!
//! Each failure kind gets a small retry budget inside a sliding window. Network hiccups are retried with
//! exponential backoff on the failing lane only (the other lane keeps playing); repeated append or stall trouble
//! restarts the whole session at the current second; a decoder that fails again is given up on, so the player
//! steps down its fallback ladder (remux -> TorBox transcode) at the same position.

use wasm_bindgen::prelude::*;

pub const NETWORK: u8 = 0;
pub const DECODE: u8 = 1;
pub const QUOTA: u8 = 2;
pub const APPEND: u8 = 3;
pub const STALL: u8 = 4;
pub const UNKNOWN: u8 = 5;

pub const RETRY_LANE: u8 = 0;
pub const RESTART_SESSION: u8 = 1;
pub const FALLBACK: u8 = 2;

const WINDOW_MS: f64 = 90_000.0;

#[wasm_bindgen]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Decision {
    pub action: u8,
    pub delay_ms: f64,
    pub attempt: u32,
}

#[wasm_bindgen]
#[derive(Clone, Debug, Default)]
pub struct Recovery {
    events: Vec<(u8, f64)>,
    total: u32,
}

fn budget(kind: u8) -> u32 {
    match kind {
        NETWORK => 5,
        QUOTA => 4,
        APPEND => 2,
        STALL => 2,
        DECODE => 1,
        _ => 1,
    }
}

#[wasm_bindgen]
impl Recovery {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Recovery {
        Recovery::default()
    }

    /// Classify an error message from the browser or mediabunny.
    pub fn classify(message: &str) -> u8 {
        let m = message.to_ascii_lowercase();
        if m.contains("quota") {
            QUOTA
        } else if m.contains("fetch") || m.contains("network") || m.contains("http") || m.contains("range") || m.contains("load failed") || m.contains("timed out") || m.contains("aborted") {
            NETWORK
        } else if m.contains("decod") || m.contains("codec") || m.contains("unsupported") {
            DECODE
        } else if m.contains("sourcebuffer") || m.contains("append") || m.contains("invalidstate") {
            APPEND
        } else if m.contains("stall") {
            STALL
        } else {
            UNKNOWN
        }
    }

    /// Decide what to do about a failure of `kind` at `now_ms`.
    pub fn on_error(&mut self, kind: u8, now_ms: f64) -> Decision {
        self.events.retain(|(_, t)| now_ms - t < WINDOW_MS);
        let n = self.events.iter().filter(|(k, _)| *k == kind).count() as u32;
        self.events.push((kind, now_ms));
        self.total += 1;
        let attempt = n + 1;
        if n >= budget(kind) {
            return Decision { action: FALLBACK, delay_ms: 0.0, attempt };
        }
        match kind {
            NETWORK => Decision { action: RETRY_LANE, delay_ms: (400.0 * 2f64.powi(n as i32)).min(8000.0), attempt },
            QUOTA => Decision { action: RETRY_LANE, delay_ms: 1000.0, attempt },
            APPEND | STALL => Decision { action: RESTART_SESSION, delay_ms: 250.0, attempt },
            _ => Decision { action: RESTART_SESSION, delay_ms: 500.0, attempt },
        }
    }

    /// Healthy playback for a while clears the history.
    pub fn on_healthy(&mut self, now_ms: f64, healthy_for_ms: f64) {
        if healthy_for_ms >= 30_000.0 {
            self.events.retain(|(_, t)| now_ms - t < 1.0);
        }
    }

    pub fn total(&self) -> u32 {
        self.total
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_backs_off_then_falls_back() {
        let mut r = Recovery::new();
        let d: Vec<_> = (0..6).map(|i| r.on_error(NETWORK, i as f64 * 1000.0)).collect();
        assert_eq!(d[0], Decision { action: RETRY_LANE, delay_ms: 400.0, attempt: 1 });
        assert_eq!(d[3].delay_ms, 3200.0);
        assert_eq!(d[5].action, FALLBACK);
    }

    #[test]
    fn decode_fails_fast() {
        let mut r = Recovery::new();
        assert_eq!(r.on_error(DECODE, 0.0).action, RESTART_SESSION);
        assert_eq!(r.on_error(DECODE, 10.0).action, FALLBACK);
    }

    #[test]
    fn window_forgets() {
        let mut r = Recovery::new();
        r.on_error(DECODE, 0.0);
        assert_eq!(r.on_error(DECODE, WINDOW_MS + 1.0).action, RESTART_SESSION);
    }

    #[test]
    fn classifies() {
        assert_eq!(Recovery::classify("QuotaExceededError"), QUOTA);
        assert_eq!(Recovery::classify("TypeError: Failed to fetch"), NETWORK);
        assert_eq!(Recovery::classify("SourceBuffer error"), APPEND);
        assert_eq!(Recovery::classify("Decoder failure"), DECODE);
    }
}
