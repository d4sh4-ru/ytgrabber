package core

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"ytgrabber/internal/model"
	"ytgrabber/internal/tools"
)

func compatibilityFixture(t *testing.T, app *App, id, container string) string {
	t.Helper()
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg unavailable")
	}
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Skip("ffprobe unavailable")
	}
	app.mu.Lock()
	app.tools.Ffmpeg = tools.Status{Found: true, Path: ffmpeg}
	app.tools.Ffprobe = tools.Status{Found: true, Path: ffprobe}
	dir := app.downloadsDirLocked(LocalUser)
	app.mu.Unlock()
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, id+"."+container)
	args := []string{"-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=128x72:rate=15", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "2", "-threads", "1"}
	if container == "webm" {
		args = append(args, "-c:v", "libvpx-vp9", "-deadline", "realtime", "-c:a", "libopus")
	} else {
		args = append(args, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac")
	}
	args = append(args, path)
	if output, err := exec.Command(ffmpeg, args...).CombinedOutput(); err != nil {
		t.Skipf("synthetic encoder unavailable: %v: %s", err, output)
	}
	if err := app.db.SaveVideo(&model.VideoRecord{ID: id, UserID: string(LocalUser), Title: "fixture", SourceURL: "https://example.test/x", FilePath: path, MediaKind: model.MediaVideo, DownloadedAt: "2026-01-01T00:00:00Z", DurationSeconds: 2}); err != nil {
		t.Fatal(err)
	}
	if err := app.db.SavePosition(string(LocalUser), id, 0.75); err != nil {
		t.Fatal(err)
	}
	return path
}

func awaitCompatibility(t *testing.T, a *App, id string) CompatibilityJob {
	t.Helper()
	var result CompatibilityJob
	waitFor(t, "compatibility job", func() bool {
		result, _ = a.GetCompatibilityJob(LocalUser, id)
		return result.State != "running"
	})
	return result
}

func TestCompatibilityConvertsVerifiedMP4AndInvalidatesRange(t *testing.T) {
	a, events := newTestApp(t)
	old := compatibilityFixture(t, a, "source", "webm")
	info, err := a.ProbeVideoCompatibility(context.Background(), LocalUser, "source")
	if err != nil || info.Compatible || !info.CanConvert || info.VideoCodec != "vp9" || info.AudioCodec != "opus" || info.Revision == "" {
		t.Fatalf("probe %+v: %v", info, err)
	}
	source, _ := a.db.GetVideo("local", "source")
	serve := func(file *model.VideoRecord, etag string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/media/source/file.webm", nil)
		if etag != "" {
			r.Header.Set("Range", "bytes=4-")
			r.Header.Set("If-Range", etag)
		}
		w := httptest.NewRecorder()
		ServeMedia(w, r, file, "file.webm", true)
		return w
	}
	initial := serve(source, "")
	oldTag := initial.Header().Get("ETag")
	if oldTag != "\""+info.Revision+"\"" {
		t.Fatalf("etag=%s revision=%s", oldTag, info.Revision)
	}
	if _, err := a.StartCompatibility(LocalUser, "source", "invalid"); !errors.Is(err, ErrCompatibilityChanged) {
		t.Fatalf("stale revision: %v", err)
	}
	initialEvents := events.count("library-changed")
	start, err := a.StartCompatibility(LocalUser, "source", info.Revision)
	if err != nil || start.State != "running" {
		t.Fatalf("start %+v: %v", start, err)
	}
	job := awaitCompatibility(t, a, "source")
	if job.State != "done" || !job.Changed || job.Error != "" || job.Warning != "" {
		t.Fatalf("job %+v", job)
	}
	if _, err := os.Stat(old); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("old file not removed: %v", err)
	}
	converted, err := a.db.GetVideo("local", "source")
	if err != nil || converted.DownloadedAt == source.DownloadedAt || converted.Title != source.Title ||
		converted.SourceURL != source.SourceURL || converted.PositionSeconds != 0.75 ||
		filepath.Ext(converted.FilePath) != ".mp4" {
		t.Fatalf("metadata %+v: %v", converted, err)
	}
	fresh, err := a.ProbeVideoCompatibility(context.Background(), LocalUser, "source")
	if err != nil || !fresh.Compatible || fresh.VideoCodec != "h264" || fresh.AudioCodec != "aac" ||
		fresh.PixelFormat != "yuv420p" || fresh.Revision == info.Revision || fresh.SizeBytes <= 0 {
		t.Fatalf("output probe %+v: %v", fresh, err)
	}
	oldRange := serve(converted, oldTag)
	if oldRange.Code != 200 || int64(oldRange.Body.Len()) != fresh.SizeBytes ||
		!strings.HasPrefix(oldRange.Header().Get("Content-Type"), "video/mp4") {
		t.Fatalf("stale range %d, %v", oldRange.Code, oldRange.Header())
	}
	newRange := serve(converted, "\""+fresh.Revision+"\"")
	if newRange.Code != 206 || int64(newRange.Body.Len()) != fresh.SizeBytes-4 {
		t.Fatalf("current range %d, %v", newRange.Code, newRange.Header())
	}
	waitFor(t, "library change", func() bool { return events.count("library-changed") > initialEvents })
	if _, err := a.StartCompatibility(LocalUser, "source", fresh.Revision); err != nil {
		t.Fatal(err)
	}
	if job := awaitCompatibility(t, a, "source"); job.State != "done" || job.Changed {
		t.Fatalf("already compatible should no-op %+v", job)
	}
	again, _ := a.db.GetVideo("local", "source")
	if again.FilePath != converted.FilePath || again.DownloadedAt != converted.DownloadedAt {
		t.Fatal("no-op replaced file")
	}
}

func TestCompatibilityRejectsOtherOwnerAndOutOfRoot(t *testing.T) {
	a, _ := newTestApp(t)
	file := compatibilityFixture(t, a, "locked", "mp4")
	if _, err := a.ProbeVideoCompatibility(context.Background(), UserID("stranger"), "locked"); !IsNotFound(err) {
		t.Fatalf("other owner: %v", err)
	}
	if _, err := a.GetCompatibilityJob(UserID("stranger"), "locked"); !IsNotFound(err) {
		t.Fatalf("other owner status: %v", err)
	}
	outside := filepath.Join(t.TempDir(), "outside.mp4")
	if err := os.WriteFile(outside, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := a.db.SaveVideo(&model.VideoRecord{ID: "outside", UserID: "local", FilePath: outside, MediaKind: model.MediaVideo}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.ProbeVideoCompatibility(context.Background(), LocalUser, "outside"); err == nil || !strings.Contains(err.Error(), "вне папки") {
		t.Fatalf("outside path: %v", err)
	}
	link := filepath.Join(filepath.Dir(file), "symlink.mp4")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if err := a.db.SaveVideo(&model.VideoRecord{ID: "link", UserID: "local", FilePath: link, MediaKind: model.MediaVideo}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.ProbeVideoCompatibility(context.Background(), LocalUser, "link"); err == nil {
		t.Fatal("accepted symlink")
	}
}

func TestCompatibilityFailureAndCancelPreserveOriginal(t *testing.T) {
	a, _ := newTestApp(t)
	old := compatibilityFixture(t, a, "failure", "webm")
	original, err := os.ReadFile(old)
	if err != nil {
		t.Fatal(err)
	}
	probe, err := a.ProbeVideoCompatibility(context.Background(), LocalUser, "failure")
	if err != nil {
		t.Fatal(err)
	}
	a.mu.Lock()
	a.tools.Ffmpeg.Path = filepath.Join(t.TempDir(), "missing-ffmpeg")
	a.mu.Unlock()
	if _, err := a.StartCompatibility(LocalUser, "failure", probe.Revision); err != nil {
		t.Fatal(err)
	}
	if job := awaitCompatibility(t, a, "failure"); job.State != "error" || job.Changed {
		t.Fatalf("failure %+v", job)
	}
	assertOriginal := func() {
		t.Helper()
		now, err := os.ReadFile(old)
		if err != nil || string(now) != string(original) {
			t.Fatal("original changed or deleted")
		}
		entry, _ := a.db.GetVideo("local", "failure")
		if entry.FilePath != old || entry.DownloadedAt != "2026-01-01T00:00:00Z" {
			t.Fatalf("metadata changed %+v", entry)
		}
		entries, err := os.ReadDir(filepath.Dir(old))
		if err != nil || len(entries) != 1 {
			t.Fatalf("left temporary files: %v", entries)
		}
	}
	assertOriginal()
	// Hold the probe lock so cancellation deterministically happens before the
	// worker can encode or swap files, and verify delete/download exclusion.
	a.compatProbeMu.Lock()
	if _, err := a.StartCompatibility(LocalUser, "failure", probe.Revision); err != nil {
		a.compatProbeMu.Unlock()
		t.Fatal(err)
	}
	if err := a.DeleteVideo(LocalUser, "failure", true); !errors.Is(err, ErrCompatibilityBusy) {
		t.Errorf("delete while converting: %v", err)
	}
	if _, err := a.CancelCompatibility(LocalUser, "failure"); err != nil {
		t.Error(err)
	}
	a.compatProbeMu.Unlock()
	if job := awaitCompatibility(t, a, "failure"); job.State != "canceled" || job.Changed {
		t.Fatalf("cancel %+v", job)
	}
	assertOriginal()
}

func TestCompatibilityDoesNotStartDuringDownload(t *testing.T) {
	a, _ := newTestApp(t)
	compatibilityFixture(t, a, "busy", "mp4")
	info, err := a.ProbeVideoCompatibility(context.Background(), LocalUser, "busy")
	if err != nil {
		t.Fatal(err)
	}
	a.mu.Lock()
	a.running = 1
	a.mu.Unlock()
	defer func() { a.mu.Lock(); a.running = 0; a.mu.Unlock() }()
	if _, err := a.StartCompatibility(LocalUser, "busy", info.Revision); !errors.Is(err, ErrCompatibilityBusy) {
		t.Fatalf("busy got %v", err)
	}
}

func TestCompatibilityKeepsSharedOriginal(t *testing.T) {
	a, _ := newTestApp(t)
	old := compatibilityFixture(t, a, "shared", "webm")
	// The storage model allows a thumbnail to reference an existing file.
	// An alias or hardlink is also a reason not to delete the original.
	if err := a.db.SaveVideo(&model.VideoRecord{ID: "reference", UserID: "local", FilePath: filepath.Join(filepath.Dir(old), "unrelated.mp4"), ThumbnailPath: old, MediaKind: model.MediaVideo}); err != nil {
		t.Fatal(err)
	}
	probe, err := a.ProbeVideoCompatibility(context.Background(), LocalUser, "shared")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.StartCompatibility(LocalUser, "shared", probe.Revision); err != nil {
		t.Fatal(err)
	}
	job := awaitCompatibility(t, a, "shared")
	if job.State != "done" || !job.Changed || job.Warning == "" {
		t.Fatalf("shared result %+v", job)
	}
	if _, err := os.Stat(old); err != nil {
		t.Fatalf("shared original removed: %v", err)
	}
}
