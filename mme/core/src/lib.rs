//! Marquee Media Engine (MME) core, compiled to WebAssembly.
//!
//! Pure, deterministic decision logic that runs on every device: how far ahead to buffer, when each lane may
//! produce more, how to get past holes in the buffered timeline, how to recover from failures, what a codec
//! string means for decode cost, subtitle conversion and frame-pacing statistics. Media I/O (WebCodecs, MSE,
//! workers) lives in TypeScript and calls into this.

use wasm_bindgen::prelude::*;

pub mod bitstream;
pub mod codec;
pub mod downmix;
pub mod gaps;
pub mod governor;
pub mod pgs;
pub mod planner;
pub mod recovery;
pub mod stats;
pub mod subs;

#[wasm_bindgen]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}
