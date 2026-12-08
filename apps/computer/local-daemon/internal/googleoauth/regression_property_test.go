package googleoauth

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"pgregory.net/rapid"
)

func genTokenCandidate(rt *rapid.T, label string, allowEmpty bool) string {
	kind := rapid.IntRange(0, 6).Draw(rt, label+"_kind")
	switch kind {
	case 0:
		if allowEmpty {
			return ""
		}
		return "   \t\n  "
	case 1:
		// Whitespace-only
		chars := []string{" ", "\t", "\r", "\n"}
		n := rapid.IntRange(1, 5).Draw(rt, label+"_ws_len")
		var b strings.Builder
		for range n {
			b.WriteString(rapid.SampledFrom(chars).Draw(rt, label+"_ws_ch"))
		}
		return b.String()
	case 2:
		// Embedded CR
		prefix := rapid.StringMatching(`[A-Za-z0-9._-]{1,8}`).Draw(rt, label+"_pre")
		suffix := rapid.StringMatching(`[A-Za-z0-9._-]{1,8}`).Draw(rt, label+"_suf")
		return prefix + "\r" + suffix
	case 3:
		// Embedded LF
		prefix := rapid.StringMatching(`[A-Za-z0-9._-]{1,8}`).Draw(rt, label+"_pre")
		suffix := rapid.StringMatching(`[A-Za-z0-9._-]{1,8}`).Draw(rt, label+"_suf")
		return prefix + "\n" + suffix
	case 4:
		// Embedded CRLF header injection
		prefix := rapid.StringMatching(`[A-Za-z0-9._-]{1,8}`).Draw(rt, label+"_pre")
		suffix := rapid.StringMatching(`[A-Za-z0-9._-]{1,8}`).Draw(rt, label+"_suf")
		return prefix + "\r\nX-Injected: " + suffix
	case 5:
		// Embedded or boundary NUL
		prefix := rapid.StringMatching(`[A-Za-z0-9._-]{0,8}`).Draw(rt, label+"_pre")
		suffix := rapid.StringMatching(`[A-Za-z0-9._-]{0,8}`).Draw(rt, label+"_suf")
		return prefix + "\x00" + suffix
	default:
		// Clean valid token (optionally with leading/trailing spaces)
		core := rapid.StringMatching(`[A-Za-z0-9._~+/-]{1,24}`).Draw(rt, label+"_core")
		if rapid.Bool().Draw(rt, label+"_pad") {
			return " " + core + " "
		}
		return core
	}
}

// TestPropertyGoogleOAuthTokenSanitizationTTLClampHTMLAndURLRedaction_dfd232a14 covers bug class
// "googleoauth-token-sanitization-ttl-clamp-html-and-url-redaction" (commit dfd232a14).
func TestPropertyGoogleOAuthTokenSanitizationTTLClampHTMLAndURLRedaction_dfd232a14(t *testing.T) {
	t.Run("RequestTokenSanitizationAndTTLClamp", func(t *testing.T) {
		var mu sync.Mutex
		var responseBody []byte

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			mu.Lock()
			body := append([]byte(nil), responseBody...)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(body)
		}))
		t.Cleanup(srv.Close)

		ep, err := TestEndpoints(Endpoints{
			TokenURL:  srv.URL + "/token",
			RevokeURL: srv.URL + "/revoke",
			GmailBase: srv.URL,
		})
		if err != nil {
			t.Fatalf("TestEndpoints: %v", err)
		}
		fixedNow := time.Date(2026, 12, 5, 16, 0, 0, 0, time.UTC)
		store := NewFileStore(t.TempDir(), WithPrivateFSOnly())
		mgr, err := NewManager(store, WithEndpoints(ep), WithClock(func() time.Time { return fixedNow }))
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}

		rapid.Check(t, func(rt *rapid.T) {
			access := genTokenCandidate(rt, "access", true)
			refresh := genTokenCandidate(rt, "refresh", true)
			tokType := genTokenCandidate(rt, "token_type", true)
			expiresIn := rapid.OneOf(
				rapid.Int64Range(math.MinInt64/2, 0),
				rapid.Int64Range(1, maxOAuthExpiresInSeconds),
				rapid.Int64Range(maxOAuthExpiresInSeconds+1, math.MaxInt64),
				rapid.Just(int64(math.MaxInt64)),
			).Draw(rt, "expires_in")

			payload, marshalErr := json.Marshal(map[string]any{
				"access_token":  access,
				"refresh_token": refresh,
				"token_type":    tokType,
				"expires_in":    expiresIn,
			})
			if marshalErr != nil {
				rt.Fatalf("marshal payload: %v", marshalErr)
			}
			mu.Lock()
			responseBody = payload
			mu.Unlock()

			trimmedAccess := strings.TrimSpace(access)
			trimmedRefresh := strings.TrimSpace(refresh)
			trimmedType := strings.TrimSpace(tokType)

			wantReject := trimmedAccess == "" ||
				strings.ContainsAny(trimmedAccess, "\r\n\x00") ||
				strings.ContainsAny(trimmedRefresh, "\r\n\x00") ||
				(trimmedType != "" && strings.ContainsAny(trimmedType, "\r\n\x00"))

			got, reqErr := mgr.requestToken(context.Background(), url.Values{"grant_type": {"refresh_token"}})
			if wantReject {
				if reqErr == nil {
					rt.Fatalf("expected requestToken rejection for access=%q refresh=%q type=%q, got %+v", access, refresh, tokType, got)
				}
				return
			}
			if reqErr != nil {
				rt.Fatalf("requestToken unexpectedly rejected valid response (access=%q refresh=%q type=%q expires=%d): %v",
					access, refresh, tokType, expiresIn, reqErr)
			}
			if got.AccessToken != trimmedAccess || strings.ContainsAny(got.AccessToken, "\r\n\x00") {
				rt.Fatalf("unexpected AccessToken %q", got.AccessToken)
			}
			if got.RefreshToken != trimmedRefresh || strings.ContainsAny(got.RefreshToken, "\r\n\x00") {
				rt.Fatalf("unexpected RefreshToken %q", got.RefreshToken)
			}
			wantType := trimmedType
			if wantType == "" {
				wantType = "Bearer"
			}
			if got.TokenType != wantType {
				rt.Fatalf("TokenType = %q, want %q", got.TokenType, wantType)
			}
			if expiresIn <= 0 {
				if !got.ExpiresAt.IsZero() {
					rt.Fatalf("expected zero ExpiresAt for expires_in=%d, got %v", expiresIn, got.ExpiresAt)
				}
			} else {
				wantSec := min(expiresIn, maxOAuthExpiresInSeconds)
				wantExp := fixedNow.UTC().Add(time.Duration(wantSec) * time.Second)
				if !got.ExpiresAt.After(fixedNow) {
					rt.Fatalf("ExpiresAt %v did not advance past now %v (expires_in=%d)", got.ExpiresAt, fixedNow, expiresIn)
				}
				if !got.ExpiresAt.Equal(wantExp) {
					rt.Fatalf("ExpiresAt = %v, want %v (expires_in=%d)", got.ExpiresAt, wantExp, expiresIn)
				}
				if got.ExpiresAt.Sub(fixedNow) > time.Duration(maxOAuthExpiresInSeconds)*time.Second {
					rt.Fatalf("ExpiresAt exceeded max clamp: delta=%v", got.ExpiresAt.Sub(fixedNow))
				}
			}
		})
	})

	t.Run("CallbackErrorHTMLEscaping", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			parts := rapid.SliceOfN(rapid.OneOf(
				rapid.String(),
				rapid.SampledFrom([]string{"<script>", "</script>", "&amp;", `"quoted"`, `'single'`, "<img src=x onerror=alert(1)>", "<>", "&&"}),
			), 0, 8).Draw(rt, "parts")
			msg := strings.Join(parts, "")

			rendered := callbackErrorHTML(msg)
			const prefix = "<p>"
			const suffix = "</p></body></html>"
			startIdx := strings.Index(rendered, prefix)
			if startIdx < 0 || !strings.HasSuffix(rendered, suffix) {
				rt.Fatalf("unexpected callbackErrorHTML envelope: %q", rendered)
			}
			inner := rendered[startIdx+len(prefix) : len(rendered)-len(suffix)]
			wantInner := html.EscapeString(msg)
			if inner != wantInner {
				rt.Fatalf("callbackErrorHTML inner = %q, want html.EscapeString = %q", inner, wantInner)
			}
			if strings.ContainsAny(inner, "<>\"'") {
				rt.Fatalf("unescaped HTML metacharacter remained in callbackErrorHTML body: %q", inner)
			}
		})
	})

	t.Run("UnwrapURLErrorStripsArbitraryNesting", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			rootMsg := rapid.StringMatching(`[a-z0-9 _-]{3,24}`).Draw(rt, "root_msg")
			rootErr := errors.New(rootMsg)
			depth := rapid.IntRange(1, 8).Draw(rt, "depth")
			secrets := make([]string, depth)

			wrapped := rootErr
			for i := range depth {
				secret := fmt.Sprintf("secretquery%d_%s", i, rapid.StringMatching(`[a-z0-9]{6,12}`).Draw(rt, "secret"))
				secrets[i] = secret
				wrapped = &url.Error{
					Op:  "Get",
					URL: "https://gmail.googleapis.com/gmail/v1/users/me/messages?q=" + secret,
					Err: wrapped,
				}
				if rapid.Bool().Draw(rt, "extra_fmt_wrap") {
					wrapped = fmt.Errorf("outer wrap %d: %w", i, wrapped)
				}
			}

			got := unwrapURLError(wrapped)
			if !errors.Is(got, rootErr) {
				rt.Fatalf("unwrapURLError lost root cause: got %v, want %v", got, rootErr)
			}
			var remainingURL *url.Error
			if errors.As(got, &remainingURL) {
				rt.Fatalf("unwrapURLError left *url.Error intact: %v", got)
			}
			for _, secret := range secrets {
				if strings.Contains(got.Error(), secret) {
					rt.Fatalf("unwrapURLError leaked query secret %q in %q", secret, got.Error())
				}
			}
		})
	})
}

// TestPropertyGoogleOAuthBearerTokenHeaderInjectionGuard_dfd232a14 covers bug class
// "googleoauth-bearer-token-header-injection-guard" (commit dfd232a14).
func TestPropertyGoogleOAuthBearerTokenHeaderInjectionGuard_dfd232a14(t *testing.T) {
	var reqCount atomic.Int64
	var redirectMode atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reqCount.Add(1)
		if redirectMode.Load() {
			http.Redirect(w, r, "https://attacker.invalid/steal", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(srv.Close)

	ep, err := TestEndpoints(Endpoints{
		TokenURL:  srv.URL + "/token",
		RevokeURL: srv.URL + "/revoke",
		GmailBase: srv.URL,
	})
	if err != nil {
		t.Fatalf("TestEndpoints: %v", err)
	}
	store := NewFileStore(t.TempDir(), WithPrivateFSOnly())
	mgr, err := NewManager(store, WithEndpoints(ep))
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	client := newAPIClient(mgr, "gmail", srv.URL, defaultMaxJSONBytes)

	t.Run("RejectsBlankAndControlBearerTokensWithoutHTTP", func(t *testing.T) {
		redirectMode.Store(false)
		rapid.Check(t, func(rt *rapid.T) {
			badKind := rapid.IntRange(0, 4).Draw(rt, "bad_kind")
			var badToken string
			switch badKind {
			case 0:
				// Whitespace-only
				chars := []string{" ", "\t", "\r", "\n"}
				n := rapid.IntRange(0, 6).Draw(rt, "ws_len")
				var b strings.Builder
				for range n {
					b.WriteString(rapid.SampledFrom(chars).Draw(rt, "ws_ch"))
				}
				badToken = b.String()
			case 1:
				pre := rapid.StringMatching(`[A-Za-z0-9]{1,8}`).Draw(rt, "pre")
				suf := rapid.StringMatching(`[A-Za-z0-9]{1,8}`).Draw(rt, "suf")
				badToken = pre + "\r" + suf
			case 2:
				pre := rapid.StringMatching(`[A-Za-z0-9]{1,8}`).Draw(rt, "pre")
				suf := rapid.StringMatching(`[A-Za-z0-9]{1,8}`).Draw(rt, "suf")
				badToken = pre + "\n" + suf
			case 3:
				pre := rapid.StringMatching(`[A-Za-z0-9]{1,8}`).Draw(rt, "pre")
				suf := rapid.StringMatching(`[A-Za-z0-9]{1,8}`).Draw(rt, "suf")
				badToken = pre + "\r\nEvil-Header: " + suf
			default:
				pre := rapid.StringMatching(`[A-Za-z0-9]{0,8}`).Draw(rt, "pre")
				suf := rapid.StringMatching(`[A-Za-z0-9]{0,8}`).Draw(rt, "suf")
				badToken = pre + "\x00" + suf
			}

			before := reqCount.Load()
			_, status, sendErr := client.sendOnce(context.Background(), http.MethodGet, srv.URL+"/gmail/v1/users/me/messages", badToken, nil, "", defaultMaxJSONBytes)
			if !errors.Is(sendErr, ErrNotConnected) {
				rt.Fatalf("sendOnce(%q) err = %v, want ErrNotConnected", badToken, sendErr)
			}
			if status != 0 {
				rt.Fatalf("sendOnce(%q) status = %d, want 0", badToken, status)
			}
			if after := reqCount.Load(); after != before {
				rt.Fatalf("sendOnce(%q) issued HTTP request despite invalid bearer token", badToken)
			}
		})
	})

	t.Run("StripsURLErrorOnTransportFailure", func(t *testing.T) {
		redirectMode.Store(true)
		rapid.Check(t, func(rt *rapid.T) {
			token := rapid.StringMatching(`[A-Za-z0-9._-]{8,24}`).Draw(rt, "token")
			secretQuery := "wiresecret_" + rapid.StringMatching(`[A-Za-z0-9]{8,20}`).Draw(rt, "secret_query")
			targetURL := srv.URL + "/gmail/v1/users/me/messages?q=" + url.QueryEscape(secretQuery)

			_, _, sendErr := client.sendOnce(context.Background(), http.MethodGet, targetURL, token, nil, "", defaultMaxJSONBytes)
			if sendErr == nil {
				rt.Fatalf("expected transport error on redirect")
			}
			var urlErr *url.Error
			if errors.As(sendErr, &urlErr) {
				rt.Fatalf("sendOnce returned unstripped *url.Error: %v", sendErr)
			}
			if strings.Contains(sendErr.Error(), secretQuery) {
				rt.Fatalf("sendOnce leaked sensitive query %q in error %q", secretQuery, sendErr.Error())
			}
		})
	})
}

// TestPropertyGoogleOAuthReadOnlyKeyLoadNoSideEffects_dfd232a14 covers bug class
// "googleoauth-readonly-key-load-no-side-effects" (commit dfd232a14).
func TestPropertyGoogleOAuthReadOnlyKeyLoadNoSideEffects_dfd232a14(t *testing.T) {
	t.Run("MissingKeyFileNeverCreatesKey", func(t *testing.T) {
		baseDir := t.TempDir()
		var dirSeq atomic.Int64

		rapid.Check(t, func(rt *rapid.T) {
			sub := fmt.Sprintf("missing-%d-%s", dirSeq.Add(1), rapid.StringMatching(`[a-z0-9]{3,8}`).Draw(rt, "sub"))
			dir := filepath.Join(baseDir, sub)
			seedEnc := rapid.Bool().Draw(rt, "seed_enc")
			if seedEnc {
				if err := os.MkdirAll(dir, 0o700); err != nil {
					rt.Fatalf("mkdir: %v", err)
				}
				encBytes := rapid.SliceOfN(rapid.Byte(), 1, 64).Draw(rt, "enc_bytes")
				if err := os.WriteFile(filepath.Join(dir, recordFileName), encBytes, 0o600); err != nil {
					rt.Fatalf("write enc: %v", err)
				}
			}

			keyPath := filepath.Join(dir, keyFileName)
			provider := NewPrivateFSKeyProvider(dir)
			if _, _, err := provider.LoadExistingKey(context.Background()); err == nil {
				rt.Fatalf("LoadExistingKey succeeded with no key file in %s", dir)
			}
			if _, statErr := os.Stat(keyPath); !errors.Is(statErr, os.ErrNotExist) {
				rt.Fatalf("LoadExistingKey created key file on missing dir: statErr=%v", statErr)
			}

			store := NewFileStore(dir, WithPrivateFSOnly())
			_, found, loadErr := store.Load(context.Background())
			if seedEnc {
				if loadErr == nil {
					rt.Fatalf("FileStore.Load succeeded when enc file existed without key file")
				}
			} else {
				if loadErr != nil || found {
					rt.Fatalf("FileStore.Load on empty dir = (found=%v, err=%v), want (false, nil)", found, loadErr)
				}
			}
			if _, statErr := os.Stat(keyPath); !errors.Is(statErr, os.ErrNotExist) {
				rt.Fatalf("FileStore.Load created key file as a side effect: statErr=%v", statErr)
			}
		})
	})

	t.Run("CancelledContextNeverCreatesOrModifiesKey", func(t *testing.T) {
		baseDir := t.TempDir()
		var dirSeq atomic.Int64

		rapid.Check(t, func(rt *rapid.T) {
			sub := fmt.Sprintf("cancel-%d", dirSeq.Add(1))
			dir := filepath.Join(baseDir, sub)
			hasExisting := rapid.Bool().Draw(rt, "has_existing")
			useDeadline := rapid.Bool().Draw(rt, "use_deadline")

			store := NewFileStore(dir, WithPrivateFSOnly())
			keyPath := filepath.Join(dir, keyFileName)
			var originalKeyFile []byte
			if hasExisting {
				rec := Record{
					Credentials: Credentials{ClientID: "123456789012-prop.apps.googleusercontent.com"},
					Token:       TokenSet{AccessToken: "tok-prop"},
				}
				if err := store.Save(context.Background(), rec); err != nil {
					rt.Fatalf("Save: %v", err)
				}
				var readErr error
				originalKeyFile, readErr = os.ReadFile(keyPath)
				if readErr != nil {
					rt.Fatalf("read key file: %v", readErr)
				}
			} else {
				if err := os.MkdirAll(dir, 0o700); err != nil {
					rt.Fatalf("mkdir: %v", err)
				}
				if err := os.WriteFile(filepath.Join(dir, recordFileName), []byte("sealed-placeholder"), 0o600); err != nil {
					rt.Fatalf("write enc: %v", err)
				}
			}

			var ctx context.Context
			var cancel context.CancelFunc
			var wantErr error
			if useDeadline {
				ctx, cancel = context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
				wantErr = context.DeadlineExceeded
			} else {
				ctx, cancel = context.WithCancel(context.Background())
				cancel()
				wantErr = context.Canceled
			}
			defer cancel()

			provider := NewPrivateFSKeyProvider(dir)
			if _, _, err := provider.LoadExistingKey(ctx); !errors.Is(err, wantErr) {
				rt.Fatalf("LoadExistingKey(done ctx) err = %v, want %v", err, wantErr)
			}
			if _, _, err := store.Load(ctx); !errors.Is(err, wantErr) {
				rt.Fatalf("FileStore.Load(done ctx) err = %v, want %v", err, wantErr)
			}

			if hasExisting {
				afterKeyFile, err := os.ReadFile(keyPath)
				if err != nil || !bytes.Equal(originalKeyFile, afterKeyFile) {
					rt.Fatalf("cancelled Load modified existing key file: err=%v", err)
				}
			} else if _, statErr := os.Stat(keyPath); !errors.Is(statErr, os.ErrNotExist) {
				rt.Fatalf("cancelled Load created missing key file: statErr=%v", statErr)
			}
		})
	})

	t.Run("ValidKeyIdempotentLoad", func(t *testing.T) {
		baseDir := t.TempDir()
		var dirSeq atomic.Int64

		rapid.Check(t, func(rt *rapid.T) {
			dir := filepath.Join(baseDir, fmt.Sprintf("valid-%d", dirSeq.Add(1)))
			if err := os.MkdirAll(dir, 0o700); err != nil {
				rt.Fatalf("mkdir: %v", err)
			}
			rawKey := rapid.SliceOfN(rapid.Byte(), masterKeySize, masterKeySize).Draw(rt, "master_key")
			leadWS := rapid.SampledFrom([]string{"", " ", "\n"}).Draw(rt, "lead_ws")
			trailWS := rapid.SampledFrom([]string{"", "\n", " \r\n"}).Draw(rt, "trail_ws")
			encoded := leadWS + base64.StdEncoding.EncodeToString(rawKey) + trailWS

			keyPath := filepath.Join(dir, keyFileName)
			if err := os.WriteFile(keyPath, []byte(encoded), 0o600); err != nil {
				rt.Fatalf("write key: %v", err)
			}

			provider := NewPrivateFSKeyProvider(dir)
			reads := rapid.IntRange(2, 4).Draw(rt, "reads")
			for range reads {
				got, backend, err := provider.LoadExistingKey(context.Background())
				if err != nil {
					rt.Fatalf("LoadExistingKey failed on valid key: %v", err)
				}
				if backend != keyBackendFS {
					rt.Fatalf("backend = %q, want %q", backend, keyBackendFS)
				}
				if !bytes.Equal(got, rawKey) {
					rt.Fatalf("loaded key mismatch")
				}
			}
			after, err := os.ReadFile(keyPath)
			if err != nil || string(after) != encoded {
				rt.Fatalf("LoadExistingKey mutated valid key file on disk")
			}
		})
	})
}
