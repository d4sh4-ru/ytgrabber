package core

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"ytgrabber/internal/model"
)

func TestServeMediaResumableIdentity(t *testing.T) {
	file := filepath.Join(t.TempDir(), "sample.mp4")
	if err := os.WriteFile(file, []byte("0123456789"), 0600); err != nil {
		t.Fatal(err)
	}
	stamp := time.Now().Add(-time.Hour)
	if err := os.Chtimes(file, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	video := &model.VideoRecord{ID: "original", DownloadedAt: "first", FilePath: file}
	request := func(method, ifRange, rangeValue string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "/media/original/file.mp4", nil)
		if rangeValue != "" {
			req.Header.Set("Range", rangeValue)
			req.Header.Set("If-Range", ifRange)
		}
		rec := httptest.NewRecorder()
		ServeMedia(rec, req, video, "file.mp4", true)
		return rec
	}
	initial := request(http.MethodGet, "", "")
	tag := initial.Header().Get("ETag")
	if tag == "" || initial.Code != 200 {
		t.Fatalf("initial = %d, ETag = %q", initial.Code, tag)
	}
	head := request(http.MethodHead, "", "")
	if head.Header().Get("ETag") != tag || head.Header().Get("Content-Length") != "10" {
		t.Fatalf("HEAD headers: %v", head.Header())
	}
	resumed := request(http.MethodGet, tag, "bytes=4-")
	if resumed.Code != 206 || resumed.Body.String() != "456789" ||
		resumed.Header().Get("Content-Range") != "bytes 4-9/10" || resumed.Header().Get("ETag") != tag {
		t.Fatalf("range = %d, headers = %v, body = %q", resumed.Code, resumed.Header(), resumed.Body.String())
	}
	video.DownloadedAt = "replacement"
	replaced := request(http.MethodGet, tag, "bytes=4-")
	if replaced.Code != 200 || replaced.Body.String() != "0123456789" || replaced.Header().Get("ETag") == tag {
		t.Fatalf("replacement = %d, headers = %v, body = %q", replaced.Code, replaced.Header(), replaced.Body.String())
	}
	replacementTag := replaced.Header().Get("ETag")
	if err := os.WriteFile(file, []byte("9876543210"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(file, stamp.Add(time.Second), stamp.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	modified := request(http.MethodGet, replacementTag, "bytes=4-")
	if modified.Code != 200 || modified.Body.String() != "9876543210" || modified.Header().Get("ETag") == replacementTag {
		t.Fatalf("modified = %d, headers = %v, body = %q", modified.Code, modified.Header(), modified.Body.String())
	}
}
