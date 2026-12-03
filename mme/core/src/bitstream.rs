//! Colour description from H.264 / HEVC sequence parameter sets (VUI): primaries, transfer, matrix, range.
//!
//! Containers like MPEG-TS and AVI carry no colour tags; the only place they live is the SPS inside the bitstream.
//! MME needs them to tone map HDR (PQ / HLG) when re-encoding to SDR, and to pick the right YUV matrix. Accepts Annex B
//! byte streams (start codes) and avcC / hvcC decoder configuration records (MP4 / Matroska codec private data).

use wasm_bindgen::prelude::*;

/// ITU-T H.273 code points (2 = unspecified). `found` is false when no SPS / VUI colour description was present.
#[wasm_bindgen]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct VideoColor {
    pub found: bool,
    pub primaries: u8,
    pub transfer: u8,
    pub matrix: u8,
    pub full_range: bool,
    pub bit_depth: u8,
}

struct Bits<'a> {
    d: &'a [u8],
    pos: usize,
}

impl<'a> Bits<'a> {
    fn new(d: &'a [u8]) -> Self {
        Bits { d, pos: 0 }
    }
    fn u(&mut self, n: usize) -> Option<u32> {
        let mut v = 0u32;
        for _ in 0..n {
            let byte = *self.d.get(self.pos / 8)?;
            v = (v << 1) | ((byte >> (7 - self.pos % 8)) & 1) as u32;
            self.pos += 1;
        }
        Some(v)
    }
    fn flag(&mut self) -> Option<bool> {
        self.u(1).map(|b| b == 1)
    }
    fn skip(&mut self, n: usize) -> Option<()> {
        if (self.pos + n + 7) / 8 > self.d.len() + 1 {
            return None;
        }
        self.pos += n;
        Some(())
    }
    fn ue(&mut self) -> Option<u32> {
        let mut zeros = 0;
        while !self.flag()? {
            zeros += 1;
            if zeros > 31 {
                return None;
            }
        }
        Some(((1u64 << zeros) - 1 + self.u(zeros)? as u64) as u32)
    }
    fn se(&mut self) -> Option<i32> {
        let k = self.ue()? as i64;
        Some(if k % 2 == 1 { ((k + 1) / 2) as i32 } else { -(k / 2) as i32 })
    }
}

/// Remove emulation prevention bytes (00 00 03 -> 00 00).
fn rbsp(nal: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(nal.len());
    let mut zeros = 0;
    for &b in nal {
        if zeros >= 2 && b == 3 {
            zeros = 0;
            continue;
        }
        zeros = if b == 0 { zeros + 1 } else { 0 };
        out.push(b);
    }
    out
}

/// VUI up to the colour description (shared by H.264 and HEVC up to video_signal_type).
fn vui_color(b: &mut Bits, hevc: bool) -> Option<(bool, u8, u8, u8, bool)> {
    if b.flag()? {
        // aspect_ratio_info_present
        if b.u(8)? == 255 {
            b.skip(32)?;
        }
    }
    if b.flag()? {
        b.skip(1)?; // overscan_appropriate
    }
    if !b.flag()? {
        return Some((false, 2, 2, 2, false)); // no video_signal_type
    }
    b.skip(3)?; // video_format
    let full = b.flag()?;
    if !b.flag()? {
        return Some((false, 2, 2, 2, full));
    }
    let p = b.u(8)? as u8;
    let t = b.u(8)? as u8;
    let m = b.u(8)? as u8;
    let _ = hevc;
    Some((true, p, t, m, full))
}

fn h264_sps(nal: &[u8]) -> Option<VideoColor> {
    let r = rbsp(&nal[1..]);
    let mut b = Bits::new(&r);
    let profile = b.u(8)?;
    b.skip(16)?; // constraint flags + level
    b.ue()?; // sps id
    let mut bit_depth = 8u8;
    if matches!(profile, 100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135) {
        let chroma = b.ue()?;
        if chroma == 3 {
            b.skip(1)?;
        }
        bit_depth = 8 + b.ue()? as u8;
        b.ue()?;
        b.skip(1)?; // qpprime_y_zero_transform_bypass
        if b.flag()? {
            for i in 0..if chroma == 3 { 12 } else { 8 } {
                if b.flag()? {
                    let size = if i < 6 { 16 } else { 64 };
                    let (mut last, mut next) = (8i32, 8i32);
                    for _ in 0..size {
                        if next != 0 {
                            next = (last + b.se()? + 256) % 256;
                        }
                        last = if next == 0 { last } else { next };
                    }
                }
            }
        }
    }
    b.ue()?; // log2_max_frame_num
    let poc_type = b.ue()?;
    if poc_type == 0 {
        b.ue()?;
    } else if poc_type == 1 {
        b.skip(1)?;
        b.se()?;
        b.se()?;
        for _ in 0..b.ue()? {
            b.se()?;
        }
    }
    b.ue()?; // max_num_ref_frames
    b.skip(1)?;
    b.ue()?;
    b.ue()?; // width, height in MBs
    if !b.flag()? {
        b.skip(1)?; // mb_adaptive_frame_field
    }
    b.skip(1)?; // direct_8x8_inference
    if b.flag()? {
        for _ in 0..4 {
            b.ue()?;
        }
    }
    if !b.flag()? {
        return Some(VideoColor { found: false, primaries: 2, transfer: 2, matrix: 2, full_range: false, bit_depth });
    }
    let (found, primaries, transfer, matrix, full_range) = vui_color(&mut b, false)?;
    Some(VideoColor { found, primaries, transfer, matrix, full_range, bit_depth })
}

fn hevc_ptl(b: &mut Bits, max_sub: u32) -> Option<()> {
    b.skip(88)?; // general profile space/tier/idc, compat flags, constraint flags
    b.skip(8)?; // general_level_idc
    let mut prof = [false; 8];
    let mut lvl = [false; 8];
    for i in 0..max_sub as usize {
        prof[i] = b.flag()?;
        lvl[i] = b.flag()?;
    }
    if max_sub > 0 {
        for _ in max_sub..8 {
            b.skip(2)?;
        }
    }
    for i in 0..max_sub as usize {
        if prof[i] {
            b.skip(88)?;
        }
        if lvl[i] {
            b.skip(8)?;
        }
    }
    Some(())
}

fn hevc_scaling_list(b: &mut Bits) -> Option<()> {
    for size_id in 0..4 {
        let mut matrix_id = 0;
        while matrix_id < 6 {
            if !b.flag()? {
                b.ue()?; // pred_matrix_id_delta
            } else {
                let coefs = 64.min(1 << (4 + (size_id << 1)));
                if size_id > 1 {
                    b.se()?;
                }
                for _ in 0..coefs {
                    b.se()?;
                }
            }
            matrix_id += if size_id == 3 { 3 } else { 1 };
        }
    }
    Some(())
}

fn hevc_sps(nal: &[u8]) -> Option<VideoColor> {
    let r = rbsp(&nal[2..]);
    let mut b = Bits::new(&r);
    b.skip(4)?; // vps id
    let max_sub = b.u(3)?;
    b.skip(1)?;
    hevc_ptl(&mut b, max_sub)?;
    b.ue()?; // sps id
    let chroma = b.ue()?;
    if chroma == 3 {
        b.skip(1)?;
    }
    b.ue()?;
    b.ue()?; // width, height
    if b.flag()? {
        for _ in 0..4 {
            b.ue()?;
        }
    }
    let bit_depth = 8 + b.ue()? as u8;
    b.ue()?; // chroma bit depth
    let log2_max_poc = b.ue()? + 4;
    let all = b.flag()?;
    for _ in (if all { 0 } else { max_sub })..=max_sub {
        b.ue()?;
        b.ue()?;
        b.ue()?;
    }
    for _ in 0..6 {
        b.ue()?; // block sizes / transform depths
    }
    if b.flag()? && b.flag()? {
        hevc_scaling_list(&mut b)?;
    }
    b.skip(2)?; // amp, sao
    if b.flag()? {
        b.skip(8)?;
        b.ue()?;
        b.ue()?;
        b.skip(1)?; // pcm
    }
    // short-term reference picture sets (with inter-RPS prediction)
    let num_sets = b.ue()?;
    let mut num_delta: Vec<u32> = Vec::with_capacity(num_sets as usize);
    for idx in 0..num_sets {
        let inter = if idx != 0 { b.flag()? } else { false };
        if inter {
            // (delta_idx only signalled in slice headers; within the SPS it is always the previous set)
            b.skip(1)?; // delta_rps_sign
            b.ue()?; // abs_delta_rps_minus1
            let ref_n = *num_delta.get(idx as usize - 1)?;
            let mut n = 0;
            for _ in 0..=ref_n {
                let used = b.flag()?;
                let use_delta = if !used { b.flag()? } else { true };
                if used || use_delta {
                    n += 1;
                }
            }
            num_delta.push(n);
        } else {
            let neg = b.ue()?;
            let pos = b.ue()?;
            for _ in 0..neg + pos {
                b.ue()?;
                b.skip(1)?;
            }
            num_delta.push(neg + pos);
        }
    }
    if b.flag()? {
        // long-term ref pics
        for _ in 0..b.ue()? {
            b.skip(log2_max_poc as usize + 1)?;
        }
    }
    b.skip(2)?; // temporal mvp, strong intra smoothing
    if !b.flag()? {
        return Some(VideoColor { found: false, primaries: 2, transfer: 2, matrix: 2, full_range: false, bit_depth });
    }
    let (found, primaries, transfer, matrix, full_range) = vui_color(&mut b, true)?;
    Some(VideoColor { found, primaries, transfer, matrix, full_range, bit_depth })
}

fn nal_color(nal: &[u8], hevc: bool) -> Option<VideoColor> {
    if hevc {
        if nal.len() > 2 && (nal[0] >> 1) & 0x3f == 33 {
            return hevc_sps(nal);
        }
    } else if nal.len() > 1 && nal[0] & 0x1f == 7 {
        return h264_sps(nal);
    }
    None
}

/// Find the colour description in `data`: Annex B (00 00 01 start codes) or an avcC / hvcC record.
/// `codec`: "h264" or "hevc" (FFmpeg names).
#[wasm_bindgen]
pub fn video_color(data: &[u8], codec: &str) -> VideoColor {
    let hevc = codec == "hevc" || codec == "h265";
    // avcC: version 1, then SPS count at byte 5 with 16-bit lengths
    if !hevc && data.len() > 7 && data[0] == 1 {
        let n = (data[5] & 0x1f) as usize;
        let mut i = 6;
        for _ in 0..n {
            let len = ((data.get(i).copied().unwrap_or(0) as usize) << 8) | data.get(i + 1).copied().unwrap_or(0) as usize;
            if let Some(c) = data.get(i + 2..i + 2 + len).and_then(|nal| nal_color(nal, false)) {
                return c;
            }
            i += 2 + len;
        }
    }
    // hvcC: version 1, 22-byte header, then arrays of NAL units
    if hevc && data.len() > 23 && data[0] == 1 {
        let arrays = data[22] as usize;
        let mut i = 23;
        for _ in 0..arrays {
            if i + 3 > data.len() {
                break;
            }
            let count = ((data[i + 1] as usize) << 8) | data[i + 2] as usize;
            i += 3;
            for _ in 0..count {
                if i + 2 > data.len() {
                    break;
                }
                let len = ((data[i] as usize) << 8) | data[i + 1] as usize;
                if let Some(c) = data.get(i + 2..i + 2 + len).and_then(|nal| nal_color(nal, true)) {
                    return c;
                }
                i += 2 + len;
            }
        }
    }
    // Annex B
    let mut i = 0;
    while i + 3 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            let start = i + 3;
            let mut end = start;
            while end + 2 < data.len() && !(data[end] == 0 && data[end + 1] == 0 && (data[end + 2] == 1 || data[end + 2] == 0)) {
                end += 1;
            }
            if end + 2 >= data.len() {
                end = data.len();
            }
            if let Some(c) = nal_color(&data[start..end], hevc) {
                return c;
            }
            i = end;
        } else {
            i += 1;
        }
    }
    VideoColor { found: false, primaries: 2, transfer: 2, matrix: 2, full_range: false, bit_depth: 0 }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exp_golomb() {
        // 1 -> 0, 010 -> 1, 011 -> 2, 00100 -> 3
        let d = [0b1010_0110, 0b0100_0000];
        let mut b = Bits::new(&d);
        assert_eq!(b.ue(), Some(0));
        assert_eq!(b.ue(), Some(1));
        assert_eq!(b.ue(), Some(2));
        assert_eq!(b.ue(), Some(3));
    }

    #[test]
    fn emulation_prevention() {
        assert_eq!(rbsp(&[0, 0, 3, 1, 0, 0, 3, 0]), vec![0, 0, 1, 0, 0, 0]);
    }
}

#[cfg(test)]
mod fixture_tests {
    use super::*;
    fn fx(name: &str) -> Vec<u8> {
        std::fs::read(format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"))).unwrap()
    }

    #[test]
    fn hevc_pq_annexb() {
        let c = video_color(&fx("hevc-pq.hevc"), "hevc");
        assert_eq!((c.found, c.primaries, c.transfer, c.matrix, c.full_range, c.bit_depth), (true, 9, 16, 9, false, 10));
    }

    #[test]
    fn hevc_hlg_hvcc() {
        let c = video_color(&fx("hevc-hlg.hvcc"), "hevc");
        assert_eq!((c.found, c.primaries, c.transfer, c.matrix, c.bit_depth), (true, 9, 18, 9, 10));
    }

    #[test]
    fn h264_full_range_709() {
        let c = video_color(&fx("h264-709-full.h264"), "h264");
        assert_eq!((c.found, c.primaries, c.transfer, c.matrix, c.full_range, c.bit_depth), (true, 1, 1, 1, true, 8));
    }

    #[test]
    fn h264_high10_hlg() {
        let c = video_color(&fx("h264-hlg-10bit.h264"), "h264");
        assert_eq!((c.found, c.transfer, c.bit_depth), (true, 18, 10));
    }

    #[test]
    fn avcc_709() {
        let c = video_color(&fx("avc-709.avcc"), "h264");
        assert_eq!((c.found, c.primaries, c.transfer, c.matrix), (true, 1, 1, 1));
    }

    #[test]
    fn garbage_is_not_found() {
        assert!(!video_color(&[0, 0, 1, 0x67, 0xff], "h264").found);
        assert!(!video_color(&[], "hevc").found);
    }
}
