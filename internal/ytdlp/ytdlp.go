// Package ytdlp knows how to drive yt-dlp: which flags to pass, how to read
// its output and what files it leaves behind.
package ytdlp

import (
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"ytgrabber/internal/model"
)

// Markers for the lines yt-dlp prints via --print. They are parsed instead
// of yt-dlp's human-readable log where possible: the log format isn't a
// stable interface, --print templates are.
const (
	titleMarker    = "YTG_TITLE "
	filenameMarker = "YTG_FILENAME "
	filepathMarker = "YTG_FILEPATH "
)

// outputTemplate names files "<title> [<id>].<ext>": the id keeps two
// different videos with the same title from overwriting each other, and
// the title is capped at 150 bytes to stay under filesystem name limits.
const outputTemplate = "%(title).150B [%(id)s].%(ext)s"

var (
	trackDestRe     = regexp.MustCompile(`^\[download\] Destination:\s*(.+)$`)
	trackProgressRe = regexp.MustCompile(`^\[download\]\s+(\d+\.?\d*)%`)
	mergeDestRe     = regexp.MustCompile(`^\[Merger\] Merging formats into "(.+)"`)
	extractAudioRe  = regexp.MustCompile(`^\[ExtractAudio\] Destination:\s*(.+)$`)
	ytDlpErrorRe    = regexp.MustCompile(`^ERROR:\s*(.+)$`)
)

// Qualities are the values the UI offers; see BuildArgs for what they mean.
var validQualities = map[string]bool{
	"best":  true,
	"1080p": true,
	"720p":  true,
	"audio": true,
}

func IsValidQuality(quality string) bool {
	return validQualities[quality]
}

// Output formats BuildArgs prefers for video and produces for audio.
const (
	videoFormat = "mp4"
	audioFormat = "mp3"
)

// OutputFormat is the requested container or codec ("mp4" for video, "mp3"
// for audio), or "" for a quality the UI doesn't offer. A pre-muxed fallback
// may retain its original video container.
func OutputFormat(quality string) string {
	switch {
	case quality == "audio":
		return audioFormat
	case IsValidQuality(quality):
		return videoFormat
	default:
		return ""
	}
}

// NormalizeURL accepts what a user would paste into the form — with or
// without a scheme — and only lets http(s) URLs through. Anything else
// (including strings starting with "-" that yt-dlp would parse as options)
// is rejected here rather than trusted from the frontend.
func NormalizeURL(raw string) (string, error) {
	value := strings.TrimSpace(raw)
	if value == "" {
		return "", errors.New("ссылка пустая")
	}
	if !strings.Contains(value, "://") {
		value = "https://" + value
	}

	parsed, err := url.Parse(value)
	if err != nil {
		return "", errors.New("некорректная ссылка")
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return "", errors.New("поддерживаются только ссылки http и https")
	}
	if parsed.Hostname() == "" || strings.ContainsAny(parsed.Host, " \t") {
		return "", errors.New("в ссылке нет адреса сайта")
	}
	return parsed.String(), nil
}

// youtubeClients is yt-dlp's default set of YouTube clients minus
// web_embedded: signed in, yt-dlp takes the best audio from it, and
// YouTube rejects that stream with HTTP 403 (yt-dlp 2026.10.26 logs
// "Detected experiment to bind GVS PO Token to video ID"). The tv client
// next in line serves the same formats. Other sites ignore the argument.
const youtubeClients = "youtube:player_client=default,-web_embedded"

// Resolution comes before codec: prefer AVC (H.264) and AAC (including
// mp4a) at the best available resolution, rather than silently dropping
// to a lower resolution for compatibility. Keep the primary audio
// language preference, and prefer MP4/M4A containers after the codecs.
// yt-dlp's extractor priorities remain in force (e.g. to avoid damaged
// or incomplete live streams). These are preferences, not requirements:
// other codecs remain usable when the preferred formats are absent.
const videoFormatSort = "res,lang,vcodec:avc,acodec:aac,ext:mp4:m4a"

// BuildArgs maps the UI quality choice onto yt-dlp flags.
//
//   - --ignore-config: a user's yt-dlp config could change the output
//     template or verbosity and break the parsing below.
//   - --encoding utf-8: piped output is otherwise written in the locale's
//     encoding — the ANSI code page on Windows, ASCII for an app started
//     from Finder — which turns non-Latin titles and file paths into "?"
//     or drops them. (PYTHONIOENCODING doesn't help: the standalone
//     yt-dlp builds ignore PYTHON* variables.)
//   - --no-playlist: a link to a video inside a playlist downloads just
//     that video; one job always means one file.
//   - --print implies --quiet and --simulate, so both are switched back.
//   - video qualities preserve their height cap, prefer AVC/AAC at the
//     highest available resolution, and ask for an MP4 merge container.
//     This does not transcode video or guarantee compatibility of fallback
//     streams. Every quality asks for a JPG thumbnail.
//   - cookiesPath, when set, is a cookies.txt yt-dlp reads and, on exit,
//     writes the updated cookies back to (see package accounts). With
//     cookies yt-dlp starts with YouTube's web_embedded client, whose
//     streams now answer 403 without a PO token bound to the video, so
//     that client is dropped (see youtubeClients).
//   - proxy, when set, is passed as --proxy (http://, socks5://, ...).
//   - "--" ends option parsing, so the URL can never be read as a flag.
func BuildArgs(sourceURL string, quality string, downloadsDir string, ffmpegPath string, cookiesPath string, proxy string) []string {
	// The directory is part of the -o template, where "%" is special.
	dir := strings.ReplaceAll(downloadsDir, "%", "%%")

	args := []string{
		"--ignore-config",
		"--encoding", "utf-8",
		"--newline",
		"--no-playlist",
		"--no-quiet",
		"--no-simulate",
		"--no-mtime",
		"--windows-filenames",
		"--print", "before_dl:" + titleMarker + "%(title)s",
		"--print", "before_dl:" + filenameMarker + "%(filename)s",
		"--print", "after_move:" + filepathMarker + "%(filepath)s",
		"-o", filepath.Join(dir, outputTemplate),
	}

	if ffmpegPath != "" {
		args = append(args, "--ffmpeg-location", ffmpegPath)
	}
	if cookiesPath != "" {
		args = append(args, "--cookies", cookiesPath, "--extractor-args", youtubeClients)
	}
	if proxy != "" {
		args = append(args, "--proxy", proxy)
	}

	switch quality {
	case "1080p":
		args = append(args, "-f", "bv*[height<=1080]+ba/b[height<=1080]")
	case "720p":
		args = append(args, "-f", "bv*[height<=720]+ba/b[height<=720]")
	case "audio":
		args = append(args, "-f", "ba/b", "-x", "--audio-format", audioFormat)
	default: // "best"
		args = append(args, "-f", "bv*+ba/b")
	}

	if quality != "audio" {
		args = append(args, "--format-sort", videoFormatSort, "--merge-output-format", videoFormat)
	}

	args = append(args, "--write-thumbnail", "--convert-thumbnails", "jpg")

	return append(args, "--", sourceURL)
}

// Event is one meaningful line of yt-dlp's stdout.
type Event struct {
	Kind    EventKind
	Value   string  // title, file name or path, depending on Kind
	Percent float64 // for EventProgress
}

type EventKind int

const (
	EventNone EventKind = iota
	EventTitle
	EventFilename
	EventFilepath
	EventTrackStart
	EventProgress
	EventProcessing
)

// ParseLine classifies a line of yt-dlp's stdout. Note that the
// "Destination:" marker is only treated as a new track when it comes from a
// "[download]" line — the same marker also appears on "[ExtractAudio]"
// lines, which describe the converted output rather than another stream.
func ParseLine(line string) Event {
	line = strings.TrimRight(line, "\r")

	switch {
	case strings.HasPrefix(line, titleMarker):
		return Event{Kind: EventTitle, Value: strings.TrimSpace(strings.TrimPrefix(line, titleMarker))}
	case strings.HasPrefix(line, filenameMarker):
		return Event{Kind: EventFilename, Value: strings.TrimPrefix(line, filenameMarker)}
	case strings.HasPrefix(line, filepathMarker):
		return Event{Kind: EventFilepath, Value: strings.TrimPrefix(line, filepathMarker)}
	}

	if matches := trackDestRe.FindStringSubmatch(line); matches != nil {
		return Event{Kind: EventTrackStart, Value: matches[1]}
	}
	if matches := trackProgressRe.FindStringSubmatch(line); matches != nil {
		percent, _ := strconv.ParseFloat(matches[1], 64)
		return Event{Kind: EventProgress, Percent: percent}
	}
	if matches := mergeDestRe.FindStringSubmatch(line); matches != nil {
		return Event{Kind: EventProcessing, Value: matches[1]}
	}
	if matches := extractAudioRe.FindStringSubmatch(line); matches != nil {
		return Event{Kind: EventProcessing, Value: matches[1]}
	}
	return Event{Kind: EventNone}
}

func ClassifyTrack(filename string) model.TrackKind {
	switch strings.ToLower(filepath.Ext(filename)) {
	case ".m4a", ".opus", ".mp3", ".aac", ".ogg", ".wav":
		return model.TrackAudio
	default:
		return model.TrackVideo
	}
}

// ExitError is a failed yt-dlp run: Message is the summary
// ExtractErrorMessage picks out, Details the stderr tail it came from
// (empty when it would only repeat Message), so the UI can show the
// summary and expand the rest on demand.
type ExitError struct {
	Message string
	Details string
}

func (e *ExitError) Error() string {
	return e.Message
}

// NewExitError builds the error for a yt-dlp run that printed stderrLines.
func NewExitError(stderrLines []string) *ExitError {
	message := ExtractErrorMessage(stderrLines)
	details := ErrorDetails(stderrLines)
	if details == message {
		details = ""
	}
	return &ExitError{Message: message, Details: details}
}

// ErrorDetails is stderr as yt-dlp printed it, minus line-ending noise and
// the blank lines around it. Nothing is cut: the caller already keeps
// only a bounded tail (see LineTail).
func ErrorDetails(stderrLines []string) string {
	lines := make([]string, len(stderrLines))
	for i, line := range stderrLines {
		lines[i] = strings.TrimRight(line, "\r \t")
	}
	return strings.Trim(strings.Join(lines, "\n"), "\n")
}

// ExtractErrorMessage turns yt-dlp's raw stderr into a readable message:
// the last "ERROR:" line if yt-dlp printed one (that's its own summary of
// what went wrong), otherwise the last few non-empty lines as a fallback.
// The text is kept whole; ErrorDetails has the full output.
func ExtractErrorMessage(stderrLines []string) string {
	var lastError string
	for _, line := range stderrLines {
		if matches := ytDlpErrorRe.FindStringSubmatch(strings.TrimRight(line, "\r")); matches != nil {
			lastError = strings.TrimSpace(matches[1])
		}
	}
	if lastError != "" {
		return lastError
	}

	nonEmpty := make([]string, 0, len(stderrLines))
	for _, line := range stderrLines {
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			nonEmpty = append(nonEmpty, trimmed)
		}
	}
	if len(nonEmpty) == 0 {
		return "yt-dlp завершился с ошибкой"
	}

	tailStart := max(len(nonEmpty)-3, 0)
	return strings.Join(nonEmpty[tailStart:], "\n")
}

// loginRequiredMarkers are fragments of yt-dlp errors (lowercased) that
// mean the content needs a signed-in user: YouTube's bot and age checks,
// private and members-only videos, Instagram's login wall and checkpoint.
var loginRequiredMarkers = []string{
	"sign in to confirm",
	"login required",
	"login is required",
	"requires login",
	"log in to",
	"logged-in",
	"--cookies",
	"private video",
	"video is private",
	"this post is private",
	"members-only",
	"members only",
	"join this channel",
	"checkpoint",
	"authentication",
	"rate-limit reached or login",
}

// IsLoginRequired reports whether a yt-dlp error message (see
// ExtractErrorMessage) says the download needs a login.
func IsLoginRequired(message string) bool {
	lower := strings.ToLower(message)
	for _, marker := range loginRequiredMarkers {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

// LineTail keeps the last n lines written to it.
type LineTail struct {
	limit int
	lines []string
}

func NewLineTail(limit int) *LineTail {
	return &LineTail{limit: limit}
}

func (t *LineTail) Lines() []string {
	return t.lines
}

func (t *LineTail) Add(line string) {
	t.lines = append(t.lines, line)
	if len(t.lines) > t.limit {
		t.lines = t.lines[len(t.lines)-t.limit:]
	}
}

// idSuffixRe matches the " [<id>].<ext>" outputTemplate ends a file name
// with. The id is ASCII, so it survives where the title was mangled.
var idSuffixRe = regexp.MustCompile(` \[[^\[\]/\\]+\]\.[^.\[\]/\\]+$`)

// FindByID locates the file a download really produced when the recorded
// path has a mangled title (output read in the wrong encoding, see
// BuildArgs): the file in the same folder with the same " [<id>].<ext>"
// ending, if there is exactly one.
func FindByID(path string) (string, bool) {
	suffix := idSuffixRe.FindString(filepath.Base(path))
	if suffix == "" {
		return "", false
	}
	entries, err := os.ReadDir(filepath.Dir(path))
	if err != nil {
		return "", false
	}
	found := ""
	for _, entry := range entries {
		if entry.Type().IsRegular() && strings.HasSuffix(entry.Name(), suffix) {
			if found != "" {
				return "", false // ambiguous
			}
			found = filepath.Join(filepath.Dir(path), entry.Name())
		}
	}
	return found, found != ""
}

// TitleFromFilename recovers a title from a name made by outputTemplate.
func TitleFromFilename(path string) string {
	name := filepath.Base(path)
	if suffix := idSuffixRe.FindString(name); suffix != "" {
		return strings.TrimSpace(strings.TrimSuffix(name, suffix))
	}
	return StripExt(name)
}

func StripExt(path string) string {
	return strings.TrimSuffix(path, filepath.Ext(path))
}

// RemovePartialFiles deletes what an abandoned download left behind:
// per-format streams, .part/.ytdl resume files, fragment files, the
// merger's temp output and a fetched thumbnail. Files already in the
// library are never touched (isReferenced), since a re-download of an
// existing video shares their names.
func RemovePartialFiles(tracks []model.DownloadTrack, outputFilename string, isReferenced func(string) bool) {
	var candidates []string
	var fragmentPrefixes []string

	for _, track := range tracks {
		candidates = append(candidates, track.Filename, track.Filename+".part", track.Filename+".ytdl")
		fragmentPrefixes = append(fragmentPrefixes, track.Filename+".part-Frag")
	}
	if outputFilename != "" {
		stem := StripExt(outputFilename)
		candidates = append(candidates,
			stem+".temp"+filepath.Ext(outputFilename),
			stem+".jpg", stem+".webp", stem+".png",
		)
	}

	for _, path := range candidates {
		if path == "" || isReferenced(path) {
			continue
		}
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			continue
		}
	}

	// Fragment names contain "[id]", which filepath.Glob would read as a
	// character class, so match prefixes by hand.
	for _, prefix := range fragmentPrefixes {
		entries, err := os.ReadDir(filepath.Dir(prefix))
		if err != nil {
			continue
		}
		base := filepath.Base(prefix)
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), base) {
				_ = os.Remove(filepath.Join(filepath.Dir(prefix), entry.Name()))
			}
		}
	}
}
