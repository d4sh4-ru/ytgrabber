package ytdlp

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"ytgrabber/internal/model"
)

func TestNormalizeURL(t *testing.T) {
	tests := []struct {
		in      string
		want    string
		wantErr bool
	}{
		{in: "https://www.youtube.com/watch?v=abc", want: "https://www.youtube.com/watch?v=abc"},
		{in: "  youtu.be/abc  ", want: "https://youtu.be/abc"},
		{in: "http://example.com", want: "http://example.com"},
		{in: "", wantErr: true},
		{in: "   ", wantErr: true},
		{in: "--exec rm -rf ~", wantErr: true},
		{in: "file:///etc/passwd", wantErr: true},
		{in: "ftp://example.com/video", wantErr: true},
		{in: "https://", wantErr: true},
	}

	for _, tt := range tests {
		got, err := NormalizeURL(tt.in)
		if tt.wantErr {
			if err == nil {
				t.Errorf("NormalizeURL(%q) = %q, want error", tt.in, got)
			}
			continue
		}
		if err != nil || got != tt.want {
			t.Errorf("NormalizeURL(%q) = %q, %v; want %q", tt.in, got, err, tt.want)
		}
	}
}

func TestBuildYtDlpArgs(t *testing.T) {
	args := BuildArgs("https://example.com/v", "1080p", "/tmp/100% videos", "/opt/ffmpeg", "", "")

	if n := len(args); n < 2 || args[n-2] != "--" || args[n-1] != "https://example.com/v" {
		t.Fatalf("URL must be the last argument after \"--\", got tail %q", args[max(len(args)-2, 0):])
	}
	if i := slices.Index(args, "--encoding"); i == -1 || args[i+1] != "utf-8" {
		t.Errorf("output encoding not forced to UTF-8: %q", args)
	}
	for _, flag := range []string{"--ignore-config", "--no-playlist", "--newline", "--no-simulate", "--no-quiet"} {
		if !slices.Contains(args, flag) {
			t.Errorf("missing %s", flag)
		}
	}

	output := args[slices.Index(args, "-o")+1]
	if !strings.Contains(output, "100%% videos") {
		t.Errorf("%% in the directory must be escaped, got %q", output)
	}
	if !strings.HasSuffix(output, outputTemplate) {
		t.Errorf("unexpected output template %q", output)
	}

	if i := slices.Index(args, "--ffmpeg-location"); i == -1 || args[i+1] != "/opt/ffmpeg" {
		t.Errorf("ffmpeg location not passed: %q", args)
	}
	if i := slices.Index(args, "-f"); i == -1 || !strings.Contains(args[i+1], "height<=1080") {
		t.Errorf("1080p format selector missing: %q", args)
	}

	if slices.Contains(args, "--cookies") {
		t.Errorf("cookies passed without an account: %q", args)
	}
	withCookies := BuildArgs("https://example.com/v", "best", "/tmp", "", "/data/run/job.cookies", "socks5://127.0.0.1:1080")
	if i := slices.Index(withCookies, "--cookies"); i == -1 || withCookies[i+1] != "/data/run/job.cookies" || i > slices.Index(withCookies, "--") {
		t.Errorf("cookies file not passed before the URL: %q", withCookies)
	}
	if i := slices.Index(withCookies, "--extractor-args"); i == -1 || withCookies[i+1] != youtubeClients {
		t.Errorf("signed-in download must skip the web_embedded client: %q", withCookies)
	}
	if i := slices.Index(withCookies, "--proxy"); i == -1 || withCookies[i+1] != "socks5://127.0.0.1:1080" || i > slices.Index(withCookies, "--") {
		t.Errorf("proxy not passed before the URL: %q", withCookies)
	}
	if slices.Contains(args, "--proxy") {
		t.Errorf("proxy passed when not set: %q", args)
	}
	if slices.Contains(args, "--extractor-args") {
		t.Errorf("client list changed without cookies: %q", args)
	}

	audio := BuildArgs("https://example.com/v", "audio", "/tmp", "", "", "")
	if !slices.Contains(audio, "-x") || slices.Contains(audio, "--merge-output-format") {
		t.Errorf("audio args wrong: %q", audio)
	}
	if slices.Contains(audio, "--ffmpeg-location") {
		t.Errorf("empty ffmpeg path must not be passed: %q", audio)
	}
}

func TestOutputFormat(t *testing.T) {
	cases := map[string]string{"best": "mp4", "1080p": "mp4", "720p": "mp4", "audio": "mp3", "": "", "8k": ""}
	for quality, want := range cases {
		if got := OutputFormat(quality); got != want {
			t.Errorf("OutputFormat(%q) = %q, want %q", quality, got, want)
		}
	}
}

func TestIsLoginRequired(t *testing.T) {
	cases := map[string]bool{
		"[youtube] abc: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies for the authentication.": true,
		"[youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users.":                         true,
		"[youtube] abc: Private video. Sign in if you've been granted access to this video":                                   true,
		"[youtube] abc: Join this channel to get access to members-only content like this video":                              true,
		"[Instagram] abc: Requested content is not available, rate-limit reached or login required":                           true,
		"[instagram] abc: You need to log in to access this content":                                                          true,
		"[generic] Unsupported URL: https://example.com/":                                                                     false,
		"Unable to download webpage: HTTP Error 404: Not Found":                                                               false,
		"[youtube] abc: Video unavailable":                                                                                    false,
	}
	for message, want := range cases {
		if got := IsLoginRequired(message); got != want {
			t.Errorf("IsLoginRequired(%q) = %v, want %v", message, got, want)
		}
	}
}

func TestParseOutputLine(t *testing.T) {
	tests := []struct {
		line string
		kind EventKind
		val  string
		num  float64
	}{
		{line: "YTG_TITLE Me at the zoo", kind: EventTitle, val: "Me at the zoo"},
		{line: "YTG_FILENAME /d/Me at the zoo [id].mp4", kind: EventFilename, val: "/d/Me at the zoo [id].mp4"},
		{line: "YTG_FILEPATH /d/Me at the zoo [id].mp4\r", kind: EventFilepath, val: "/d/Me at the zoo [id].mp4"},
		{line: "[download] Destination: /d/a.f395.mp4", kind: EventTrackStart, val: "/d/a.f395.mp4"},
		{line: "[download]  42.5% of   10.00MiB at    1.00MiB/s ETA 00:05", kind: EventProgress, num: 42.5},
		{line: "[download] 100% of   10.00MiB in 00:00:10", kind: EventProgress, num: 100},
		{line: `[Merger] Merging formats into "/d/a.mp4"`, kind: EventProcessing, val: "/d/a.mp4"},
		{line: "[ExtractAudio] Destination: /d/a.mp3", kind: EventProcessing, val: "/d/a.mp3"},
		{line: "[download] /d/a.mp4 has already been downloaded", kind: EventNone},
		{line: "[youtube] abc: Downloading webpage", kind: EventNone},
	}

	for _, tt := range tests {
		got := ParseLine(tt.line)
		if got.Kind != tt.kind || got.Value != tt.val || got.Percent != tt.num {
			t.Errorf("ParseLine(%q) = %+v, want kind=%v value=%q num=%v", tt.line, got, tt.kind, tt.val, tt.num)
		}
	}
}

func TestExtractErrorMessage(t *testing.T) {
	lines := []string{
		"WARNING: something minor",
		"ERROR: [youtube] abc: Video unavailable",
		"some trailing noise",
	}
	if got := ExtractErrorMessage(lines); got != "[youtube] abc: Video unavailable" {
		t.Errorf("got %q", got)
	}

	if got := ExtractErrorMessage(nil); got == "" {
		t.Error("empty stderr must still produce a message")
	}

	long := strings.Repeat("x", 2000)
	if got := ExtractErrorMessage([]string{"ERROR: " + long}); got != long {
		t.Errorf("message must be kept whole, got %d runes", len([]rune(got)))
	}
}

func TestNewExitError(t *testing.T) {
	lines := []string{
		"",
		"WARNING: something minor\r",
		"ERROR: [youtube] abc: Video unavailable",
		"Traceback (most recent call last):",
		"",
	}
	err := NewExitError(lines)
	if err.Error() != "[youtube] abc: Video unavailable" {
		t.Errorf("message = %q", err.Error())
	}
	want := "WARNING: something minor\nERROR: [youtube] abc: Video unavailable\nTraceback (most recent call last):"
	if err.Details != want {
		t.Errorf("details = %q, want %q", err.Details, want)
	}

	// Details that would only repeat the message are dropped.
	if err := NewExitError([]string{"just one line"}); err.Details != "" {
		t.Errorf("details = %q, want empty", err.Details)
	}
}

func TestRemovePartialFiles(t *testing.T) {
	dir := t.TempDir()
	track := filepath.Join(dir, "Clip [abc].f395.mp4")
	output := filepath.Join(dir, "Clip [abc].mp4")
	libraryThumbnail := filepath.Join(dir, "Clip [abc].jpg")

	for _, name := range []string{
		track + ".part",
		track + ".ytdl",
		track + ".part-Frag1",
		track + ".part-Frag2.part",
		filepath.Join(dir, "Clip [abc].temp.mp4"),
		libraryThumbnail,
		filepath.Join(dir, "Other [xyz].mp4"),
	} {
		if err := os.WriteFile(name, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	RemovePartialFiles(
		[]model.DownloadTrack{{Filename: track}},
		output,
		func(path string) bool { return path == libraryThumbnail },
	)

	entries, _ := os.ReadDir(dir)
	var left []string
	for _, entry := range entries {
		left = append(left, entry.Name())
	}
	want := []string{"Clip [abc].jpg", "Other [xyz].mp4"}
	if !slices.Equal(left, want) {
		t.Errorf("left %q, want %q", left, want)
	}
}

func TestFindByID(t *testing.T) {
	dir := t.TempDir()
	real := filepath.Join(dir, "Привет, мир! [abc_1-X].mp4")
	os.WriteFile(real, []byte("v"), 0o644)
	os.WriteFile(filepath.Join(dir, "Привет, мир! [abc_1-X].jpg"), []byte("t"), 0o644)
	os.WriteFile(filepath.Join(dir, "Other [zzz].mp4"), []byte("v"), 0o644)

	// What a title read in the wrong encoding looks like: "?" per letter,
	// or raw cp1251 bytes that aren't UTF-8.
	for _, mangled := range []string{"??????, ???! [abc_1-X].mp4", "\xcf\xf0\xe8\xe2\xe5\xf2 [abc_1-X].mp4", "_ [abc_1-X].mp4"} {
		if got, ok := FindByID(filepath.Join(dir, mangled)); !ok || got != real {
			t.Errorf("FindByID(%q) = %q, %v", mangled, got, ok)
		}
	}
	if got, ok := FindByID(filepath.Join(dir, "x [abc_1-X].webm")); ok {
		t.Errorf("matched another extension: %q", got)
	}
	if got, ok := FindByID(filepath.Join(dir, "no id.mp4")); ok {
		t.Errorf("matched a name without an id: %q", got)
	}

	os.WriteFile(filepath.Join(dir, "Second copy [abc_1-X].mp4"), []byte("v"), 0o644)
	if got, ok := FindByID(filepath.Join(dir, "??? [abc_1-X].mp4")); ok {
		t.Errorf("picked one of two candidates: %q", got)
	}

	if got := TitleFromFilename(real); got != "Привет, мир!" {
		t.Errorf("TitleFromFilename = %q", got)
	}
	if got := TitleFromFilename("/x/plain.mp3"); got != "plain" {
		t.Errorf("TitleFromFilename without id = %q", got)
	}
}

func TestVideoQualityFormatPreferences(t *testing.T) {
	value := func(args []string, name string) string {
		if i := slices.Index(args, name); i >= 0 && i < len(args)-1 {
			return args[i+1]
		}
		return ""
	}
	for quality, selector := range map[string]string{
		"720p":  "bv*[height<=720]+ba/b[height<=720]",
		"1080p": "bv*[height<=1080]+ba/b[height<=1080]",
		"best":  "bv*+ba/b",
	} {
		t.Run(quality, func(t *testing.T) {
			args := BuildArgs("https://example.invalid/v", quality, t.TempDir(), "", "", "")
			if got := value(args, "-f"); got != selector {
				t.Errorf("format selector = %q; want %q", got, selector)
			}
			if got := value(args, "--format-sort"); got != "res,lang,vcodec:avc,acodec:aac,ext:mp4:m4a" {
				t.Errorf("resolution must precede compatibility preferences: %q", got)
			}
			if got := value(args, "--merge-output-format"); got != "mp4" {
				t.Errorf("merge container = %q", got)
			}
			for _, forbidden := range []string{"--recode-video", "--remux-video", "--format-sort-force", "-x"} {
				if slices.Contains(args, forbidden) {
					t.Errorf("unexpected option %q", forbidden)
				}
			}
		})
	}

	args := BuildArgs("https://example.invalid/v", "audio", t.TempDir(), "", "", "")
	if value(args, "-f") != "ba/b" || value(args, "--audio-format") != "mp3" ||
		!slices.Contains(args, "-x") || slices.Contains(args, "--format-sort") {
		t.Errorf("audio quality changed: %q", args)
	}
}
