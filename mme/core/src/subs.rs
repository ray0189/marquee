//! Client-side subtitles: SRT, WebVTT and ASS/SSA in, retimed WebVTT out.
//!
//! The legacy player re-fetched a subtitle file from the server for every sync nudge (`&shift=`). With MME the
//! file is fetched once and shifted here, instantly, as often as the viewer likes.

use wasm_bindgen::prelude::*;

#[derive(Clone, Debug, PartialEq)]
pub struct Cue {
    pub start: f64,
    pub end: f64,
    pub settings: String,
    pub text: String,
}

fn parse_ts(s: &str) -> Option<f64> {
    // [h:]mm:ss[.,]fff  or ASS h:mm:ss.cc
    let s = s.trim();
    let (hms, frac) = match s.find(|c| c == '.' || c == ',') {
        Some(i) => (&s[..i], &s[i + 1..]),
        None => (s, ""),
    };
    let nums: Vec<&str> = hms.split(':').collect();
    if nums.len() < 2 || nums.len() > 3 {
        return None;
    }
    let mut secs = 0.0;
    for n in &nums {
        let v: f64 = n.trim().parse().ok()?;
        secs = secs * 60.0 + v;
    }
    if !frac.is_empty() {
        let digits: String = frac.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            secs += digits.parse::<f64>().ok()? / 10f64.powi(digits.len() as i32);
        }
    }
    Some(secs)
}

fn fmt_ts(t: f64) -> String {
    let ms_total = (t.max(0.0) * 1000.0).round() as u64;
    let (h, rem) = (ms_total / 3_600_000, ms_total % 3_600_000);
    let (m, rem) = (rem / 60_000, rem % 60_000);
    let (s, ms) = (rem / 1000, rem % 1000);
    format!("{h:02}:{m:02}:{s:02}.{ms:03}")
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// SRT and WebVTT: blocks separated by blank lines, a `start --> end [settings]` line, then text.
fn parse_blocks(text: &str) -> Vec<Cue> {
    let mut cues = Vec::new();
    let norm = text.replace("\r\n", "\n").replace('\r', "\n");
    for block in norm.split("\n\n") {
        let lines: Vec<&str> = block.lines().collect();
        let Some(ti) = lines.iter().position(|l| l.contains("-->")) else { continue };
        let first = lines[0].trim_start();
        if first.starts_with("NOTE") || first.starts_with("STYLE") || first.starts_with("REGION") {
            continue;
        }
        let tl = lines[ti];
        let mut sides = tl.splitn(2, "-->");
        let (Some(a), Some(b)) = (sides.next(), sides.next()) else { continue };
        let b = b.trim();
        let (end_s, settings) = match b.find(char::is_whitespace) {
            Some(i) => (&b[..i], b[i..].trim()),
            None => (b, ""),
        };
        let (Some(start), Some(end)) = (parse_ts(a), parse_ts(end_s)) else { continue };
        let body = lines[ti + 1..].join("\n");
        let body = body.trim_end();
        if body.is_empty() {
            continue;
        }
        cues.push(Cue { start, end, settings: settings.to_string(), text: body.to_string() });
    }
    cues
}

/// ASS/SSA `[Events]` Dialogue lines, using the section's Format line for field order.
fn parse_ass(text: &str) -> Vec<Cue> {
    let mut cues = Vec::new();
    let mut fields: Vec<String> = vec!["layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text"].into_iter().map(String::from).collect();
    let mut in_events = false;
    for line in text.lines() {
        let l = line.trim();
        if l.starts_with('[') {
            in_events = l.eq_ignore_ascii_case("[events]");
            continue;
        }
        if !in_events {
            continue;
        }
        if let Some(f) = l.strip_prefix("Format:") {
            fields = f.split(',').map(|x| x.trim().to_ascii_lowercase()).collect();
            continue;
        }
        let Some(d) = l.strip_prefix("Dialogue:") else { continue };
        let vals: Vec<&str> = d.splitn(fields.len(), ',').collect();
        let get = |name: &str| fields.iter().position(|f| f == name).and_then(|i| vals.get(i)).copied();
        let (Some(a), Some(b), Some(t)) = (get("start"), get("end"), get("text")) else { continue };
        let (Some(start), Some(end)) = (parse_ts(a), parse_ts(b)) else { continue };
        // Drop override blocks {\...}, turn \N and \n into line breaks, \h into a space.
        let mut out = String::new();
        let mut depth = 0;
        for c in t.chars() {
            match c {
                '{' => depth += 1,
                '}' if depth > 0 => depth -= 1,
                _ if depth == 0 => out.push(c),
                _ => {}
            }
        }
        let out = out.replace("\\N", "\n").replace("\\n", "\n").replace("\\h", " ");
        let out = escape(out.trim());
        if out.is_empty() {
            continue;
        }
        cues.push(Cue { start, end, settings: String::new(), text: out });
    }
    cues.sort_by(|a, b| a.start.partial_cmp(&b.start).unwrap_or(std::cmp::Ordering::Equal));
    cues
}

pub fn parse(text: &str) -> Vec<Cue> {
    let t = text.trim_start_matches('\u{feff}');
    if t.contains("[Script Info]") || t.contains("\nDialogue:") || t.starts_with("Dialogue:") {
        parse_ass(t)
    } else {
        parse_blocks(t)
    }
}

/// Convert any supported subtitle text to WebVTT, shifted by `shift` seconds (positive shows them later).
#[wasm_bindgen]
pub fn subs_to_vtt(text: &str, shift: f64) -> String {
    let mut out = String::from("WEBVTT\n\n");
    for c in parse(text) {
        let (s, e) = (c.start + shift, c.end + shift);
        if e <= 0.0 || e <= s {
            continue;
        }
        out.push_str(&fmt_ts(s.max(0.0)));
        out.push_str(" --> ");
        out.push_str(&fmt_ts(e));
        if !c.settings.is_empty() {
            out.push(' ');
            out.push_str(&c.settings);
        }
        out.push('\n');
        out.push_str(&c.text);
        out.push_str("\n\n");
    }
    out
}

#[wasm_bindgen]
pub fn subs_cue_count(text: &str) -> u32 {
    parse(text).len() as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn srt_to_vtt_with_shift() {
        let srt = "\u{feff}1\r\n00:00:01,500 --> 00:00:03,000\r\nHello\r\nthere\r\n\r\n2\r\n00:01:00,000 --> 00:01:02,250\r\n<i>Bye</i>\r\n";
        let v = subs_to_vtt(srt, 1.0);
        assert_eq!(v, "WEBVTT\n\n00:00:02.500 --> 00:00:04.000\nHello\nthere\n\n00:01:01.000 --> 00:01:03.250\n<i>Bye</i>\n\n");
    }

    #[test]
    fn negative_shift_drops_and_clamps() {
        let srt = "1\n00:00:00,500 --> 00:00:01,000\nGone\n\n2\n00:00:01,000 --> 00:00:04,000\nClamped\n";
        let v = subs_to_vtt(srt, -2.0);
        assert_eq!(v, "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nClamped\n\n");
    }

    #[test]
    fn vtt_keeps_settings_and_skips_notes() {
        let vtt = "WEBVTT\n\nNOTE hi --> there\n\n01:02.000 --> 01:03.000 line:0 align:start\nTop\n";
        assert_eq!(subs_to_vtt(vtt, 0.0), "WEBVTT\n\n00:01:02.000 --> 00:01:03.000 line:0 align:start\nTop\n\n");
    }

    #[test]
    fn ass_dialogue() {
        let ass = "[Script Info]\nTitle: x\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:05.10,0:00:07.00,Default,,0,0,0,,{\\an8}Hi, you\\Nthere <3\n";
        assert_eq!(subs_to_vtt(ass, 0.0), "WEBVTT\n\n00:00:05.100 --> 00:00:07.000\nHi, you\nthere &lt;3\n\n");
        assert_eq!(subs_cue_count(ass), 1);
    }
}
