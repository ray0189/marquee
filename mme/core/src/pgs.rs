//! PGS (Blu-ray "HDMV presentation graphics") subtitle decoder.
//!
//! Input is segments, either from a `.sup` file (each segment prefixed by "PG", PTS and DTS) or from a Matroska
//! `S_HDMV/PGS` block (bare segments; the block carries the time). A display set ends with an END segment, at which
//! point the composition (PCS) is rendered: every referenced object (ODS, run-length encoded, possibly split over
//! several segments) is decoded with its palette (PDS, YCbCr + alpha) into an RGBA rectangle. A composition with no
//! objects means "clear the screen" from that time.

use std::collections::HashMap;
use wasm_bindgen::prelude::*;

const PDS: u8 = 0x14;
const ODS: u8 = 0x15;
const PCS: u8 = 0x16;
const WDS: u8 = 0x17;
const END: u8 = 0x80;

#[derive(Clone, Debug, Default)]
struct CompObject {
    id: u16,
    x: u16,
    y: u16,
    crop: Option<(u16, u16, u16, u16)>,
}

#[derive(Clone, Debug, Default)]
struct Composition {
    width: u16,
    height: u16,
    palette_id: u8,
    objects: Vec<CompObject>,
}

#[derive(Clone, Debug, Default)]
struct Object {
    width: u16,
    height: u16,
    rle: Vec<u8>,
}

/// One decoded subtitle bitmap, positioned in the composition (video) coordinate space.
#[wasm_bindgen]
#[derive(Clone, Debug)]
pub struct PgsRect {
    pub x: u16,
    pub y: u16,
    pub width: u16,
    pub height: u16,
    rgba: Vec<u8>,
}

#[wasm_bindgen]
impl PgsRect {
    /// Straight (not premultiplied) RGBA, width * height * 4 bytes: ready for `new ImageData(...)`.
    #[wasm_bindgen(getter)]
    pub fn rgba(&self) -> Vec<u8> {
        self.rgba.clone()
    }
}

/// Everything shown from `pts` until the next display set (no rects = clear the screen).
#[wasm_bindgen]
#[derive(Clone, Debug)]
pub struct PgsDisplaySet {
    pub pts: f64,
    pub width: u16,
    pub height: u16,
    rects: Vec<PgsRect>,
}

#[wasm_bindgen]
impl PgsDisplaySet {
    pub fn rect_count(&self) -> u32 {
        self.rects.len() as u32
    }
    pub fn rect(&self, i: u32) -> Option<PgsRect> {
        self.rects.get(i as usize).cloned()
    }
}

#[wasm_bindgen]
#[derive(Default)]
pub struct PgsDecoder {
    palettes: HashMap<u8, [u32; 256]>,
    objects: HashMap<u16, Object>,
    comp: Option<Composition>,
    pts: f64,
    ready: Vec<PgsDisplaySet>,
}

fn be16(b: &[u8], i: usize) -> u16 {
    ((b[i] as u16) << 8) | b[i + 1] as u16
}

/// YCbCr (limited range) + alpha to straight RGBA packed as 0xAABBGGRR (little-endian RGBA bytes).
fn ycbcr_to_rgba(y: u8, cr: u8, cb: u8, a: u8, bt709: bool) -> u32 {
    let (y, cb, cr) = (y as f32 - 16.0, cb as f32 - 128.0, cr as f32 - 128.0);
    let (r, g, b) = if bt709 {
        (1.164 * y + 1.793 * cr, 1.164 * y - 0.213 * cb - 0.533 * cr, 1.164 * y + 2.112 * cb)
    } else {
        (1.164 * y + 1.596 * cr, 1.164 * y - 0.392 * cb - 0.813 * cr, 1.164 * y + 2.017 * cb)
    };
    let c = |v: f32| v.round().clamp(0.0, 255.0) as u32;
    c(r) | (c(g) << 8) | (c(b) << 16) | ((a as u32) << 24)
}

/// Decode PGS run-length data into palette indices (width * height).
fn decode_rle(rle: &[u8], width: usize, height: usize) -> Vec<u8> {
    let mut out = vec![0u8; width * height];
    let (mut x, mut y, mut i) = (0usize, 0usize, 0usize);
    let mut put = |x: &mut usize, y: usize, len: usize, color: u8| {
        if y >= height {
            return;
        }
        let end = (*x + len).min(width);
        if *x < end {
            out[y * width + *x..y * width + end].fill(color);
        }
        *x += len;
    };
    while i < rle.len() && y < height {
        let b = rle[i];
        i += 1;
        if b != 0 {
            put(&mut x, y, 1, b);
            continue;
        }
        let Some(&f) = rle.get(i) else { break };
        i += 1;
        if f == 0 {
            x = 0;
            y += 1;
            continue;
        }
        let long = f & 0x40 != 0;
        let colored = f & 0x80 != 0;
        let mut len = (f & 0x3f) as usize;
        if long {
            let Some(&n) = rle.get(i) else { break };
            i += 1;
            len = (len << 8) | n as usize;
        }
        let color = if colored {
            let Some(&c) = rle.get(i) else { break };
            i += 1;
            c
        } else {
            0
        };
        put(&mut x, y, len, color);
    }
    out
}

#[wasm_bindgen]
impl PgsDecoder {
    #[wasm_bindgen(constructor)]
    pub fn new() -> PgsDecoder {
        PgsDecoder::default()
    }

    /// Feed bytes: a `.sup` chunk (segments with "PG" headers; `pts` ignored) or a Matroska block (bare segments
    /// shown at `pts` seconds). Returns how many display sets are ready to `take()`.
    pub fn push(&mut self, data: &[u8], pts: f64) -> u32 {
        let mut i = 0;
        while i + 3 <= data.len() {
            let mut seg_pts = pts;
            if data[i] == b'P' && data.get(i + 1) == Some(&b'G') && i + 13 <= data.len() {
                let raw = u32::from_be_bytes([data[i + 2], data[i + 3], data[i + 4], data[i + 5]]);
                seg_pts = raw as f64 / 90_000.0;
                i += 10;
            }
            if i + 3 > data.len() {
                break;
            }
            let kind = data[i];
            let len = be16(data, i + 1) as usize;
            let start = i + 3;
            let end = (start + len).min(data.len());
            self.segment(kind, &data[start..end], seg_pts);
            i = end;
        }
        self.ready.len() as u32
    }

    /// The oldest finished display set.
    pub fn take(&mut self) -> Option<PgsDisplaySet> {
        if self.ready.is_empty() {
            None
        } else {
            Some(self.ready.remove(0))
        }
    }

    /// Forget everything (after a seek).
    pub fn reset(&mut self) {
        *self = PgsDecoder::default();
    }

    fn segment(&mut self, kind: u8, s: &[u8], pts: f64) {
        match kind {
            PCS if s.len() >= 11 => {
                let width = be16(s, 0);
                let height = be16(s, 2);
                let state = s[7];
                let palette_id = s[9];
                let n = s[10] as usize;
                if state & 0x80 != 0 {
                    // epoch start: previous objects and palettes no longer apply
                    self.objects.clear();
                    self.palettes.clear();
                }
                let mut objects = Vec::with_capacity(n);
                let mut j = 11;
                for _ in 0..n {
                    if j + 8 > s.len() {
                        break;
                    }
                    let cropped = s[j + 3] & 0x80 != 0;
                    let mut o = CompObject { id: be16(s, j), x: be16(s, j + 4), y: be16(s, j + 6), crop: None };
                    j += 8;
                    if cropped && j + 8 <= s.len() {
                        o.crop = Some((be16(s, j), be16(s, j + 2), be16(s, j + 4), be16(s, j + 6)));
                        j += 8;
                    }
                    objects.push(o);
                }
                self.comp = Some(Composition { width, height, palette_id, objects });
                self.pts = pts;
            }
            PDS if s.len() >= 2 => {
                let bt709 = self.comp.as_ref().map(|c| c.height > 576).unwrap_or(true);
                let pal = self.palettes.entry(s[0]).or_insert([0u32; 256]);
                for e in s[2..].chunks_exact(5) {
                    pal[e[0] as usize] = ycbcr_to_rgba(e[1], e[2], e[3], e[4], bt709);
                }
            }
            ODS if s.len() >= 4 => {
                let id = be16(s, 0);
                let first = s[3] & 0x80 != 0;
                if first {
                    if s.len() < 11 {
                        return;
                    }
                    let o = Object { width: be16(s, 7), height: be16(s, 9), rle: s[11..].to_vec() };
                    self.objects.insert(id, o);
                } else if let Some(o) = self.objects.get_mut(&id) {
                    o.rle.extend_from_slice(&s[4..]);
                }
            }
            WDS => {}
            END => self.finish(),
            _ => {}
        }
    }

    fn finish(&mut self) {
        let Some(comp) = self.comp.take() else { return };
        let empty = [0u32; 256];
        let pal = self.palettes.get(&comp.palette_id).unwrap_or(&empty);
        let mut rects = Vec::new();
        for co in &comp.objects {
            let Some(obj) = self.objects.get(&co.id) else { continue };
            let (w, h) = (obj.width as usize, obj.height as usize);
            if w == 0 || h == 0 {
                continue;
            }
            let idx = decode_rle(&obj.rle, w, h);
            let (cx, cy, cw, ch) = co.crop.map(|(x, y, cw, ch)| (x as usize, y as usize, cw as usize, ch as usize)).unwrap_or((0, 0, w, h));
            let (cw, ch) = (cw.min(w.saturating_sub(cx)), ch.min(h.saturating_sub(cy)));
            if cw == 0 || ch == 0 {
                continue;
            }
            let mut rgba = Vec::with_capacity(cw * ch * 4);
            for yy in cy..cy + ch {
                for xx in cx..cx + cw {
                    rgba.extend_from_slice(&pal[idx[yy * w + xx] as usize].to_le_bytes());
                }
            }
            rects.push(PgsRect { x: co.x, y: co.y, width: cw as u16, height: ch as u16, rgba });
        }
        self.ready.push(PgsDisplaySet { pts: self.pts, width: comp.width, height: comp.height, rects });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seg(kind: u8, body: &[u8]) -> Vec<u8> {
        let mut v = vec![kind, (body.len() >> 8) as u8, body.len() as u8];
        v.extend_from_slice(body);
        v
    }

    fn display_set(objects: bool) -> Vec<u8> {
        // PCS: 1920x1080, fps 0x10, comp 1, state epoch start, no palette update, palette 0, objects
        let mut pcs = vec![0x07, 0x80, 0x04, 0x38, 0x10, 0x00, 0x01, 0x80, 0x00, 0x00];
        if objects {
            pcs.push(1);
            pcs.extend_from_slice(&[0x00, 0x00, 0x00, 0x00, 0x00, 0x64, 0x03, 0xE8]); // obj 0 at (100, 1000)
        } else {
            pcs.push(0);
        }
        // PDS: palette 0 v0, entry 1 = white opaque, entry 2 = black half transparent
        let pds = [0x00, 0x00, 1, 235, 128, 128, 255, 2, 16, 128, 128, 128];
        // ODS: object 0, v0, first+last, length, 4x2: row0 = 1,1,2,2 ; row1 = run of 4 transparent
        let rle = [1, 1, 2, 2, 0, 0, 0, 0x04, 0, 0];
        let mut ods = vec![0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, (rle.len() + 4) as u8, 0x00, 0x04, 0x00, 0x02];
        ods.extend_from_slice(&rle);
        let mut v = seg(PCS, &pcs);
        if objects {
            v.extend(seg(WDS, &[1, 0, 0, 0x64, 0x03, 0xE8, 0, 4, 0, 2]));
            v.extend(seg(PDS, &pds));
            v.extend(seg(ODS, &ods));
        }
        v.extend(seg(END, &[]));
        v
    }

    #[test]
    fn decodes_mkv_display_set() {
        let mut d = PgsDecoder::new();
        assert_eq!(d.push(&display_set(true), 12.5), 1);
        let ds = d.take().unwrap();
        assert_eq!((ds.pts, ds.width, ds.height, ds.rect_count()), (12.5, 1920, 1080, 1));
        let r = ds.rect(0).unwrap();
        assert_eq!((r.x, r.y, r.width, r.height), (100, 1000, 4, 2));
        let px = r.rgba();
        assert_eq!(&px[0..4], &[255, 255, 255, 255]); // white, opaque
        assert_eq!(&px[8..12], &[0, 0, 0, 128]); // black, half transparent
        assert_eq!(px[16 + 3], 0); // second row transparent
    }

    #[test]
    fn clear_and_sup_headers() {
        let mut d = PgsDecoder::new();
        let mut sup = Vec::new();
        for (k, chunk) in [(true, 90_000u32), (false, 180_000u32)] {
            let body = display_set(k);
            let mut i = 0;
            while i < body.len() {
                let len = ((body[i + 1] as usize) << 8) | body[i + 2] as usize;
                sup.extend_from_slice(b"PG");
                sup.extend_from_slice(&chunk.to_be_bytes());
                sup.extend_from_slice(&0u32.to_be_bytes());
                sup.extend_from_slice(&body[i..i + 3 + len]);
                i += 3 + len;
            }
        }
        assert_eq!(d.push(&sup, 0.0), 2);
        assert_eq!(d.take().unwrap().pts, 1.0);
        let clear = d.take().unwrap();
        assert_eq!((clear.pts, clear.rect_count()), (2.0, 0));
    }

    #[test]
    fn long_runs() {
        // 0x00 0x4N NN: long transparent run; 0x00 0xC0 len color: long coloured run
        let rle = [0x00, 0x40, 0x03, 0x00, 0xC0, 0x02, 0x07, 0x00, 0x00];
        let idx = decode_rle(&rle, 5, 1);
        assert_eq!(idx, vec![0, 0, 0, 7, 7]);
    }
}
