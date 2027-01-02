package api

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

func TestAttachmentDownloadSizeLimit(t *testing.T) {
	a := MessageAttachment{DocumentVersionID: "version", Available: true, SHA256: strings.Repeat("a", 64), SizeBytes: 512 << 20}
	if err := a.ValidateDownload(); err != nil {
		t.Fatalf("maximum size rejected: %v", err)
	}
	a.SizeBytes++
	if err := a.ValidateDownload(); !errors.Is(err, ErrInvalidAttachment) {
		t.Fatalf("oversized attachment returned %v", err)
	}
}

func TestAttachmentFilenameSpoofingAndLengthCap(t *testing.T) {
	base := MessageAttachment{
		DocumentVersionID: "version",
		Available:         true,
		SHA256:            strings.Repeat("a", 64),
		SizeBytes:         128,
	}
	for _, badName := range []string{
		"invoice\u202efdp.apk",
		"\u202afile.pdf",
		"\u202bfile.pdf",
		"\u202cfile.pdf",
		"\u202dfile.pdf",
		"\u2066file.pdf",
		"\u2067file.pdf",
		"\u2068file.pdf",
		"\u2069file.pdf",
		"\u200efile.pdf",
		"\u200ffile.pdf",
		"\u061cfile.pdf",
		strings.Repeat("a", 100*1024) + ".apk",
	} {
		bad := base
		bad.Filename = badName
		if err := bad.ValidateDownload(); !errors.Is(err, ErrInvalidAttachment) {
			t.Fatalf("expected ErrInvalidAttachment for unsafe filename (len=%d), got %v", len(badName), err)
		}
	}

	if got := SanitizeAttachmentFilename("invoice\u202efdp.apk"); got != "invoicefdp.apk" {
		t.Fatalf("SanitizeAttachmentFilename RLO = %q, want %q", got, "invoicefdp.apk")
	}
	if got := SanitizeAttachmentFilename("\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u200e\u200f\u061creport.pdf"); got != "report.pdf" {
		t.Fatalf("SanitizeAttachmentFilename bidi set = %q, want %q", got, "report.pdf")
	}
	huge := strings.Repeat("a", 100*1024) + ".apk"
	sanitized := SanitizeAttachmentFilename(huge)
	if len(sanitized) > MaxAttachmentFilenameBytes || !strings.HasSuffix(sanitized, ".apk") {
		t.Fatalf("SanitizeAttachmentFilename oversized len=%d suffix=%q", len(sanitized), sanitized[max(0, len(sanitized)-8):])
	}
	ok := base
	ok.Filename = sanitized
	if err := ok.ValidateDownload(); err != nil {
		t.Fatalf("sanitized filename failed ValidateDownload: %v", err)
	}

	// Degenerate alternating dot/whitespace inputs collapse cleanly to fallback or safe basename.
	for _, degenerate := range []string{". .", " . . ", ".." + strings.Repeat(" ", 300) + "..", "." + strings.Repeat(" ", 300) + "."} {
		if got := SanitizeAttachmentFilename(degenerate); got != "attachment" {
			t.Fatalf("SanitizeAttachmentFilename(%q) = %q, want %q", degenerate, got, "attachment")
		}
	}
	if got := SanitizeAttachmentFilename("." + strings.Repeat(" ", 300) + ".pdf"); got != "pdf" {
		t.Fatalf("SanitizeAttachmentFilename leading dot+spaces+.pdf = %q, want %q", got, "pdf")
	}
	if got := SanitizeAttachmentFilename("a" + strings.Repeat(" ", 300) + ".pdf"); got != "a.pdf" {
		t.Fatalf("SanitizeAttachmentFilename stem+spaces+.pdf = %q, want %q", got, "a.pdf")
	}
	combining := SanitizeAttachmentFilename("a" + strings.Repeat("\u0301", 100*1024) + ".apk")
	if len(combining) > MaxAttachmentFilenameBytes || !strings.HasSuffix(combining, ".apk") {
		t.Fatalf("combining mark filename len=%d suffix=%q", len(combining), combining[max(0, len(combining)-8):])
	}
	cjk := SanitizeAttachmentFilename(strings.Repeat("\u4e2d", 100) + ".pdf")
	if len(cjk) > MaxAttachmentFilenameBytes || !strings.HasSuffix(cjk, ".pdf") {
		t.Fatalf("cjk filename len=%d", len(cjk))
	}
}

type revokedAttachmentTransport struct{}

func (revokedAttachmentTransport) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, &relaytransport.CloseError{Code: relaytransport.CloseRefused, Reason: "PHONE_REMOVED"}
}

func TestOpenAttachmentPreservesPhoneRevocation(t *testing.T) {
	client, err := NewClient(ClientConfig{BaseURL: "https://example.test", Mode: AuthModeCompanion, Token: "fixture"})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	client.sseHTTP.Transport = revokedAttachmentTransport{}
	a := MessageAttachment{DocumentVersionID: "version", Available: true, SHA256: strings.Repeat("a", 64)}
	_, _, err = client.OpenAttachment(t.Context(), a, 0)
	if !errors.Is(err, ErrUnauthorized) || !relaytransport.IsPhoneRevokedError(err) {
		t.Fatalf("lost unauthorized or phone revocation classification: %v", err)
	}
}

func TestOpenAttachmentStrongRange(t *testing.T) {
	content := []byte("immutable attachment")
	a := MessageAttachment{
		DocumentVersionID: "v_1", Available: true, SizeBytes: int64(len(content)),
		SHA256: fmt.Sprintf("%x", sha256.Sum256(content)),
	}
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != "GET" || r.URL.RequestURI() != "/v0/document-versions/v_1/content" ||
			r.Header.Get("Accept-Encoding") != "identity" || r.Header.Get("Authorization") != "Bearer fixture" {
			t.Error("unexpected request or authentication")
		}
		etag := `"` + a.SHA256 + `"`
		if r.Header.Get("Range") != "bytes=4-" || r.Header.Get("If-Range") != etag {
			t.Error("missing strong conditional range")
		}
		w.Header().Set("ETag", etag)
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(content))
	}))
	defer srv.Close()
	client, err := NewClient(ClientConfig{BaseURL: srv.URL, Mode: AuthModeCompanion, Token: "fixture", AllowPlainHTTP: true})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	body, start, err := client.OpenAttachment(t.Context(), a, 4)
	if err != nil {
		t.Fatal(err)
	}
	defer body.Close()
	got, err := io.ReadAll(body)
	if err != nil || start != 4 || !bytes.Equal(got, content[4:]) {
		t.Fatalf("start=%d bytes=%d err=%v", start, len(got), err)
	}
	for _, id := range []string{"..", ".", "secret/../v", "%2e%2e", "a\\b", "v?key=secret", "v#abc", " v", "a\x00b"} {
		bad := a
		bad.DocumentVersionID = id
		if _, _, err := client.OpenAttachment(t.Context(), bad, 0); err != ErrInvalidAttachment {
			t.Errorf("bad identifier: %v", err)
		}
	}
	for _, hash := range []string{"", strings.ToUpper(a.SHA256), strings.Repeat("x", 64), a.SHA256[:63]} {
		bad := a
		bad.SHA256 = hash
		if _, _, err := client.OpenAttachment(t.Context(), bad, 0); err != ErrInvalidAttachment {
			t.Errorf("bad digest: %v", err)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("unsafe metadata reached TeamHub: %d calls", calls.Load())
	}
}

func TestAttachmentResponseRangeBounds(t *testing.T) {
	const etag = `"strong"`
	for _, tc := range []struct {
		name, cr, cl, tag string
		offset            int64
		ok                bool
	}{
		{"relay", "bytes 2-7/8", "6", etag, 2, true},
		{"missing validator", "bytes 2-7/8", "6", "", 2, true},
		{"unsolicited", "bytes 0-7/8", "8", etag, 0, false},
		{"wrong start", "bytes 3-7/8", "5", etag, 2, false},
		{"wrong end", "bytes 2-8/8", "7", etag, 2, false},
		{"wrong total", "bytes 2-7/9", "6", etag, 2, false},
		{"reversed", "bytes 2-1/8", "0", etag, 2, false},
		{"unknown", "bytes 2-7/*", "6", etag, 2, false},
		{"trailing junk", "bytes 2-7/8 extra", "6", etag, 2, false},
		{"missing length", "bytes 2-7/8", "", etag, 2, false},
		{"wrong length", "bytes 2-7/8", "7", etag, 2, false},
		{"weak tag", "bytes 2-7/8", "6", "W/" + etag, 2, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := http.Header{"Content-Range": {tc.cr}}
			if tc.cl != "" {
				h.Set("Content-Length", tc.cl)
			}
			if tc.tag != "" {
				h.Set("ETag", tc.tag)
			}
			resp := &http.Response{StatusCode: 206, Header: h, ContentLength: -1}
			start, err := attachmentResponseStart(resp, tc.offset, 8, etag)
			if tc.ok && (err != nil || start != tc.offset) || !tc.ok && err != ErrAttachmentIntegrity {
				t.Fatalf("start=%d err=%v", start, err)
			}
		})
	}
}
