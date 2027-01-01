package app

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/gin-gonic/gin"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
)

type downloadStore struct {
	artifactstore.ObjectStore
	data                       string
	heads, opens, closes, read int
}

func (s *downloadStore) Head(_ context.Context, key string) (artifactstore.Object, error) {
	s.heads++
	return artifactstore.Object{Key: key, Size: int64(len(s.data))}, nil
}

func (s *downloadStore) Open(context.Context, string) (io.ReadCloser, error) {
	s.opens++
	return &downloadReader{strings.NewReader(s.data), s}, nil
}

type downloadReader struct {
	reader io.Reader
	store  *downloadStore
}

func (r *downloadReader) Read(p []byte) (int, error) {
	n, err := r.reader.Read(p)
	r.store.read += n
	return n, err
}

func (r *downloadReader) Close() error {
	r.store.closes++
	return nil
}

type nativeDownloadStore struct {
	*downloadStore
	ranges         int
	offset, length int64
}

func (s *nativeDownloadStore) OpenRange(_ context.Context, _ string, offset, length int64) (io.ReadCloser, error) {
	s.ranges++
	s.offset, s.length = offset, length
	if offset > int64(len(s.data)) {
		return nil, io.EOF
	}
	// Leave the tail readable to verify the HTTP writer enforces its own limit.
	return &downloadReader{strings.NewReader(s.data[offset:]), s.downloadStore}, nil
}

func downloadHandler(app *App, content immutableObjectContent) http.Handler {
	engine := gin.New()
	serve := func(c *gin.Context) { app.writeImmutableObjectContent(c, content) }
	engine.GET("/content", serve)
	engine.HEAD("/content", serve)
	return compressResponses(engine)
}

func requestDownload(handler http.Handler, method string, headers http.Header) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, "/content", nil)
	for name, values := range headers {
		for _, value := range values {
			request.Header.Add(name, value)
		}
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	return response
}

func TestImmutableDownloadConditionsAndStorage(t *testing.T) {
	t.Parallel()
	const data = "0123456789"
	digest := strings.Repeat("Ab", 32)
	tag := `"` + strings.ToLower(digest) + `"`
	for _, tc := range []struct {
		name               string
		headers            http.Header
		status             int
		body, contentRange string
	}{
		{"full", nil, 200, data, ""},
		{"middle", http.Header{"Range": {"bytes=2-5"}}, 206, "2345", "bytes 2-5/10"},
		{"one byte", http.Header{"Range": {"bytes=0-0"}}, 206, "0", "bytes 0-0/10"},
		{"clamped", http.Header{"Range": {"ByTeS=8-9223372036854775807"}}, 206, "89", "bytes 8-9/10"},
		{"resume", http.Header{"Range": {"bytes=4-"}}, 206, "456789", "bytes 4-9/10"},
		{"suffix", http.Header{"Range": {"bytes=-3"}}, 206, "789", "bytes 7-9/10"},
		{"long suffix", http.Header{"Range": {"bytes=-100"}}, 206, data, "bytes 0-9/10"},
		{"unknown unit", http.Header{"Range": {"items=0-2"}}, 200, data, ""},
		{"multipart", http.Header{"Range": {"bytes=0-3, 5-7"}}, 200, data, ""},
		{"repeated range", http.Header{"Range": {"bytes=0-3", "bytes=4-5"}}, 200, data, ""},
		{"strong", http.Header{"Range": {"bytes=8-"}, "If-Range": {" \t" + tag + " "}}, 206, "89", "bytes 8-9/10"},
		{"different", http.Header{"Range": {"bytes=8-"}, "If-Range": {`"other"`}}, 200, data, ""},
		{"case sensitive", http.Header{"Range": {"bytes=8-"}, "If-Range": {strings.ToUpper(tag)}}, 200, data, ""},
		{"weak", http.Header{"Range": {"bytes=8-"}, "If-Range": {"W/" + tag}}, 200, data, ""},
		{"malformed", http.Header{"Range": {"bytes=999-"}, "If-Range": {"invalid"}}, 200, data, ""},
		{"empty", http.Header{"Range": {"bytes=999-"}, "If-Range": {""}}, 200, data, ""},
		{"date without validator", http.Header{"Range": {"bytes=8-"}, "If-Range": {"Sun, 06 Nov 1994 08:49:37 GMT"}}, 200, data, ""},
		{"repeated validator", http.Header{"Range": {"bytes=8-"}, "If-Range": {tag, tag}}, 200, data, ""},
		{"exact before range", http.Header{"If-None-Match": {tag}, "Range": {"bytes=0-0"}}, 304, "", ""},
		{"weak before invalid range", http.Header{"If-None-Match": {"W/" + tag}, "Range": {"bytes=-0"}}, 304, "", ""},
		{"tag list", http.Header{"If-None-Match": {`"one,two", ` + "\tW/" + tag + `, "end"`}}, 304, "", ""},
		{"multiple fields", http.Header{"If-None-Match": {`"other"`, tag}, "Range": {"bytes=3-"}}, 304, "", ""},
		{"wildcard", http.Header{"If-None-Match": {"*"}, "Range": {"bytes=3-"}}, 304, "", ""},
		{"embedded wildcard", http.Header{"If-None-Match": {`"one,*,two"`}}, 200, data, ""},
		{"no match", http.Header{"If-None-Match": {`"other"`}, "Range": {"bytes=8-"}}, 206, "89", "bytes 8-9/10"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := &nativeDownloadStore{downloadStore: &downloadStore{data: data}}
			handler := downloadHandler(&App{artifacts: store}, immutableObjectContent{
				filename: "notes.txt", mediaType: "text/plain", sha256: digest, sizeBytes: int64(len(data)),
			})
			response := requestDownload(handler, http.MethodGet, tc.headers)
			h := response.Header()
			if response.Code != tc.status || response.Body.String() != tc.body || h.Get("Content-Range") != tc.contentRange {
				t.Fatalf("status=%d body=%q range=%q", response.Code, response.Body.String(), h.Get("Content-Range"))
			}
			if h.Get("ETag") != tag || h.Get("Cache-Control") != "private, no-cache" || h.Get("Accept-Ranges") != "bytes" {
				t.Fatalf("validator headers %v", h)
			}
			if tc.status == 304 {
				if store.heads+store.opens+store.ranges != 0 || h.Get("Content-Length") != "" {
					t.Fatalf("304 touched storage or set length %q", h.Get("Content-Length"))
				}
				return
			}
			if h.Get("Content-Length") != strconv.Itoa(len(tc.body)) || h.Get("Content-Type") != "text/plain" ||
				h.Get("Content-Disposition") != "attachment; filename=notes.txt" || h.Get("X-Content-Type-Options") != "nosniff" {
				t.Fatalf("content headers %v", h)
			}
			if store.closes != 1 || store.read != len(tc.body) {
				t.Fatalf("closes=%d bytes read=%d", store.closes, store.read)
			}
			if tc.status == 206 {
				if store.ranges != 1 || store.opens != 0 || store.offset != int64(strings.Index(data, tc.body)) || store.length != int64(len(tc.body)) {
					t.Fatalf("opens=%d native calls=%d offset=%d length=%d", store.opens, store.ranges, store.offset, store.length)
				}
			} else if store.ranges != 0 || store.opens != 1 {
				t.Fatalf("opens=%d native calls=%d", store.opens, store.ranges)
			}
		})
	}
}

func TestImmutableDownloadUnsatisfiable(t *testing.T) {
	t.Parallel()
	digest := strings.Repeat("a", 64)
	for _, size := range []int64{0, 10} {
		store := &nativeDownloadStore{downloadStore: &downloadStore{}}
		handler := downloadHandler(&App{artifacts: store}, immutableObjectContent{sha256: digest, sizeBytes: size})
		invalid := []string{"10-", "11-20", "8-2", "-0", "abc", "", "-", "1-2-3", "--5", "+1-2", "0-+1", "1 -3",
			"9223372036854775808-", "1-9223372036854775808", "-9223372036854775808"}
		if size == 0 {
			invalid = append(invalid, "0-0", "0-", "-1")
		}
		for _, value := range invalid {
			response := requestDownload(handler, http.MethodGet, http.Header{"Range": {"bytes=" + value}})
			h := response.Header()
			if response.Code != 416 || response.Body.Len() != 0 || h.Get("Content-Range") != fmt.Sprintf("bytes */%d", size) ||
				h.Get("Content-Length") != "0" || h.Get("ETag") != `"`+digest+`"` || h.Get("Accept-Ranges") != "bytes" ||
				h.Get("Cache-Control") != "private, no-cache" || store.heads+store.opens+store.ranges != 0 {
				t.Fatalf("size=%d bytes=%s status=%d headers=%v storage calls=%d", size, value, response.Code, h, store.heads+store.opens+store.ranges)
			}
		}
	}
}

func TestImmutableDownloadWithoutValidDigest(t *testing.T) {
	t.Parallel()
	for _, digest := range []string{"", "abc", strings.Repeat("z", 64), strings.Repeat("0", 65)} {
		store := &downloadStore{data: "abc"}
		handler := downloadHandler(&App{artifacts: store}, immutableObjectContent{sha256: digest, sizeBytes: 3})
		for _, tc := range []struct {
			headers http.Header
			status  int
			body    string
		}{
			{http.Header{"Range": {"bytes=1-"}, "If-Range": {`"` + digest + `"`}}, 200, "abc"},
			{http.Header{"Range": {"bytes=1-"}, "If-None-Match": {`"` + digest + `"`}}, 206, "bc"},
			{http.Header{"If-None-Match": {"*"}}, 304, ""},
			{http.Header{"Range": {"bytes=5-"}}, 416, ""},
		} {
			response := requestDownload(handler, http.MethodGet, tc.headers)
			if response.Code != tc.status || response.Body.String() != tc.body || response.Header().Get("ETag") != "" {
				t.Fatalf("digest %q status=%d ETag=%q body=%q", digest, response.Code, response.Header().Get("ETag"), response.Body.String())
			}
		}
	}
}

type seekDownloadStore struct {
	*downloadStore
}

func (s seekDownloadStore) Open(context.Context, string) (io.ReadCloser, error) {
	reader := strings.NewReader(s.data)
	return struct {
		*downloadReader
		io.Seeker
	}{&downloadReader{reader, s.downloadStore}, reader}, nil
}

func TestImmutableDownloadFallback(t *testing.T) {
	t.Parallel()
	for _, seek := range []bool{false, true} {
		store := &downloadStore{data: "0123456789"}
		app := &App{artifacts: store}
		wantRead := 9
		if seek {
			app.artifacts = seekDownloadStore{store}
			wantRead = 2
		}
		handler := downloadHandler(app, immutableObjectContent{sizeBytes: 10})
		response := requestDownload(handler, http.MethodGet, http.Header{"Range": {"bytes=7-8"}})
		if response.Code != 206 || response.Body.String() != "78" || store.read != wantRead || store.closes != 1 {
			t.Fatalf("seek=%v status=%d body=%q read=%d closes=%d", seek, response.Code, response.Body.String(), store.read, store.closes)
		}
	}
}

func TestImmutableDownloadRejectsNegativeSizeBeforeRange(t *testing.T) {
	t.Parallel()
	store := &nativeDownloadStore{downloadStore: &downloadStore{}}
	handler := downloadHandler(&App{artifacts: store}, immutableObjectContent{sizeBytes: -1})
	response := requestDownload(handler, http.MethodGet, http.Header{"Range": {"bytes=0-0"}})
	if response.Code != http.StatusServiceUnavailable || response.Header().Get("Content-Range") != "" ||
		!strings.Contains(response.Body.String(), `"code":"DOCUMENT_OBJECT_STORE_UNAVAILABLE"`) {
		t.Fatalf("invalid size status=%d range=%q body=%s", response.Code, response.Header().Get("Content-Range"), response.Body)
	}
	if store.heads != 0 || store.opens != 0 || store.ranges != 0 {
		t.Fatalf("unexpected storage calls: heads=%d opens=%d ranges=%d", store.heads, store.opens, store.ranges)
	}
}

func TestImmutableDownloadStorageFailure(t *testing.T) {
	t.Parallel()
	var logs bytes.Buffer
	private := "/private/storage/object?token=secret"
	store := &nativeDownloadStore{downloadStore: &downloadStore{data: "short"}}
	for _, backend := range []artifactstore.ObjectStore{store, failingOpenArtifactStore{err: errors.New(private)}} {
		app := &App{artifacts: backend, logger: slog.New(slog.NewTextHandler(&logs, nil))}
		handler := downloadHandler(app, immutableObjectContent{sha256: strings.Repeat("f", 64), sizeBytes: 10})
		for _, headers := range []http.Header{nil, {"Range": {"bytes=0-1"}}} {
			response := requestDownload(handler, http.MethodGet, headers)
			h := response.Header()
			if response.Code != 503 || h.Get("Content-Range") != "" || h.Get("ETag") != "" || h.Get("Content-Disposition") != "" ||
				strings.Contains(logs.String(), private) || strings.Contains(response.Body.String(), private) {
				t.Fatalf("storage failure status=%d, expected sanitized 503", response.Code)
			}
		}
	}
	if store.closes != 2 || store.read != 0 {
		t.Fatalf("mismatched objects closed=%d read=%d", store.closes, store.read)
	}
}

func TestImmutableDownloadConcurrent(t *testing.T) {
	t.Parallel()
	store, err := artifactstore.NewLocalStore(t.TempDir(), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	data := strings.Repeat("a", 32768)
	object, err := store.Put(t.Context(), strings.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	digest := hex.EncodeToString(object.SHA256[:])
	tag := `"` + digest + `"`
	handler := downloadHandler(&App{artifacts: store}, immutableObjectContent{
		objectKey: object.Key, sha256: digest, mediaType: "text/html", filename: "file.html", sizeBytes: object.Size,
	})
	var group sync.WaitGroup
	for range 8 {
		for _, tc := range []struct {
			method                     string
			headers                    http.Header
			status                     int
			body, length, contentRange string
		}{
			{http.MethodGet, nil, 200, data, "32768", ""},
			{http.MethodHead, http.Header{"Range": {"bytes=-1"}}, 200, "", "32768", ""},
			{http.MethodGet, http.Header{"Range": {"bytes=1000-9999"}}, 206, data[1000:10000], "9000", "bytes 1000-9999/32768"},
			{http.MethodGet, http.Header{"If-None-Match": {tag}}, 304, "", "", ""},
			{http.MethodHead, http.Header{"If-None-Match": {"*"}}, 304, "", "", ""},
			{http.MethodGet, http.Header{"Range": {"bytes=99999-"}}, 416, "", "0", "bytes */32768"},
		} {
			group.Go(func() {
				if tc.headers == nil {
					tc.headers = make(http.Header)
				}
				tc.headers.Set("Accept-Encoding", "gzip, zstd")
				response := requestDownload(handler, tc.method, tc.headers)
				h := response.Header()
				if response.Code != tc.status || response.Body.String() != tc.body || h.Get("ETag") != tag || h.Get("Content-Encoding") != "" ||
					h.Get("Content-Length") != tc.length || h.Get("Content-Range") != tc.contentRange {
					t.Errorf("%s want %d, got %d size=%d headers=%v", tc.method, tc.status, response.Code, response.Body.Len(), h)
				}
			})
		}
	}
	group.Wait()
}
