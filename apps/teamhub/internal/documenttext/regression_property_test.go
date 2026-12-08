package documenttext

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/riverqueue/river/rivertype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"pgregory.net/rapid"
)

// Regression commits: 2c5213235
func TestPropertyNormalizerClientURLTokenAndRedirectHardening(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		// 1. Valid http/https non-opaque URLs with non-empty host and no userinfo/query/fragment succeed.
		scheme := rapid.SampledFrom([]string{"http", "https"}).Draw(t, "scheme")
		host := rapid.StringMatching(`[a-z0-9]{1,8}\.[a-z]{2,6}`).Draw(t, "host")
		port := rapid.SampledFrom([]string{"", ":80", ":4319", ":8443"}).Draw(t, "port")
		path := rapid.SampledFrom([]string{"", "/", "/api", "/api/v1/"}).Draw(t, "path")
		validURL := scheme + "://" + host + port + path
		validToken := rapid.StringMatching(`[A-Za-z0-9._-]{1,32}`).Draw(t, "validToken")

		callerChecked := false
		callerClient := &http.Client{
			Timeout: 7 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				callerChecked = true
				return nil
			},
		}
		client, err := NewNormalizerClient(validURL, validToken, callerClient)
		if err != nil {
			t.Fatalf("NewNormalizerClient(%q, %q) failed: %v", validURL, validToken, err)
		}
		if !strings.HasSuffix(client.endpoint, "/v0/document-normalizations") {
			t.Fatalf("unexpected endpoint %q", client.endpoint)
		}
		if err := client.httpClient.CheckRedirect(nil, nil); !errors.Is(err, http.ErrUseLastResponse) {
			t.Fatalf("client CheckRedirect = %v, want http.ErrUseLastResponse", err)
		}
		if callerChecked {
			t.Fatal("client CheckRedirect called caller redirect func")
		}
		if err := callerClient.CheckRedirect(nil, nil); err != nil || !callerChecked {
			t.Fatal("NewNormalizerClient mutated caller http.Client")
		}

		// Nil caller client also disables redirects.
		defaultClient, err := NewNormalizerClient(validURL, validToken, nil)
		if err != nil {
			t.Fatalf("NewNormalizerClient(nil client) failed: %v", err)
		}
		if err := defaultClient.httpClient.CheckRedirect(nil, nil); !errors.Is(err, http.ErrUseLastResponse) {
			t.Fatalf("default client CheckRedirect = %v, want http.ErrUseLastResponse", err)
		}

		// 2. Adversarial URLs (non-http(s), opaque, empty host, userinfo, query, fragment) are always rejected.
		badURL := rapid.OneOf(
			rapid.Just(""),
			rapid.Just("   "),
			rapid.Just("ftp://"+host),
			rapid.Just("file://"+host+"/etc/passwd"),
			rapid.Just("javascript:alert(1)"),
			rapid.Just("http:opaque.example"),
			rapid.Just("https:///no-host"),
			rapid.Just(scheme+"://user:pass@"+host),
			rapid.Just(scheme+"://user@"+host),
			rapid.Just(validURL+"?x="+rapid.StringMatching(`[a-z]{1,6}`).Draw(t, "q")),
			rapid.Just(validURL+"#"+rapid.StringMatching(`[a-z]{1,6}`).Draw(t, "f")),
		).Draw(t, "badURL")
		if _, err := NewNormalizerClient(badURL, validToken, nil); err == nil {
			t.Fatalf("NewNormalizerClient accepted invalid URL %q", badURL)
		}

		// 3. Adversarial tokens (empty, whitespace-padded, or control-char) are always rejected.
		badToken := rapid.OneOf(
			rapid.Just(""),
			rapid.Just("   "),
			rapid.Just(" "+validToken),
			rapid.Just(validToken+" "),
			rapid.Just("\t"+validToken),
			rapid.Custom(func(t *rapid.T) string {
				ctrl := rapid.SampledFrom([]rune{'\x00', '\r', '\n', '\t', '\x1b', '\x7f', '\u0085'}).Draw(t, "tokCtrl")
				return validToken + string(ctrl) + "tail"
			}),
		).Draw(t, "badToken")
		if _, err := NewNormalizerClient(validURL, badToken, nil); err == nil {
			t.Fatalf("NewNormalizerClient accepted invalid token %q", badToken)
		}

		// 4. sanitizeHeaderMetadata and readErrorCode always strip control chars and respect bounds.
		rawMeta := string(rapid.SliceOfN(rapid.Byte(), 0, 400).Draw(t, "rawMeta"))
		cleanMeta := sanitizeHeaderMetadata(rawMeta)
		if len(cleanMeta) > maxNormalizerHeaderMetadataLength {
			t.Fatalf("sanitizeHeaderMetadata len=%d > %d", len(cleanMeta), maxNormalizerHeaderMetadataLength)
		}
		for i := range len(cleanMeta) {
			if cleanMeta[i] < 0x20 || cleanMeta[i] == 0x7f {
				t.Fatalf("sanitizeHeaderMetadata retained control byte %#x in %q", cleanMeta[i], cleanMeta)
			}
		}

		rawCode := rapid.StringOfN(rapid.Rune(), 0, 260, -1).Draw(t, "rawCode")
		body, err := json.Marshal(map[string]any{"error": map[string]any{"code": rawCode}})
		if err != nil {
			t.Fatal(err)
		}
		cleanCode := readErrorCode(bytes.NewReader(body))
		if utf8.RuneCountInString(cleanCode) > maxNormalizerErrorCodeRunes {
			t.Fatalf("readErrorCode runes=%d > %d", utf8.RuneCountInString(cleanCode), maxNormalizerErrorCodeRunes)
		}
		if strings.ContainsFunc(cleanCode, unicode.IsControl) {
			t.Fatalf("readErrorCode retained control rune in %q", cleanCode)
		}
	})
}

// Regression commits: 2c5213235
func TestPropertyWorkerMarkdownSanitizationStatusAndTypedNil(t *testing.T) {
	t.Parallel()

	allowedStatuses := map[string]bool{
		StatusReady:       true,
		StatusTooLarge:    true,
		StatusNoText:      true,
		StatusUnsupported: true,
		StatusFailed:      true,
	}

	// Pre-allocate once so oversized markdown cap testing is instant.
	oversizedMarkdown := bytes.Repeat([]byte("m"), MaxNormalizedMarkdownBytes+1)

	rapid.Check(t, func(t *rapid.T) {
		// 1. sanitizeMarkdownForStorage always returns valid UTF-8 with zero NUL bytes,
		//    and preserves already-valid NUL-free UTF-8 inputs verbatim.
		rawBytes := rapid.SliceOfN(rapid.Byte(), 0, 256).Draw(t, "rawBytes")
		raw := string(rawBytes)
		clean := sanitizeMarkdownForStorage(raw)
		if !utf8.ValidString(clean) {
			t.Fatalf("sanitizeMarkdownForStorage produced invalid UTF-8: %x", []byte(clean))
		}
		if strings.IndexByte(clean, 0) >= 0 {
			t.Fatalf("sanitizeMarkdownForStorage retained NUL byte: %q", clean)
		}
		if utf8.ValidString(raw) && strings.IndexByte(raw, 0) < 0 && clean != raw {
			t.Fatalf("sanitizeMarkdownForStorage modified clean input: got %q want %q", clean, raw)
		}

		// 2. validDocumentTextStatus accepts ONLY the closed 5-value status set.
		status := rapid.OneOf(
			rapid.SampledFrom([]string{
				StatusReady, StatusTooLarge, StatusNoText, StatusUnsupported, StatusFailed,
				"", "READY", "pending", "unknown", "ready ", " ready", "ready\x00",
			}),
			rapid.StringMatching(`[a-zA-Z0-9_-]{0,20}`),
		).Draw(t, "status")
		if got := validDocumentTextStatus(status); got != allowedStatuses[status] {
			t.Fatalf("validDocumentTextStatus(%q) = %v, want %v", status, got, allowedStatuses[status])
		}

		// 3. NewWorker normalizes a typed-nil *NormalizerClient into a true nil interface so
		//    file_version syncs snooze cleanly instead of panicking.
		var typedNil *NormalizerClient
		docID := fmt.Sprintf("doc_%s", rapid.StringMatching(`[a-z0-9]{4,10}`).Draw(t, "docID"))
		queries := &fakeQueries{
			rows: 1,
			sources: map[string]store.GetCurrentDocumentTextSourceRow{
				docID: {TenantID: "tenant_1", SourceKind: "file_version", SourceID: "ver_1"},
			},
		}
		worker := NewWorker(queries, fakeDocuments{}, fakeObjects{}, typedNil, nil)
		if worker.normalizer != nil {
			t.Fatal("NewWorker failed to normalize typed-nil *NormalizerClient to nil")
		}
		workErr := worker.Work(context.Background(), syncJob(docID, 1))
		var snooze *rivertype.JobSnoozeError
		if !errors.As(workErr, &snooze) {
			t.Fatalf("Work(typed-nil normalizer) err = %v, want river.JobSnooze", workErr)
		}

		// 4. Native sync sanitizes arbitrary raw bytes (including NUL + invalid UTF-8) before upsert.
		nativeID := "native_" + docID
		nativeQueries := &fakeQueries{
			rows: 1,
			sources: map[string]store.GetCurrentDocumentTextSourceRow{
				nativeID: {TenantID: "tenant_1", SourceKind: "native_body", SourceID: "1"},
			},
		}
		nativeDocs := fakeDocuments{
			markdown: map[string][]byte{nativeID: rawBytes},
		}
		nativeWorker := NewWorker(nativeQueries, nativeDocs, nil, nil, nil)
		if err := nativeWorker.Work(context.Background(), syncJob(nativeID, 1)); err != nil {
			t.Fatalf("native Work failed: %v", err)
		}
		if len(nativeQueries.upserts) != 1 {
			t.Fatalf("native upserts = %d, want 1", len(nativeQueries.upserts))
		}
		upserted := nativeQueries.upserts[0]
		if upserted.Status != StatusReady || !utf8.ValidString(upserted.Markdown) ||
			strings.IndexByte(upserted.Markdown, 0) >= 0 ||
			!utf8.ValidString(upserted.SearchText) || strings.IndexByte(upserted.SearchText, 0) >= 0 {
			t.Fatalf("native upsert invalid: status=%q mdValid=%v searchValid=%v",
				upserted.Status, utf8.ValidString(upserted.Markdown), utf8.ValidString(upserted.SearchText))
		}
	})

	// Verify MaxNormalizedMarkdownBytes cap records StatusTooLarge.
	overQueries := &fakeQueries{
		rows: 1,
		sources: map[string]store.GetCurrentDocumentTextSourceRow{
			"doc_over": {TenantID: "tenant_1", SourceKind: "native_body", SourceID: "1"},
		},
	}
	overWorker := NewWorker(overQueries, fakeDocuments{
		markdown: map[string][]byte{"doc_over": oversizedMarkdown},
	}, nil, nil, nil)
	if err := overWorker.Work(context.Background(), syncJob("doc_over", 1)); err != nil {
		t.Fatalf("oversized Work failed: %v", err)
	}
	if len(overQueries.upserts) != 1 || overQueries.upserts[0].Status != StatusTooLarge {
		t.Fatalf("oversized upsert = %+v, want StatusTooLarge", overQueries.upserts)
	}
}
