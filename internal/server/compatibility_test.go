package server

import (
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ytgrabber/internal/core"
	"ytgrabber/internal/media"
	"ytgrabber/internal/model"
)

func TestCompatibilityAPIRequiresOwnerAndCurrentRevision(t *testing.T) {
	f := newFixture(t)
	other := f.newUser("Другой")
	session := decode[sessionResponse](t, f.do("GET", "/api/v1/session", f.token, nil))
	user := core.UserID(session.User.ID)
	dir := f.srv.app.GetSettings(user).DownloadsDir
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg unavailable")
	}
	if _, err := f.srv.app.SetToolPath("ffmpeg", ffmpeg); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "fixture.webm")
	if output, err := exec.Command(ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=128x72:rate=15", "-t", "2", "-c:v", "libvpx-vp9", "-deadline", "realtime", "-threads", "1", path).CombinedOutput(); err != nil {
		t.Skipf("synthetic encoder unavailable: %v: %s", err, output)
	}
	db, err := f.srv.app.Users()
	if err != nil {
		t.Fatal(err)
	}
	if err := db.SaveVideo(&model.VideoRecord{ID: "compat-fixture", UserID: string(user), Title: "fixture", MediaKind: model.MediaVideo, FilePath: path, DownloadedAt: "2026-01-01T00:00:00Z"}); err != nil {
		t.Fatal(err)
	}
	base := "/api/v1/library/compat-fixture/compatibility"
	for _, endpoint := range []struct{ method, path, body string }{
		{"GET", base, ""}, {"POST", base, `{"revision":"invalid"}`}, {"GET", base + "/job", ""}, {"DELETE", base + "/job", ""},
	} {
		var body *strings.Reader
		if endpoint.body != "" {
			body = strings.NewReader(endpoint.body)
		} else {
			body = strings.NewReader("")
		}
		if resp := f.do(endpoint.method, endpoint.path, "", body); resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("no auth %s %s => %d", endpoint.method, endpoint.path, resp.StatusCode)
		}
		if resp := f.do(endpoint.method, endpoint.path, other, strings.NewReader(endpoint.body)); resp.StatusCode != http.StatusNotFound {
			t.Fatalf("other owner %s %s => %d", endpoint.method, endpoint.path, resp.StatusCode)
		}
	}
	if idle := decode[core.CompatibilityJob](t, f.do("GET", base+"/job", f.token, nil)); idle.State != "idle" {
		t.Fatalf("idle %+v", idle)
	}
	probe := decode[media.Compatibility](t, f.do("GET", base, f.token, nil))
	if probe.Compatible || !probe.CanConvert || probe.Revision == "" {
		t.Fatalf("probe %+v", probe)
	}
	if resp := f.do("POST", base, f.token, strings.NewReader(`{"revision":"old"}`)); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("wrong revision => %d", resp.StatusCode)
	}

	// Authenticated browser request from another origin, even a same-site host.
	req, _ := http.NewRequest("POST", f.http.URL+base, strings.NewReader(`{"revision":"`+probe.Revision+`"}`))
	req.AddCookie(&http.Cookie{Name: sessionCookie, Value: f.token})
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", "https://unrelated.example")
	req.Header.Set("Sec-Fetch-Site", "same-site")
	resp, err := f.http.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("cross-origin => %d", resp.StatusCode)
	}
	if idle := decode[core.CompatibilityJob](t, f.do("GET", base+"/job", f.token, nil)); idle.State != "idle" {
		t.Fatalf("cross-origin started task %+v", idle)
	}

	start := decode[core.CompatibilityJob](t, f.do("POST", base, f.token, strings.NewReader(`{"revision":"`+probe.Revision+`"}`)))
	if start.State != "running" {
		t.Fatalf("start %+v", start)
	}
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		job := decode[core.CompatibilityJob](t, f.do("GET", base+"/job", f.token, nil))
		if job.State == "running" {
			time.Sleep(30 * time.Millisecond)
			continue
		}
		if job.State != "done" || !job.Changed {
			t.Fatalf("job %+v", job)
		}
		done := decode[media.Compatibility](t, f.do("GET", base, f.token, nil))
		if !done.Compatible || done.Revision == probe.Revision || done.VideoCodec != "h264" {
			t.Fatalf("done %+v", done)
		}
		return
	}
	t.Fatal("conversion timed out")
}
