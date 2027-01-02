package ytdlp

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestSyntheticFormatSelection exercises the actual yt-dlp program, but uses
// only synthetic --load-info-json metadata and --simulate. No media or external
// website is fetched. Run with YTG_TEST_YTDLP=/path/to/yt-dlp; ordinary Go unit
// tests do not require that external tool.
func TestSyntheticFormatSelection(t *testing.T) {
	binary := os.Getenv("YTG_TEST_YTDLP")
	if binary == "" {
		t.Skip("set YTG_TEST_YTDLP to test with a real yt-dlp binary")
	}

	type format = map[string]any
	video := func(id, ext, codec, audio string, height, bitrate int) format {
		return format{
			"format_id": id, "url": "https://example.invalid/" + id,
			"ext": ext, "vcodec": codec, "acodec": audio,
			"width": height * 16 / 9, "height": height,
			"fps": 30, "tbr": bitrate,
		}
	}
	audio := func(id, ext, codec string, bitrate int) format {
		return format{
			"format_id": id, "url": "https://example.invalid/" + id,
			"ext": ext, "vcodec": "none", "acodec": codec, "abr": bitrate,
		}
	}
	avc1080 := video("avc1080", "mp4", "avc1.640028", "none", 1080, 2000)
	vp1080 := video("vp1080", "webm", "vp9", "none", 1080, 5000)
	av1080 := video("av1080", "mp4", "av01.0.08M.08", "none", 1080, 4000)
	av2160 := video("av2160", "mp4", "av01.0.13M.08", "none", 2160, 8000)
	avc720 := video("avc720", "mp4", "avc1.4d401f", "none", 720, 1800)
	vp720 := video("vp720", "webm", "vp9", "none", 720, 3000)
	h264480 := video("h264480", "mp4", "h264", "none", 480, 1000)
	vp480 := video("vp480", "webm", "vp9", "none", 480, 1600)
	muxAAC := video("mux-aac", "mp4", "avc1.640028", "mp4a.40.2", 1080, 1500)
	muxOpus := video("mux-opus", "mp4", "avc1.640028", "opus", 1080, 6000)
	mp4a := audio("mp4a", "m4a", "mp4a.40.2", 128)
	aac := audio("aac", "aac", "aac", 96)
	opus := audio("audio-opus", "webm", "opus", 192)
	original := audio("original", "webm", "opus", 192)
	original["language_preference"] = 10
	dubbed := audio("dubbed", "m4a", "mp4a.40.2", 128)
	dubbed["language_preference"] = -10
	damaged := video("damaged-avc", "mp4", "avc1.640028", "none", 1080, 2000)
	damaged["preference"] = -10 // same priority mechanism as incomplete/damaged YouTube formats

	for _, tt := range []struct {
		name, quality, want string
		formats             []format
	}{
		{"prefer AVC AAC, cap 1080", "1080p", "avc1080+mp4a", []format{avc1080, vp1080, av1080, av2160, mp4a, opus}},
		{"prefer AVC AAC, cap 720", "720p", "avc720+mp4a", []format{avc1080, avc720, vp720, mp4a, opus}},
		{"no silent 1080 downgrade", "1080p", "vp1080+mp4a", []format{vp1080, avc720, mp4a, opus}},
		{"use actual available 480p", "720p", "h264480+aac", []format{h264480, vp480, aac, opus}},
		{"best keeps 4K", "best", "av2160+mp4a", []format{av2160, avc1080, mp4a, opus}},
		{"pre-muxed only", "1080p", "mux-aac", []format{muxAAC}},
		{"compatible separate pair over muxed Opus", "1080p", "avc1080+mp4a", []format{avc1080, muxOpus, mp4a, opus}},
		{"compatible muxed pair over separate Opus", "1080p", "mux-aac", []format{avc1080, muxAAC, opus}},
		{"fallback without AVC or AAC", "720p", "vp720+audio-opus", []format{vp720, opus}},
		{"keep preferred original audio language", "1080p", "avc1080+original", []format{avc1080, original, dubbed}},
		{"retain extractor damage priority", "1080p", "vp1080+mp4a", []format{damaged, vp1080, mp4a}},
		{"strict height cap, no download", "720p", "", []format{avc1080, mp4a}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			dir := t.TempDir()
			infoPath := filepath.Join(dir, "info.json")
			info, err := json.Marshal(map[string]any{
				"id": "fixture", "title": "Synthetic fixture",
				"webpage_url": "https://example.invalid/", "extractor": "generic",
				"formats": tt.formats,
			})
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(infoPath, info, 0o600); err != nil {
				t.Fatal(err)
			}

			args := BuildArgs("https://example.invalid/v", tt.quality, dir, "", "", "")
			// Remove URL and option terminator. All production selection flags
			// remain, while the final flags make the invocation metadata-only.
			args = append(args[:len(args)-2], "--simulate", "--skip-download",
				"--no-write-thumbnail", "--print", "YTG_TEST_FORMAT %(format_id)s",
				"--load-info-json", infoPath)
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			out, err := exec.CommandContext(ctx, binary, args...).CombinedOutput()
			if tt.want == "" {
				if err == nil || !strings.Contains(string(out), "Requested format is not available") {
					t.Fatalf("strict cap must reject the only too-tall format; err=%v, output=%s", err, out)
				}
				return
			}
			if err != nil {
				t.Fatalf("yt-dlp simulation failed: %v\n%s", err, out)
			}
			var picked string
			for _, line := range strings.Split(string(out), "\n") {
				if value, ok := strings.CutPrefix(strings.TrimSpace(line), "YTG_TEST_FORMAT "); ok {
					picked = value
				}
			}
			if picked != tt.want {
				t.Fatalf("picked %q, want %q; output=%s", picked, tt.want, out)
			}
		})
	}
}
