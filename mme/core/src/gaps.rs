//! Buffered-range helpers: how much is buffered ahead, and gap jumping.
//!
//! Remuxed streams can leave small holes in the buffered timeline (a dropped leading frame of an open GOP, an audio
//! lane that starts a few milliseconds after the video key frame, a fragment boundary rounded differently by the
//! browser). A <video> sitting at the edge of a hole waits forever with plenty buffered just past it. The gap
//! controller finds such holes and returns the time to jump to.

use wasm_bindgen::prelude::*;

/// Seconds buffered ahead of `t` in the range list (0 if `t` isn't inside a range).
#[wasm_bindgen]
pub fn buffered_ahead(t: f64, starts: &[f64], ends: &[f64]) -> f64 {
    let tol = 0.05;
    for (s, e) in starts.iter().zip(ends.iter()) {
        if t >= s - tol && t <= *e {
            return e - t;
        }
    }
    0.0
}

/// Where to jump to get past a hole near `t`, or NaN when there is nothing to do.
///
/// A jump happens when `t` is outside every range (or within `edge` seconds of the end of the one it's in) and the
/// next range starts less than `max_gap` seconds later.
#[wasm_bindgen]
pub fn gap_jump(t: f64, starts: &[f64], ends: &[f64], max_gap: f64) -> f64 {
    let edge = 0.15;
    let n = starts.len().min(ends.len());
    let mut inside_until: Option<f64> = None;
    for i in 0..n {
        if t >= starts[i] - 0.05 && t <= ends[i] {
            inside_until = Some(ends[i]);
            break;
        }
    }
    let from = match inside_until {
        Some(end) if end - t > edge => return f64::NAN, // comfortably inside a range
        Some(end) => end,
        None => t,
    };
    let mut best = f64::NAN;
    for i in 0..n {
        let s = starts[i];
        if s > from && s - from <= max_gap && (best.is_nan() || s < best) {
            best = s;
        }
    }
    if best.is_nan() {
        best
    } else {
        best + 0.02
    }
}

/// Start of a hole in a lane's buffer between the playhead and data already buffered further on (the browser
/// evicted from the middle, or an append was lost), or NaN. Only holes starting within `horizon` seconds of `t`
/// and wider than `min_hole` count: those will stall playback unless the lane re-fetches from there.
#[wasm_bindgen]
pub fn hole_ahead(t: f64, starts: &[f64], ends: &[f64], horizon: f64, min_hole: f64) -> f64 {
    let n = starts.len().min(ends.len());
    let mut idx: Vec<usize> = (0..n).collect();
    idx.sort_by(|a, b| starts[*a].partial_cmp(&starts[*b]).unwrap_or(std::cmp::Ordering::Equal));
    for w in idx.windows(2) {
        let (a, b) = (w[0], w[1]);
        let hole_start = ends[a];
        let hole_end = starts[b];
        if ends[b] <= t || hole_start < t - 0.05 && hole_end <= t {
            continue; // entirely behind the playhead
        }
        if hole_end - hole_start > min_hole && hole_start.max(t) - t <= horizon {
            return hole_start.max(t);
        }
    }
    f64::NAN
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ahead_inside_range() {
        assert_eq!(buffered_ahead(10.0, &[0.0, 20.0], &[15.0, 30.0]), 5.0);
        assert_eq!(buffered_ahead(17.0, &[0.0, 20.0], &[15.0, 30.0]), 0.0);
    }

    #[test]
    fn jumps_small_hole() {
        let j = gap_jump(14.95, &[0.0, 15.3], &[15.0, 40.0], 2.0);
        assert!((j - 15.32).abs() < 1e-9);
        let j = gap_jump(15.1, &[0.0, 15.3], &[15.0, 40.0], 2.0);
        assert!((j - 15.32).abs() < 1e-9);
    }

    #[test]
    fn ignores_large_hole_and_middle_of_range() {
        assert!(gap_jump(14.95, &[0.0, 25.0], &[15.0, 40.0], 2.0).is_nan());
        assert!(gap_jump(10.0, &[0.0, 15.3], &[15.0, 40.0], 2.0).is_nan());
    }

    #[test]
    fn finds_evicted_hole_ahead() {
        // playing at 10 in [0, 20], data again at [35, 90]: a 15 s hole at 20
        assert_eq!(hole_ahead(10.0, &[0.0, 35.0], &[20.0, 90.0], 60.0, 1.0), 20.0);
        // too far away to matter yet
        assert!(hole_ahead(10.0, &[0.0, 95.0], &[80.0, 120.0], 60.0, 1.0).is_nan());
        // small seams are the gap jumper's job
        assert!(hole_ahead(10.0, &[0.0, 20.3], &[20.0, 90.0], 60.0, 1.0).is_nan());
        // holes behind the playhead are irrelevant
        assert!(hole_ahead(50.0, &[0.0, 35.0], &[20.0, 90.0], 60.0, 1.0).is_nan());
        // playhead inside the hole: refill from the playhead
        assert_eq!(hole_ahead(25.0, &[0.0, 35.0], &[20.0, 90.0], 60.0, 1.0), 25.0);
        // unsorted input
        assert_eq!(hole_ahead(10.0, &[35.0, 0.0], &[90.0, 20.0], 60.0, 1.0), 20.0);
        assert!(hole_ahead(10.0, &[0.0], &[20.0], 60.0, 1.0).is_nan());
    }
}
