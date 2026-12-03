//! RFC 6381 codec-string parsing (avc1/avc3, hvc1/hev1, av01, vp09, dvh1/dvhe) and level limits.
//!
//! The level in a codec string bounds the luma sample rate a decoder must sustain, which tells us before any
//! byte is decoded whether a stream is 4K60-class, and lets the engine pick buffer sizes and warn early.

use wasm_bindgen::prelude::*;

#[wasm_bindgen]
#[derive(Clone, Debug, PartialEq)]
pub struct CodecInfo {
    family: String,
    pub profile: u32,
    pub level: f64,
    pub bit_depth: u8,
    pub high_tier: bool,
    pub dolby_vision: bool,
    /// Max luma samples per second the level allows (0 when unknown).
    pub max_luma_rate: f64,
    pub valid: bool,
}

#[wasm_bindgen]
impl CodecInfo {
    #[wasm_bindgen(getter)]
    pub fn family(&self) -> String {
        self.family.clone()
    }

    /// Can a stream at this level be `width`x`height` at `fps`? (true when the level is unknown)
    pub fn fits(&self, width: f64, height: f64, fps: f64) -> bool {
        self.max_luma_rate <= 0.0 || width * height * fps <= self.max_luma_rate * 1.001
    }

    /// Is this a 4K60-class stream (level allows 3840x2160 at 60 fps)?
    pub fn uhd60_class(&self) -> bool {
        self.max_luma_rate >= 3840.0 * 2160.0 * 60.0
    }
}

fn hevc_rate(level: f64) -> f64 {
    // H.265 Table A.8 MaxLumaSr
    match (level * 10.0).round() as u32 {
        10 => 552_960.0,
        20 => 3_686_400.0,
        21 => 7_372_800.0,
        30 => 16_588_800.0,
        31 => 33_177_600.0,
        40 => 66_846_720.0,
        41 => 133_693_440.0,
        50 => 267_386_880.0,
        51 => 534_773_760.0,
        52 | 60 => 1_069_547_520.0,
        61 => 2_139_095_040.0,
        62 => 4_278_190_080.0,
        _ => 0.0,
    }
}

fn avc_rate(level: f64) -> f64 {
    // H.264 Table A-1 MaxMBPS * 256 luma samples per macroblock
    let mbps = match (level * 10.0).round() as u32 {
        9 | 10 => 1_485.0,
        11 => 3_000.0,
        12 => 6_000.0,
        13 | 20 => 11_880.0,
        21 => 19_800.0,
        22 | 30 => 20_250.0,
        31 => 108_000.0,
        32 => 216_000.0,
        40 | 41 => 245_760.0,
        42 => 522_240.0,
        50 => 589_824.0,
        51 => 983_040.0,
        52 => 2_073_600.0,
        60 | 61 => 4_177_920.0,
        62 => 8_355_840.0,
        _ => 0.0,
    };
    mbps * 256.0
}

fn av1_rate(seq_level_idx: u32) -> f64 {
    // AV1 Annex A MaxDisplayRate, by seq_level_idx (major = 2 + idx/4, minor = idx%4)
    match seq_level_idx {
        0 => 4_423_680.0,
        1 => 8_363_520.0,
        4 => 19_975_680.0,
        5 => 37_950_720.0,
        8 => 70_778_880.0,
        9 => 141_557_760.0,
        12 => 267_386_880.0,
        13 => 534_773_760.0,
        14 | 15 | 16 => 1_069_547_520.0,
        17 => 2_139_095_040.0,
        18 | 19 => 4_278_190_080.0,
        _ => 0.0,
    }
}

fn invalid(family: &str) -> CodecInfo {
    CodecInfo { family: family.to_string(), profile: 0, level: 0.0, bit_depth: 8, high_tier: false, dolby_vision: false, max_luma_rate: 0.0, valid: false }
}

/// Parse a codec string such as `hvc1.2.4.L153.B0`, `avc1.640033`, `av01.0.13M.10`, `vp09.02.51.10`.
#[wasm_bindgen]
pub fn parse_codec(s: &str) -> CodecInfo {
    let s = s.trim().trim_matches('"');
    let mut parts = s.split('.');
    let fourcc = parts.next().unwrap_or("").to_ascii_lowercase();
    let rest: Vec<&str> = parts.collect();
    match fourcc.as_str() {
        "avc1" | "avc3" => {
            let Some(hex) = rest.first().filter(|h| h.len() == 6) else { return invalid("avc") };
            let Ok(v) = u32::from_str_radix(hex, 16) else { return invalid("avc") };
            let profile = v >> 16;
            let level = (v & 0xff) as f64 / 10.0;
            let bit_depth = if matches!(profile, 110 | 122 | 244) { 10 } else { 8 };
            CodecInfo { family: "avc".into(), profile, level, bit_depth, high_tier: false, dolby_vision: false, max_luma_rate: avc_rate(level), valid: true }
        }
        "hvc1" | "hev1" | "dvh1" | "dvhe" => {
            let dv = fourcc.starts_with("dv");
            if dv {
                // dvh1.PP.LL: Dolby Vision profile and level; the base layer is HEVC.
                let profile = rest.first().and_then(|p| p.parse().ok()).unwrap_or(0);
                let dvl: u32 = rest.get(1).and_then(|p| p.parse().ok()).unwrap_or(0);
                // DV levels: 06 = 3840x2160@24, 07 = @30, 09 = @60 (approximately HEVC 5.1)
                let (level, rate) = match dvl {
                    0..=5 => (4.1, hevc_rate(4.1)),
                    6..=8 => (5.0, hevc_rate(5.0)),
                    9 => (5.1, hevc_rate(5.1)),
                    _ => (5.2, hevc_rate(5.2)),
                };
                return CodecInfo { family: "hevc".into(), profile, level, bit_depth: 10, high_tier: false, dolby_vision: true, max_luma_rate: rate, valid: true };
            }
            let prof_s = rest.first().map(|p| p.trim_start_matches(|c: char| c.is_ascii_alphabetic())).unwrap_or("");
            let profile: u32 = prof_s.parse().unwrap_or(0);
            let tl = rest.get(2).copied().unwrap_or("");
            let high_tier = tl.starts_with('H') || tl.starts_with('h');
            let lnum: f64 = tl.get(1..).and_then(|x| x.parse().ok()).unwrap_or(0.0);
            let level = lnum / 30.0;
            let bit_depth = if profile == 2 || profile == 4 { 10 } else { 8 };
            CodecInfo { family: "hevc".into(), profile, level, bit_depth, high_tier, dolby_vision: false, max_luma_rate: hevc_rate(level), valid: profile > 0 && lnum > 0.0 }
        }
        "av01" => {
            let profile: u32 = rest.first().and_then(|p| p.parse().ok()).unwrap_or(0);
            let lt = rest.get(1).copied().unwrap_or("");
            let idx: u32 = lt.trim_end_matches(|c: char| c.is_ascii_alphabetic()).parse().unwrap_or(99);
            let high_tier = lt.ends_with('H');
            let bit_depth: u8 = rest.get(2).and_then(|p| p.parse().ok()).unwrap_or(8);
            let level = if idx < 32 { 2.0 + (idx / 4) as f64 + (idx % 4) as f64 / 10.0 } else { 0.0 };
            CodecInfo { family: "av1".into(), profile, level, bit_depth, high_tier, dolby_vision: false, max_luma_rate: av1_rate(idx), valid: idx < 32 }
        }
        "vp09" => {
            let profile: u32 = rest.first().and_then(|p| p.parse().ok()).unwrap_or(0);
            let lv: u32 = rest.get(1).and_then(|p| p.parse().ok()).unwrap_or(0);
            let bit_depth: u8 = rest.get(2).and_then(|p| p.parse().ok()).unwrap_or(8);
            let level = lv as f64 / 10.0;
            // VP9 levels mirror HEVC sample rates closely
            CodecInfo { family: "vp9".into(), profile, level, bit_depth, high_tier: false, dolby_vision: false, max_luma_rate: hevc_rate(level), valid: lv > 0 }
        }
        "vp8" => CodecInfo { family: "vp8".into(), profile: 0, level: 0.0, bit_depth: 8, high_tier: false, dolby_vision: false, max_luma_rate: 0.0, valid: true },
        _ => invalid(&fourcc),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hevc_main10_51() {
        let c = parse_codec("hvc1.2.4.L153.B0");
        assert!(c.valid);
        assert_eq!(c.family(), "hevc");
        assert_eq!(c.profile, 2);
        assert_eq!(c.bit_depth, 10);
        assert!((c.level - 5.1).abs() < 1e-9);
        assert!(c.uhd60_class());
        assert!(c.fits(3840.0, 2160.0, 60.0));
    }

    #[test]
    fn hevc_50_is_not_4k60() {
        let c = parse_codec("hev1.1.6.L150.90");
        assert!(!c.uhd60_class());
        assert!(c.fits(3840.0, 2160.0, 30.0));
        assert!(!c.fits(3840.0, 2160.0, 60.0));
    }

    #[test]
    fn avc_high_51() {
        let c = parse_codec("avc1.640033");
        assert_eq!(c.profile, 100);
        assert!((c.level - 5.1).abs() < 1e-9);
        assert!(c.fits(1920.0, 1080.0, 60.0));
        assert!(!c.uhd60_class());
        assert!(parse_codec("avc1.640034").uhd60_class());
    }

    #[test]
    fn av1_and_vp9_and_dv() {
        let a = parse_codec("av01.0.13M.10");
        assert!(a.valid && a.uhd60_class() && a.bit_depth == 10);
        assert!((a.level - 5.1).abs() < 1e-9);
        let v = parse_codec("vp09.02.51.10");
        assert!(v.valid && v.uhd60_class());
        let d = parse_codec("dvh1.08.09");
        assert!(d.dolby_vision && d.profile == 8 && d.uhd60_class());
        assert!(!parse_codec("mp4v.20.9").valid);
        assert!(!parse_codec("avc1").valid);
    }
}
