package api

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/relaytransport"
	"pgregory.net/rapid"
)

// Covers commits: 1676f4588, 5179c6399, fd6f95525, f493b5945, b43871516
// Bug classes:
// - needs-you-snooze-and-flexturn-parsing
// - api-spki-resumption-origin-confinement-and-response-caps
// - api-push-grant-https-and-redirect-policy
// - api-error-credential-redaction-and-utf8-truncation
// - api-multipart-header-sanitization
// - api-telemetry-sse-buffer-cap
// - api-error-pairing-vs-unauthenticated-disjointness
// - api-error-conflict-and-impl-detail-suppression
// - api-client-same-origin-auth-and-redirect-policy

func TestProperty_NeedsYouSnoozeAndFlexTurnParsing_1676f4588(t *testing.T) {
	t.Parallel()
	nyLoc, err := time.LoadLocation("America/New_York")
	if err != nil {
		nyLoc = time.FixedZone("EST", -5*3600)
	}
	shLoc, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		shLoc = time.FixedZone("CST", 8*3600)
	}
	locs := []*time.Location{time.UTC, nyLoc, shLoc, time.FixedZone("PLUS530", 5*3600+1800)}

	rapid.Check(t, func(t *rapid.T) {
		loc := rapid.SampledFrom(locs).Draw(t, "loc")
		preset := rapid.SampledFrom([]string{SnoozePreset1h, SnoozePresetLaterToday, SnoozePresetTomorrow, "", "unknown"}).Draw(t, "preset")

		// Include DST transition dates (March & November in America/New_York) plus arbitrary dates.
		var now time.Time
		if rapid.Bool().Draw(t, "dstEdge") {
			month := rapid.SampledFrom([]time.Month{time.March, time.November}).Draw(t, "dstMonth")
			day := rapid.IntRange(1, 15).Draw(t, "dstDay")
			hour := rapid.IntRange(0, 23).Draw(t, "dstHour")
			now = time.Date(2026, month, day, hour, 30, 0, 0, loc)
		} else {
			unixSec := rapid.Int64Range(1_700_000_000, 1_900_000_000).Draw(t, "unixSec")
			now = time.Unix(unixSec, 0).In(loc)
		}

		until := ComputeSnoozeUntil(preset, now)
		if !until.After(now) {
			t.Fatalf("ComputeSnoozeUntil(%q, %v) = %v is not strictly after now", preset, now, until)
		}
		if preset == SnoozePresetTomorrow {
			nextDay := now.AddDate(0, 0, 1)
			want9AM := time.Date(nextDay.Year(), nextDay.Month(), nextDay.Day(), 9, 0, 0, 0, loc)
			if want9AM.After(now) {
				if !until.Equal(want9AM) {
					t.Fatalf("tomorrow snooze=%v, want 9am %v", until, want9AM)
				}
			} else if !until.Equal(now.Add(24 * time.Hour)) {
				t.Fatalf("tomorrow snooze fallback=%v, want +24h", until)
			}
		}

		// FlexTurn accepts integer, quoted string, and null; rejects malformed JSON tokens.
		n := rapid.IntRange(-10000, 100000).Draw(t, "turnInt")
		var ftInt FlexTurn
		if err := json.Unmarshal([]byte(strconv.Itoa(n)), &ftInt); err != nil {
			t.Fatalf("FlexTurn.UnmarshalJSON(%d) failed: %v", n, err)
		}
		if got, ok := ftInt.Int(); !ok || got != n {
			t.Fatalf("FlexTurn(%d).Int() = (%d, %v), want (%d, true)", n, got, ok, n)
		}

		s := rapid.StringMatching(`[A-Za-z0-9_-]{0,16}`).Draw(t, "turnStr")
		quoted, _ := json.Marshal(s)
		var ftStr FlexTurn
		if err := json.Unmarshal(quoted, &ftStr); err != nil || string(ftStr) != s {
			t.Fatalf("FlexTurn.UnmarshalJSON(%s) = (%q, %v), want %q", string(quoted), ftStr, err, s)
		}

		var ftNull FlexTurn = "prev"
		if err := json.Unmarshal([]byte("null"), &ftNull); err != nil || ftNull != "" {
			t.Fatalf("FlexTurn.UnmarshalJSON(null) = (%q, %v), want empty", ftNull, err)
		}

		badTok := rapid.SampledFrom([]string{"true", "false", "{}", "[]", `{"a":1}`}).Draw(t, "badTok")
		var ftBad FlexTurn
		if err := json.Unmarshal([]byte(badTok), &ftBad); err == nil {
			t.Fatalf("FlexTurn.UnmarshalJSON(%s) unexpectedly succeeded", badTok)
		}
	})
}

func TestProperty_SPKIConnectionEndpointPolicyAndResolveURL_5179c6399(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		spki := rapid.SliceOfN(rapid.Byte(), 1, 96).Draw(t, "spki")
		sum := sha256.Sum256(spki)
		fp := base64.RawURLEncoding.EncodeToString(sum[:])

		verifyConn := VerifySPKIConnection(fp)
		goodCert := &x509.Certificate{RawSubjectPublicKeyInfo: spki}
		if err := verifyConn(tls.ConnectionState{PeerCertificates: []*x509.Certificate{goodCert}}); err != nil {
			t.Fatalf("VerifySPKIConnection rejected matching cert: %v", err)
		}
		if err := verifyConn(tls.ConnectionState{}); !errors.Is(err, ErrTLSFingerprintMismatch) {
			t.Fatalf("VerifySPKIConnection accepted empty PeerCertificates: %v", err)
		}
		wrongCert := &x509.Certificate{RawSubjectPublicKeyInfo: append([]byte{0x42}, spki...)}
		if err := verifyConn(tls.ConnectionState{PeerCertificates: []*x509.Certificate{wrongCert}}); !errors.Is(err, ErrTLSFingerprintMismatch) {
			t.Fatalf("VerifySPKIConnection accepted mismatched cert: %v", err)
		}
		// Invalid expected fingerprint always fails closed.
		if err := VerifySPKIConnection("not-valid-fp")(tls.ConnectionState{PeerCertificates: []*x509.Certificate{goodCert}}); !errors.Is(err, ErrTLSFingerprintMismatch) {
			t.Fatalf("VerifySPKIConnection with invalid expected FP did not fail closed")
		}

		// validateEndpointPolicy rejects control/whitespace, userinfo, query/fragment, missing host, and disallowed HTTP.
		allowHTTP := rapid.Bool().Draw(t, "allowHTTP")
		badEndpoint := rapid.SampledFrom([]string{
			"https://user:pass@example.com",
			"https:///no-host",
			"https://example.com?q=1",
			"https://example.com#frag",
			"https://example.com/a\nb",
			"https://example.com/a b",
			"https://example.com/a\x00b",
			"ftp://example.com",
			"javascript:alert(1)",
		}).Draw(t, "badEndpoint")
		if err := validateEndpointPolicy(badEndpoint, allowHTTP); err == nil {
			t.Fatalf("validateEndpointPolicy(%q, %v) succeeded unexpectedly", badEndpoint, allowHTTP)
		}
		httpErr := validateEndpointPolicy("http://example.com:8080", allowHTTP)
		if allowHTTP && httpErr != nil {
			t.Fatalf("validateEndpointPolicy allowed HTTP failed: %v", httpErr)
		}
		if !allowHTTP && !errors.Is(httpErr, ErrPlainHTTPDisallowed) {
			t.Fatalf("validateEndpointPolicy disallowed HTTP returned %v, want ErrPlainHTTPDisallowed", httpErr)
		}

		// resolveRequestURL rejects relative paths, //host, /\host, control bytes, and origin escapes.
		client, err := NewClient(ClientConfig{BaseURL: "https://host.example.com:8443"})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		badPath := rapid.SampledFrom([]string{
			"",
			"v0/rooms",
			"//evil.example.com/v0/rooms",
			"/\\evil.example.com/v0/rooms",
			"/v0/rooms\r\nX-Injected: 1",
			"/v0/rooms\x00x",
			"@evil.example.com/v0",
		}).Draw(t, "badPath")
		if _, err := client.resolveRequestURL(badPath); err == nil {
			t.Fatalf("resolveRequestURL accepted unsafe path %q", badPath)
		}
		goodSeg := rapid.StringMatching(`[a-z0-9_-]{1,16}`).Draw(t, "goodSeg")
		if resolved, err := client.resolveRequestURL("/v0/" + goodSeg); err != nil || !strings.HasPrefix(resolved, "https://host.example.com:8443/v0/") {
			t.Fatalf("resolveRequestURL valid path failed: %q err=%v", resolved, err)
		}
	})

	// Explicit response size cap test: DoJSONWithHeaders fails explicitly when body > maxJSONResponseBytes.
	oversizedServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		chunk := bytes.Repeat([]byte(" "), 64*1024)
		for written := int64(0); written <= maxJSONResponseBytes+64*1024; written += int64(len(chunk)) {
			_, _ = w.Write(chunk)
		}
	}))
	defer oversizedServer.Close()
	cli, err := NewClient(ClientConfig{BaseURL: oversizedServer.URL, AllowPlainHTTP: true})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	var dst map[string]any
	if err := cli.DoJSON(context.Background(), http.MethodGet, "/oversized", nil, &dst); err == nil || !strings.Contains(err.Error(), "exceeds maximum allowed size") {
		t.Fatalf("expected oversized response error, got %v", err)
	}
}

func TestProperty_PushGrantHTTPSAndRedirectPolicy_5179c6399(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		// isLoopbackServiceURL classification.
		loopURL := rapid.SampledFrom([]string{
			"http://127.0.0.1:8090",
			"http://localhost:8090",
			"http://[::1]:8090",
			"https://127.0.0.1:8443",
		}).Draw(t, "loopURL")
		if !isLoopbackServiceURL(loopURL) {
			t.Fatalf("expected loopback URL %q to be recognized", loopURL)
		}
		remoteURL := rapid.SampledFrom([]string{
			"http://relay.example.com",
			"http://10.0.0.5:8090",
			"http://192.168.1.10:8090",
			"http://8.8.8.8:8090",
		}).Draw(t, "remoteURL")
		if isLoopbackServiceURL(remoteURL) {
			t.Fatalf("remote URL %q wrongly treated as loopback", remoteURL)
		}

		// Plain HTTP to remote host ALWAYS fails even with custom httpClient.
		if _, err := RequestPushGrant(context.Background(), http.DefaultClient, remoteURL, "ExponentPushToken[abcdefgh]", strings.Repeat("a", 32), "en"); !errors.Is(err, ErrPlainHTTPDisallowed) {
			t.Fatalf("RequestPushGrant remote HTTP returned %v, want ErrPlainHTTPDisallowed", err)
		}
		// Plain HTTP to loopback WITHOUT custom httpClient ALWAYS fails.
		if _, err := RequestPushGrant(context.Background(), nil, "http://127.0.0.1:1", "ExponentPushToken[abcdefgh]", strings.Repeat("a", 32), "en"); !errors.Is(err, ErrPlainHTTPDisallowed) {
			t.Fatalf("RequestPushGrant loopback HTTP with nil client returned %v, want ErrPlainHTTPDisallowed", err)
		}
	})

	// Never follows redirects and rejects responses > 64 KiB.
	var mode string
	var extraBytes int
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if mode == "redirect" {
			http.Redirect(w, r, "/other", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(bytes.Repeat([]byte(" "), 64*1024+extraBytes))
	}))
	defer ts.Close()

	mode = "redirect"
	if _, err := RequestPushGrant(context.Background(), ts.Client(), ts.URL, "ExponentPushToken[abcdefgh]", strings.Repeat("a", 32), "en"); err == nil {
		t.Fatalf("RequestPushGrant unexpectedly followed redirect")
	}

	mode = "oversized"
	rapid.Check(t, func(t *rapid.T) {
		extraBytes = rapid.IntRange(1, 2048).Draw(t, "extraBytes")
		if _, err := RequestPushGrant(context.Background(), ts.Client(), ts.URL, "ExponentPushToken[abcdefgh]", strings.Repeat("a", 32), "en"); err == nil {
			t.Fatalf("RequestPushGrant accepted response > 64 KiB (+%d bytes)", extraBytes)
		}
	})
}

func TestProperty_ErrorCredentialRedactionAndUTF8Truncation_5179c6399(t *testing.T) {
	t.Parallel()
	secretGen := rapid.StringMatching(`[A-Za-z0-9_-]{12,28}`)
	paramNames := []string{"token", "access_token", "api_key", "apikey", "password", "secret", "code"}

	rapid.Check(t, func(t *rapid.T) {
		bearerSec := secretGen.Draw(t, "bearerSec")
		cookieSec := secretGen.Draw(t, "cookieSec")
		compSec := "lmc_" + secretGen.Draw(t, "compSec")
		urlPass := secretGen.Draw(t, "urlPass")
		paramName := rapid.SampledFrom(paramNames).Draw(t, "paramName")
		paramSec := secretGen.Draw(t, "paramSec")

		raw := fmt.Sprintf("failed auth Bearer %s cookie teamhub_session=%s; key %s url https://alice:%s@host.local/p?%s=%s&ok=1",
			bearerSec, cookieSec, compSec, urlPass, paramName, paramSec)

		redacted := redactSensitiveErrorText(raw)
		for name, sec := range map[string]string{
			"bearer":    bearerSec,
			"cookie":    cookieSec,
			"companion": compSec,
			"urlPass":   urlPass,
			"param":     paramSec,
		} {
			if strings.Contains(redacted, sec) {
				t.Fatalf("redactSensitiveErrorText leaked %s secret %q in %q", name, sec, redacted)
			}
		}

		detail := PresentErrorDetail(&APIError{StatusCode: http.StatusBadRequest, Code: "BAD_REQUEST", Message: raw})
		for _, sec := range []string{bearerSec, cookieSec, compSec, urlPass, paramSec} {
			if strings.Contains(detail, sec) {
				t.Fatalf("PresentErrorDetail leaked secret %q in %q", sec, detail)
			}
		}

		// parseAPIError truncates raw multi-byte UTF-8 bodies to <= 240 valid runes.
		unit := rapid.SampledFrom([]string{"\u4e2d\u6587", "\U0001F680", "err "}).Draw(t, "unit")
		count := rapid.IntRange(1, 350).Draw(t, "count")
		longBody := []byte(strings.Repeat(unit, count))
		apiErr := parseAPIError(http.StatusBadGateway, longBody)
		if !utf8.ValidString(apiErr.Message) {
			t.Fatalf("parseAPIError split UTF-8 rune: %q", apiErr.Message)
		}
		if utf8.RuneCountInString(apiErr.Message) > 240 {
			t.Fatalf("parseAPIError message exceeded 240 runes: %d", utf8.RuneCountInString(apiErr.Message))
		}
	})
}

func TestProperty_MultipartHeaderSanitization_5179c6399(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		raw := rapid.OneOf(
			rapid.String(),
			rapid.Custom(func(t *rapid.T) string {
				parts := rapid.SliceOfN(rapid.SampledFrom([]string{"a", "\r", "\n", "\x00", `"`, `\`, "\u4e2d", "image/png", "; filename="}), 0, 12).Draw(t, "parts")
				return strings.Join(parts, "")
			}),
		).Draw(t, "raw")

		out := sanitizeMultipartHeaderValue(raw)
		if strings.ContainsAny(out, "\r\n\x00\"\\") {
			t.Fatalf("sanitizeMultipartHeaderValue(%q) left forbidden char in %q", raw, out)
		}
		if again := sanitizeMultipartHeaderValue(out); again != out {
			t.Fatalf("sanitizeMultipartHeaderValue not idempotent: %q -> %q", out, again)
		}
	})
}

func TestProperty_TelemetrySSEBufferCap_5179c6399(t *testing.T) {
	t.Parallel()
	var streamBody string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, streamBody)
	}))
	defer ts.Close()

	cli, err := NewClient(ClientConfig{BaseURL: ts.URL, AllowPlainHTTP: true})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	// 1. Multiple valid telemetry events flush and reset the byte counter cleanly.
	rapid.Check(t, func(t *rapid.T) {
		nEvents := rapid.IntRange(1, 8).Draw(t, "nEvents")
		var b strings.Builder
		for i := 0; i < nEvents; i++ {
			padLen := rapid.IntRange(0, 256).Draw(t, fmt.Sprintf("pad_%d", i))
			fmt.Fprintf(&b, "event: telemetry\ndata: {\"computer_id\":\"c%d\",\"display_name\":%q,\"online\":true}\n\n", i, strings.Repeat("a", padLen))
		}
		streamBody = b.String()
		got := 0
		if err := cli.StreamLocalComputerSystemTelemetry(context.Background(), "t1", "c1", func(_ SystemTelemetryView) bool {
			got++
			return true
		}); err != nil {
			t.Fatalf("valid SSE stream failed: %v", err)
		}
		if got != nEvents {
			t.Fatalf("received %d telemetry events, want %d", got, nEvents)
		}
	})

	// 2. Single event whose accumulated data lines exceed 2 MiB fails before JSON decoding.
	for _, lineBytes := range []int{64 * 1024, 128 * 1024, 256 * 1024} {
		// Build enough lines to exceed 2 MiB + 1 without exceeding scanner's 1 MiB single-line token cap.
		linesNeeded := (2<<20)/lineBytes + 2
		line := "data: " + strings.Repeat("x", lineBytes) + "\n"
		streamBody = "event: telemetry\n" + strings.Repeat(line, linesNeeded) + "\n"
		callbacks := 0
		err := cli.StreamLocalComputerSystemTelemetry(context.Background(), "t1", "c1", func(_ SystemTelemetryView) bool {
			callbacks++
			return true
		})
		if err == nil {
			t.Fatalf("expected error for SSE event > 2 MiB (lineBytes=%d lines=%d)", lineBytes, linesNeeded)
		}
		if callbacks != 0 {
			t.Fatalf("oversized SSE event invoked callback %d times", callbacks)
		}
	}
}

func TestProperty_APIErrorPairingVsUnauthenticatedDisjointness_fd6f95525(t *testing.T) {
	t.Parallel()
	var nilErr *APIError
	if nilErr.IsPairingError() || nilErr.IsUnauthenticated() {
		t.Fatalf("nil *APIError must return false for both IsPairingError and IsUnauthenticated")
	}

	codes := []string{
		"", "UNAUTHORIZED", "HTTP 401", "UNAUTHENTICATED", "SESSION_EXPIRED",
		"DEVICE_REVOKED", "INVALID_TOKEN", "INVALID_CODE", "INVALID_PIN",
		"INVALID_PAIRING_SECRET", "PAIRING_CLOSED", "PAIRING_LOCKED",
		"PAIRING_EXPIRED", "SESSION_UNAVAILABLE", "CONFLICT", "OTHER",
	}
	msgs := []string{
		"", "invalid pairing code", "Invalid PIN provided", "wrong pin",
		"incorrect pin", "pairing code expired", "token expired", "unauthorized",
	}
	statuses := []int{200, 400, 401, 403, 404, 409, 429, 500}

	rapid.Check(t, func(t *rapid.T) {
		code := rapid.SampledFrom(codes).Draw(t, "code")
		if rapid.Bool().Draw(t, "lowerCode") {
			code = strings.ToLower(code)
		}
		if rapid.Bool().Draw(t, "padCode") {
			code = "  " + code + "  "
		}
		msg := rapid.SampledFrom(msgs).Draw(t, "msg")
		status := rapid.SampledFrom(statuses).Draw(t, "status")

		apiErr := &APIError{StatusCode: status, Code: code, Message: msg}
		isPair := apiErr.IsPairingError()
		isUnauth := apiErr.IsUnauthenticated()
		if isPair && isUnauth {
			t.Fatalf("APIError%+v classified as BOTH pairing and unauthenticated", apiErr)
		}
	})
}

type fakeTimeoutNetError struct{ timeout bool }

func (e fakeTimeoutNetError) Error() string   { return "synthetic net error" }
func (e fakeTimeoutNetError) Timeout() bool   { return e.timeout }
func (e fakeTimeoutNetError) Temporary() bool { return false }

func TestProperty_ErrorConflictAndImplDetailSuppression_f493b5945(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		kind := rapid.IntRange(0, 9).Draw(t, "errKind")
		var base error
		switch kind {
		case 0:
			var dst any
			base = json.Unmarshal([]byte("{bad"), &dst)
		case 1:
			var n int
			base = json.Unmarshal([]byte(`"not-an-int"`), &n)
		case 2:
			base = &os.PathError{Op: "open", Path: "/private/var/secret.db", Err: os.ErrNotExist}
		case 3:
			base = fakeTimeoutNetError{timeout: rapid.Bool().Draw(t, "netTimeout")}
		case 4:
			base = ErrTLSFingerprintMismatch
		case 5:
			base = ErrPlainHTTPDisallowed
		case 6:
			base = context.DeadlineExceeded
		case 7:
			base = relaytransport.ErrHandshake
		case 8:
			conflictCode := rapid.SampledFrom([]string{"CONFLICT", "conflict", "  REVISION_CONFLICT ", "Stale_Revision", ""}).Draw(t, "conflictCode")
			status := http.StatusConflict
			if conflictCode != "" && rapid.Bool().Draw(t, "altStatus") {
				status = http.StatusPreconditionFailed
			}
			base = &APIError{StatusCode: status, Code: conflictCode, Message: "version mismatch internal detail"}
		default:
			base = &APIError{StatusCode: http.StatusUnauthorized, Code: "SESSION_EXPIRED", Message: "raw jwt rejected"}
		}

		// Wrap in 0..3 fmt.Errorf layers.
		depth := rapid.IntRange(0, 3).Draw(t, "wrapDepth")
		wrapped := base
		for i := 0; i < depth; i++ {
			wrapped = fmt.Errorf("outer %d: %w", i, wrapped)
		}

		if detail := PresentErrorDetail(wrapped); detail != "" {
			t.Fatalf("PresentErrorDetail(%T) leaked detail %q for suppressed error class %d", wrapped, detail, kind)
		}
		if presented := PresentError(wrapped); strings.TrimSpace(presented) == "" {
			t.Fatalf("PresentError returned empty string for non-nil error %v", wrapped)
		}
	})
}

type captureRoundTripper struct {
	lastAuth   string
	lastCookie string
}

func (c *captureRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	c.lastAuth = req.Header.Get("Authorization")
	c.lastCookie = req.Header.Get("Cookie")
	return &http.Response{
		StatusCode: http.StatusOK,
		Body:       io.NopCloser(strings.NewReader("ok")),
		Header:     make(http.Header),
	}, nil
}

func TestProperty_ClientSameOriginAuthAndRedirectPolicy_b43871516(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		// 1. canonicalOrigin and sameOriginURL treat default vs explicit :80/:443 ports and case equivalently.
		isHTTPS := rapid.Bool().Draw(t, "isHTTPS")
		scheme := "http"
		defPort := "80"
		if isHTTPS {
			scheme = "https"
			defPort = "443"
		}
		host := rapid.StringMatching(`[a-z][a-z0-9-]{1,10}\.example\.com`).Draw(t, "host")
		base := scheme + "://" + host
		equivURL, _ := url.Parse(strings.ToUpper(scheme) + "://" + strings.ToUpper(host) + ":" + defPort + "/v0/test")
		if !sameOriginURL(equivURL, base) {
			t.Fatalf("sameOriginURL failed for equivalent default port %q vs %q", equivURL, base)
		}
		diffPortURL, _ := url.Parse(scheme + "://" + host + ":8443/v0/test")
		if sameOriginURL(diffPortURL, base) {
			t.Fatalf("sameOriginURL matched different port %q vs %q", diffPortURL, base)
		}
		otherHostURL, _ := url.Parse(scheme + "://evil.example.com/v0/test")
		if sameOriginURL(otherHostURL, base) {
			t.Fatalf("sameOriginURL matched different host %q vs %q", otherHostURL, base)
		}

		// 2. authRoundTripper injects auth ONLY on same-origin and strips Authorization/Cookie on cross-origin.
		mode := rapid.SampledFrom([]AuthMode{AuthModeCompanion, AuthModeDirect}).Draw(t, "authMode")
		allowPlain := rapid.Bool().Draw(t, "allowPlain")
		baseURL := "https://app.example.com"
		if allowPlain && rapid.Bool().Draw(t, "useHTTPBase") {
			baseURL = "http://app.example.com"
		}
		cli, err := NewClient(ClientConfig{
			BaseURL:        baseURL,
			Mode:           mode,
			Token:          "secret-tok-12345678",
			AllowPlainHTTP: allowPlain,
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		capRT := &captureRoundTripper{}
		art := &authRoundTripper{client: cli, base: capRT}

		// Cross-origin request MUST strip pre-attached Authorization and Cookie.
		crossReq, _ := http.NewRequest(http.MethodGet, "https://attacker.example.org/steal", nil)
		crossReq.Header.Set("Authorization", "Bearer pre-existing")
		crossReq.Header.Set("Cookie", "teamhub_session=pre-existing")
		resp, err := art.RoundTrip(crossReq)
		if err != nil {
			t.Fatalf("cross-origin https RoundTrip err: %v", err)
		}
		_ = resp.Body.Close()
		if capRT.lastAuth != "" || capRT.lastCookie != "" {
			t.Fatalf("authRoundTripper leaked credentials cross-origin: auth=%q cookie=%q", capRT.lastAuth, capRT.lastCookie)
		}

		// Plain HTTP blocked when !allowPlain.
		if !allowPlain {
			httpReq, _ := http.NewRequest(http.MethodGet, "http://app.example.com/x", nil)
			if _, err := art.RoundTrip(httpReq); !errors.Is(err, ErrPlainHTTPDisallowed) {
				t.Fatalf("expected ErrPlainHTTPDisallowed, got %v", err)
			}
		}

		// 3. AuthenticatedHTTPClient blocks cross-origin redirects, HTTPS->HTTP downgrades, and >=5 hops.
		authClient := cli.AuthenticatedHTTPClient()
		prevHTTPS, _ := http.NewRequest(http.MethodGet, "https://app.example.com/a", nil)
		downgradeReq, _ := http.NewRequest(http.MethodGet, "http://app.example.com/b", nil)
		if err := authClient.CheckRedirect(downgradeReq, []*http.Request{prevHTTPS}); err == nil {
			t.Fatalf("AuthenticatedHTTPClient allowed HTTPS->HTTP downgrade redirect")
		}
		crossRedir, _ := http.NewRequest(http.MethodGet, "https://other.example.com/b", nil)
		if err := authClient.CheckRedirect(crossRedir, []*http.Request{prevHTTPS}); err == nil {
			t.Fatalf("AuthenticatedHTTPClient allowed cross-origin redirect")
		}
		hops := rapid.IntRange(5, 10).Draw(t, "hops")
		via := make([]*http.Request, hops)
		for i := range via {
			via[i] = prevHTTPS
		}
		sameNext, _ := http.NewRequest(http.MethodGet, "https://app.example.com/next", nil)
		if err := authClient.CheckRedirect(sameNext, via); err == nil {
			t.Fatalf("AuthenticatedHTTPClient allowed %d (>=5) redirect hops", hops)
		}
	})
}
