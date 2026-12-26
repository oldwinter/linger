package updater

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

func TestDownloadStallAndSizeMismatchCleanUp(t *testing.T) {
	t.Parallel()
	for _, test := range []struct {
		mode string
		code ErrorCode
	}{{"headers", ErrCodeNetwork}, {"body", ErrCodeNetwork}, {"size", ErrCodeInvalidRelease}} {
		t.Run(test.mode, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if test.mode != "headers" {
					_, _ = w.Write([]byte("a"))
					w.(http.Flusher).Flush()
				}
				if test.mode != "size" {
					<-r.Context().Done()
				}
			}))
			defer srv.Close()
			dir := t.TempDir()
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			_, err := DownloadAndVerifyAPK(ctx, DownloadOptions{URL: srv.URL, AllowHTTP: true, CacheDir: dir, ExpectedSize: 2, IdleTimeout: 100 * time.Millisecond})
			if CodeOf(err) != test.code || ctx.Err() != nil || (test.mode != "size" && !errors.Is(err, context.DeadlineExceeded)) {
				t.Fatalf("expected %s before parent timeout, got %v", test.code, err)
			}
			if files, err := os.ReadDir(UpdatesDir(dir)); err != nil || len(files) != 0 {
				t.Fatalf("leftovers: %v %v", files, err)
			}
		})
	}
}
