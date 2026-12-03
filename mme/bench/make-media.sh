#!/usr/bin/env bash
# Generates synthetic benchmark clips into web/bench-media/ (git-ignored) and an index.json the bench page reads.
# Synthetic patterns only: no real films, no user data. Needs ffmpeg; uses VideoToolbox on macOS when available.
set -euo pipefail
cd "$(dirname "$0")/../../web"
mkdir -p bench-media
out=bench-media
D=${MME_BENCH_SECONDS:-40}
hevc=libx265; h264=libx264
if ffmpeg -hide_banner -encoders 2>/dev/null | grep -q hevc_videotoolbox; then hevc=hevc_videotoolbox; h264=h264_videotoolbox; fi
pattern() { echo "testsrc2=size=$1:rate=$2"; } # has its own frame counter and moving parts
tone() { echo "sine=frequency=$1:sample_rate=48000"; }
enc_hevc() { if [ "$hevc" = hevc_videotoolbox ]; then echo "-c:v hevc_videotoolbox -profile:v main10 -pix_fmt p010le -b:v $1 -tag:v hvc1"; else echo "-c:v libx265 -preset fast -pix_fmt yuv420p10le -b:v $1 -tag:v hvc1 -x265-params log-level=error"; fi; }
enc_h264() { if [ "$h264" = h264_videotoolbox ]; then echo "-c:v h264_videotoolbox -profile:v high -b:v $1"; else echo "-c:v libx264 -preset veryfast -b:v $1"; fi; }
G="-g 48 -keyint_min 48"

mk() { local name=$1; shift; [ -s "$out/$name" ] && { echo "have $name"; return; }; echo "making $name"; ffmpeg -hide_banner -loglevel error -y "$@" "$out/$name"; }

# 1. 1080p30 H.264 + AAC in MP4: the "direct play" baseline
mk h264-1080p30-aac.mp4 -f lavfi -i "$(pattern 1920x1080 30)" -f lavfi -i "$(tone 440)" -t "$D" $(enc_h264 8M) $G -c:a aac -b:a 160k -movflags +faststart
# 2. 4K60 HEVC Main10 + AC-3 5.1 in MKV: needs the remux and on-device audio conversion on Chrome
mk hevc-2160p60-main10-ac3.mkv -f lavfi -i "$(pattern 3840x2160 60)" -f lavfi -i "$(tone 330)" -t "$D" $(enc_hevc 40M) -g 120 -c:a ac3 -ac 6 -b:a 448k
# 3. 1080p24 H.264 in MKV with two audio tracks (E-AC-3 English, AAC Italian): audio switching
mk h264-1080p24-eac3-aac-2audio.mkv -f lavfi -i "$(pattern 1920x1080 24)" -f lavfi -i "$(tone 523)" -f lavfi -i "$(tone 262)" -t "$D" \
  -map 0:v -map 1:a -map 2:a $(enc_h264 6M) $G -c:a:0 eac3 -b:a:0 384k -ac:a:0 6 -c:a:1 aac -b:a:1 128k \
  -metadata:s:a:0 language=eng -metadata:s:a:0 title=English -metadata:s:a:1 language=ita -metadata:s:a:1 title=Italiano
# 4. 4K60 HEVC + AAC in MP4: hardware-decode stress through MSE without audio conversion
mk hevc-2160p60-aac.mp4 -f lavfi -i "$(pattern 3840x2160 60)" -f lavfi -i "$(tone 392)" -t "$D" $(enc_hevc 30M) -g 120 -c:a aac -b:a 160k -movflags +faststart
# 5. 1080p30 AV1 + Opus in WebM (if SVT-AV1 is available)
if ffmpeg -hide_banner -encoders 2>/dev/null | grep -q libsvtav1; then
  mk av1-1080p30-opus.webm -f lavfi -i "$(pattern 1920x1080 30)" -f lavfi -i "$(tone 660)" -t "$D" -c:v libsvtav1 -preset 10 -b:v 4M -g 60 -c:a libopus -b:a 128k 2>/dev/null || true
fi

# --- Formats the browser can't play: MME's FFmpeg backend (demux, decode, re-encode to H.264) ---
# 6. DVD-style MPEG-2 + MP2 in MPEG-PS (.vob)
mk mpeg2-576p25-mp2.vob -f lavfi -i "$(pattern 720x576 25)" -f lavfi -i "$(tone 440)" -t "$D" -c:v mpeg2video -b:v 6M -g 12 -c:a mp2 -b:a 224k -f vob
# 7. DivX/Xvid-style MPEG-4 Part 2 + MP3 in AVI
mk mpeg4asp-720p25-mp3.avi -f lavfi -i "$(pattern 1280x720 25)" -f lavfi -i "$(tone 330)" -t "$D" -c:v mpeg4 -vtag XVID -q:v 4 -g 250 -c:a libmp3lame -b:a 192k
# 8. Windows Media: WMV2 + WMA2 in ASF
mk wmv2-720p25-wma2.wmv -f lavfi -i "$(pattern 1280x720 25)" -f lavfi -i "$(tone 523)" -t "$D" -c:v wmv2 -b:v 4M -g 50 -c:a wmav2 -b:a 192k
# 9. Flash video: FLV1 (Sorenson H.263) + MP3
mk flv1-480p25-mp3.flv -f lavfi -i "$(pattern 854x480 25)" -f lavfi -i "$(tone 262)" -t "$D" -c:v flv1 -b:v 2M -g 50 -c:a libmp3lame -ar 44100 -b:a 128k
# 10. H.264 in AVI (Annex B, no avcC: software H.264 decode, then re-encode) + AC-3
mk h264-1080p25-ac3.avi -f lavfi -i "$(pattern 1920x1080 25)" -f lavfi -i "$(tone 392)" -t "$D" -c:v libx264 -preset veryfast -b:v 6M -g 50 -bsf:v h264_mp4toannexb -c:a ac3 -b:a 384k
# 11. Matroska with styled ASS subtitles and an SRT track (embedded subtitle extraction + libass rendering)
if [ ! -s "$out/h264-720p-ass-srt.mkv" ]; then
  cat > "$out/.subs.ass" <<'ASS'
[Script Info]
ScriptType: v4.00+
PlayResX: 1280
PlayResY: 720

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,3,1,2,20,20,40,1
Style: Sign,Arial,40,&H0000FFFF,&H000000FF,&H00000000,&H64000000,1,0,0,0,100,100,0,0,1,2,0,8,20,20,40,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,MME ASS test: {\i1}italic{\i0} and {\c&H00FF00&}green
Dialogue: 0,0:00:03.00,0:00:09.00,Sign,,0,0,0,,{\pos(640,120)\fad(300,300)}Positioned sign with fade
Dialogue: 0,0:00:10.00,0:00:30.00,Default,,0,0,0,,{\move(200,600,1080,600)}Moving line
ASS
  printf '1\n00:00:02,000 --> 00:00:06,000\nMME SRT test line\n\n2\n00:00:12,000 --> 00:00:20,000\nSecond SRT line\n' > "$out/.subs.srt"
  echo "making h264-720p-ass-srt.mkv"
  ffmpeg -hide_banner -loglevel error -y -f lavfi -i "$(pattern 1280x720 25)" -f lavfi -i "$(tone 600)" -i "$out/.subs.ass" -i "$out/.subs.srt" -t "$D" \
    -map 0:v -map 1:a -map 2 -map 3 -c:v libx264 -preset veryfast -b:v 3M -c:a aac -b:a 128k -c:s:0 ass -c:s:1 srt \
    -metadata:s:s:0 language=eng -metadata:s:s:0 title="English (styled)" -metadata:s:s:1 language=eng -metadata:s:s:1 title="English SRT" -disposition:s:1 forced \
    "$out/h264-720p-ass-srt.mkv"
  rm -f "$out/.subs.ass" "$out/.subs.srt"
fi

# 12. Matroska with a PGS (Blu-ray bitmap) subtitle track, generated by make-pgs.py (FFmpeg can't encode PGS)
if [ ! -s "$out/h264-720p-pgs.mkv" ]; then
  echo "making h264-720p-pgs.mkv"
  python3 "$(dirname "$0")/../mme/bench/make-pgs.py" "$out/.subs.sup" >/dev/null
  ffmpeg -hide_banner -loglevel error -y -f lavfi -i "$(pattern 1280x720 25)" -f lavfi -i "$(tone 700)" -i "$out/.subs.sup" -t "$D" \
    -map 0:v -map 1:a -map 2 -c:v libx264 -preset veryfast -b:v 3M -c:a aac -b:a 128k -c:s copy -metadata:s:s:0 language=eng -metadata:s:s:0 title="PGS test" \
    "$out/h264-720p-pgs.mkv"
  rm -f "$out/.subs.sup"
fi

# 13. HDR10 (HEVC Main10, PQ, BT.2020) in MPEG-TS, flat 100-nit grey + a PQ ramp band: checks tone mapping in the
#     FFmpeg transcode path (100 nits must come out as sRGB ~186, not the ~130 an untone-mapped PQ code would give)
if [ ! -s "$out/hevc-hdr10-1080p-pq.m2ts" ] && ffmpeg -hide_banner -encoders 2>/dev/null | grep -q libx265; then
  echo "making hevc-hdr10-1080p-pq.m2ts"
  ffmpeg -hide_banner -loglevel error -y -f lavfi -i "color=c=gray:s=1920x1080:r=24" -f lavfi -i "$(tone 500)" -t 10 \
    -vf "format=yuv420p10le,lutyuv=y=509:u=512:v=512" -c:v libx265 -preset ultrafast -pix_fmt yuv420p10le \
    -x265-params "log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:range=limited:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400" \
    -color_primaries bt2020 -color_trc smpte2084 -colorspace bt2020nc -c:a aac -b:a 128k -f mpegts "$out/hevc-hdr10-1080p-pq.m2ts"
fi

python3 - "$out" <<'PY'
import json, os, sys
d = sys.argv[1]
files = sorted(f for f in os.listdir(d) if f.split(".")[-1] in ("mp4", "mkv", "webm", "vob", "avi", "wmv", "flv", "ts", "m2ts"))
json.dump([{"name": f, "url": f"/{d}/{f}", "size": os.path.getsize(os.path.join(d, f))} for f in files], open(os.path.join(d, "index.json"), "w"), indent=1)
print("wrote", len(files), "entries")
PY
