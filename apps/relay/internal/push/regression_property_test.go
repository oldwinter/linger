package push

import (
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"

	"pgregory.net/rapid"
)

// Covers commits: 90caac2ec, 45584754d, dfd232a14
// Bug classes:
// - relay-live-activity-label-sanitization
// - relay-push-bounded-rate-table-eviction
// - relay-apns-config-validation-and-multiblock-pem
// - relay-fcm-config-validation-multiblock-pem-and-ttl-clamp
// - relay-push-nested-url-error-redaction-and-expo-token-check

func TestProperty_LiveActivityLabelSanitization_90caac2ec(t *testing.T) {
	bidiRunes := []rune{
		'\u061C', '\u200E', '\u200F',
		'\u202A', '\u202B', '\u202C', '\u202D', '\u202E',
		'\u2066', '\u2067', '\u2068', '\u2069',
	}
	ctrlRunes := []rune{'\x00', '\x07', '\r', '\n', '\x1b', '\x7f', '\u2028', '\u2029'}
	urlSamples := []string{
		"https://secret.example.com/tok?k=1",
		"http://127.0.0.1:8080/admin",
		"wss://relay.example.com/v1/host",
		"ws://localhost/ws",
		"file:///Users/alice/.ssh/id_ed25519",
	}
	pathSamples := []string{
		"/Users/alice/secrets.env",
		"/etc/shadow",
		"/home/dev/project",
		"/var/log/app.log",
		"/tmp/leak",
		"~/private/key.pem",
		`C:\Users\alice\token.txt`,
	}

	rapid.Check(t, func(t *rapid.T) {
		parts := rapid.IntRange(0, 8).Draw(t, "parts")
		var b strings.Builder
		for i := 0; i < parts; i++ {
			switch rapid.IntRange(0, 5).Draw(t, fmt.Sprintf("kind_%d", i)) {
			case 0:
				b.WriteRune(rapid.SampledFrom(bidiRunes).Draw(t, fmt.Sprintf("bidi_%d", i)))
			case 1:
				b.WriteRune(rapid.SampledFrom(ctrlRunes).Draw(t, fmt.Sprintf("ctrl_%d", i)))
			case 2:
				b.WriteString(" " + rapid.SampledFrom(urlSamples).Draw(t, fmt.Sprintf("url_%d", i)) + " ")
			case 3:
				b.WriteString(" " + rapid.SampledFrom(pathSamples).Draw(t, fmt.Sprintf("path_%d", i)) + " ")
			case 4:
				// Inject invalid UTF-8 bytes alongside ASCII text.
				b.Write([]byte{0xff, 0xfe, 'o', 'k'})
			default:
				b.WriteString(rapid.String().Draw(t, fmt.Sprintf("txt_%d", i)))
			}
		}
		raw := b.String()
		out := sanitizeLiveActivityLabel(raw)

		if !utf8.ValidString(out) {
			t.Fatalf("sanitizeLiveActivityLabel produced invalid UTF-8: %q", out)
		}
		if n := utf8.RuneCountInString(out); n > maxLiveActivityLabelRunes {
			t.Fatalf("rune count %d exceeded max %d: %q", n, maxLiveActivityLabelRunes, out)
		}
		for _, r := range out {
			if r < 0x20 || r == 0x7f || unicode.IsControl(r) || r == '\u2028' || r == '\u2029' || isBidiControlRune(r) {
				t.Fatalf("disallowed control/bidi rune U+%04X survived in %q", r, out)
			}
		}
		if liveActivityURLRe.MatchString(out) {
			t.Fatalf("URL token survived sanitization: %q", out)
		}
		if liveActivityPathRe.MatchString(out) {
			t.Fatalf("filesystem path token survived sanitization: %q", out)
		}
		if out != strings.Join(strings.Fields(out), " ") {
			t.Fatalf("whitespace not normalized to single spaces: %q", out)
		}
		if again := sanitizeLiveActivityLabel(out); again != out {
			t.Fatalf("sanitizeLiveActivityLabel not idempotent: %q -> %q", out, again)
		}
	})
}

func TestProperty_RateTableBoundedEvictionAndWindows_45584754d(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		maxBuckets := rapid.IntRange(1, 10).Draw(t, "maxBuckets")
		perMinute := rapid.IntRange(1, 6).Draw(t, "perMinute")
		perDay := rapid.IntRange(0, 12).Draw(t, "perDay")

		tbl := newRateTable(maxBuckets)
		now := time.Unix(1_750_000_000, 0).UTC()
		keys := make([]string, maxBuckets*3)
		for i := range keys {
			keys[i] = fmt.Sprintf("dev-%d", i)
		}

		steps := rapid.IntRange(1, 60).Draw(t, "steps")
		for i := 0; i < steps; i++ {
			k := rapid.SampledFrom(keys).Draw(t, fmt.Sprintf("k_%d", i))
			delta := time.Duration(rapid.Int64Range(-7200, 7200).Draw(t, fmt.Sprintf("dt_%d", i))) * time.Second
			now = now.Add(delta)
			tbl.allow(k, now, perMinute, perDay)
			if tbl.len() > maxBuckets {
				t.Fatalf("step %d: rateTable len=%d > maxBuckets=%d", i, tbl.len(), maxBuckets)
			}
		}

		// Within a fixed minute/day window, a retained key receives at most min(perMinute, perDay) (or perMinute if perDay==0).
		fixedTbl := newRateTable(maxBuckets)
		fixedNow := time.Date(2026, 6, 1, 12, 0, 15, 0, time.UTC)
		wantCap := perMinute
		if perDay > 0 && perDay < wantCap {
			wantCap = perDay
		}
		got := 0
		for i := 0; i < perMinute+perDay+4; i++ {
			if fixedTbl.allow("k1", fixedNow, perMinute, perDay) {
				got++
			}
		}
		if got != wantCap {
			t.Fatalf("fixed window permits=%d, want %d (perMinute=%d perDay=%d)", got, wantCap, perMinute, perDay)
		}

		// Minute-only buckets expire after advancing past the minute boundary.
		minTbl := newRateTable(4)
		t0 := time.Date(2026, 6, 1, 12, 0, 30, 0, time.UTC)
		minTbl.allow("old-min", t0, 2, 0)
		minTbl.allow("new-min", t0.Add(61*time.Second), 2, 0)
		if _, exists := minTbl.entries["old-min"]; exists {
			t.Fatalf("minute-only bucket 'old-min' should expire after minute boundary")
		}

		// Daily buckets expire after both day and minute advance.
		dayTbl := newRateTable(4)
		dayTbl.allow("old-day", t0, 2, 5)
		dayTbl.allow("new-day", t0.Add(25*time.Hour), 2, 5)
		if _, exists := dayTbl.entries["old-day"]; exists {
			t.Fatalf("daily bucket 'old-day' should expire after day and minute advance")
		}
	})
}

func TestProperty_APNsConfigValidationAndMultiBlockPEM_dfd232a14(t *testing.T) {
	p256Key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("gen p256: %v", err)
	}
	p256PKCS8, err := x509.MarshalPKCS8PrivateKey(p256Key)
	if err != nil {
		t.Fatalf("marshal p256 pkcs8: %v", err)
	}
	p256SEC1, err := x509.MarshalECPrivateKey(p256Key)
	if err != nil {
		t.Fatalf("marshal p256 sec1: %v", err)
	}
	p256PKCS8PEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: p256PKCS8})
	p256SEC1PEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: p256SEC1})

	p384Key, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	if err != nil {
		t.Fatalf("gen p384: %v", err)
	}
	p384DER, err := x509.MarshalPKCS8PrivateKey(p384Key)
	if err != nil {
		t.Fatalf("marshal p384: %v", err)
	}
	p384PEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: p384DER})

	_, edPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("gen ed25519: %v", err)
	}
	edDER, err := x509.MarshalPKCS8PrivateKey(edPriv)
	if err != nil {
		t.Fatalf("marshal ed25519: %v", err)
	}
	edPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: edDER})

	nonKeyBlock := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: []byte("dummy-cert-block")})

	rapid.Check(t, func(t *rapid.T) {
		// Control characters or whitespace-only KeyID/TeamID/BundleID must fail NewAPNsBackend.
		badVal := rapid.OneOf(
			rapid.Just("   \t "),
			rapid.Custom(func(t *rapid.T) string {
				ctrl := rapid.SampledFrom([]string{"\r", "\n", "\x00"}).Draw(t, "ctrl")
				return "ab" + ctrl + "cd"
			}),
		).Draw(t, "badField")
		fieldIdx := rapid.IntRange(0, 2).Draw(t, "fieldIdx")
		cfg := APNsConfig{
			KeyID:         "KEY1234567",
			TeamID:        "TEAM123456",
			BundleID:      "com.linger.app",
			PrivateKeyPEM: p256PKCS8PEM,
		}
		switch fieldIdx {
		case 0:
			cfg.KeyID = badVal
		case 1:
			cfg.TeamID = badVal
		case 2:
			cfg.BundleID = badVal
		}
		if _, err := NewAPNsBackend(cfg); err == nil {
			t.Fatalf("NewAPNsBackend accepted invalid field %d = %q", fieldIdx, badVal)
		}

		// Valid P-256 PKCS#8 or SEC1 preceded by 0..15 non-key PEM blocks succeeds; >=16 fails.
		keyPEM := p256PKCS8PEM
		if rapid.Bool().Draw(t, "useSEC1") {
			keyPEM = p256SEC1PEM
		}
		leading := rapid.IntRange(0, 20).Draw(t, "leadingBlocks")
		var buf []byte
		if rapid.Bool().Draw(t, "preamble") {
			buf = append(buf, []byte("Bag Attributes\n    friendlyName: APNs Key\n")...)
		}
		for i := 0; i < leading; i++ {
			buf = append(buf, nonKeyBlock...)
		}
		buf = append(buf, keyPEM...)

		gotKey, parseErr := parseAPNsPrivateKey(buf)
		if leading < 16 {
			if parseErr != nil || gotKey == nil || gotKey.Curve != elliptic.P256() {
				t.Fatalf("parseAPNsPrivateKey failed with %d leading non-key blocks: %v", leading, parseErr)
			}
		} else if parseErr == nil {
			t.Fatalf("parseAPNsPrivateKey should reject %d (>=16) leading non-key blocks", leading)
		}

		// Non-P-256 and non-ECDSA keys always fail.
		if _, err := parseAPNsPrivateKey(p384PEM); err == nil {
			t.Fatalf("parseAPNsPrivateKey accepted P-384 key")
		}
		if _, err := parseAPNsPrivateKey(edPEM); err == nil {
			t.Fatalf("parseAPNsPrivateKey accepted Ed25519 key")
		}
	})
}

func TestProperty_FCMConfigValidationMultiBlockPEMTTLClampAndOAuth_dfd232a14(t *testing.T) {
	rsa2048, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("gen rsa 2048: %v", err)
	}
	rsa2048PKCS8, err := x509.MarshalPKCS8PrivateKey(rsa2048)
	if err != nil {
		t.Fatalf("marshal rsa pkcs8: %v", err)
	}
	rsa2048PKCS8PEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: rsa2048PKCS8})
	rsa2048PKCS1PEM := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(rsa2048)})

	rsa1024, err := rsa.GenerateKey(rand.Reader, 1024)
	if err != nil {
		t.Fatalf("gen rsa 1024: %v", err)
	}
	rsa1024PEM := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(rsa1024)})

	p256, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("gen p256: %v", err)
	}
	p256DER, err := x509.MarshalPKCS8PrivateKey(p256)
	if err != nil {
		t.Fatalf("marshal p256: %v", err)
	}
	ecPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: p256DER})

	nonKeyBlock := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: []byte("cert-placeholder")})
	maxAllowedTTL := time.Duration(fcmMaxTokenTTLSeconds)*time.Second - fcmTokenEarlyRefresh

	rapid.Check(t, func(t *rapid.T) {
		// 1. clampFCMTokenTTL across full int64 space including boundaries.
		expiresIn := rapid.OneOf(
			rapid.Just(int64(math.MinInt64)),
			rapid.Just(int64(math.MaxInt64)),
			rapid.Int64Range(-10, 600),
			rapid.Int64(),
		).Draw(t, "expiresIn")
		ttl := clampFCMTokenTTL(expiresIn)
		if ttl <= 0 || ttl > maxAllowedTTL {
			t.Fatalf("clampFCMTokenTTL(%d) = %v out of (0, %v]", expiresIn, ttl, maxAllowedTTL)
		}

		// 2. ProjectID and ClientEmail rejection rules.
		badProj := rapid.OneOf(
			rapid.Just(""),
			rapid.Just("  "),
			rapid.Just("."),
			rapid.Just(".."),
			rapid.Custom(func(t *rapid.T) string {
				ch := rapid.SampledFrom([]string{"/", "\\", "?", "#", "%", "\r", "\n", "\x00"}).Draw(t, "badProjChar")
				return "proj" + ch + "id"
			}),
		).Draw(t, "badProj")
		if _, err := NewFCMBackend(FCMConfig{
			ProjectID:     badProj,
			ClientEmail:   "svc@example.iam.gserviceaccount.com",
			PrivateKeyPEM: rsa2048PKCS8PEM,
		}); err == nil {
			t.Fatalf("NewFCMBackend accepted invalid ProjectID %q", badProj)
		}

		badEmail := rapid.OneOf(
			rapid.Just(""),
			rapid.Just("   "),
			rapid.Custom(func(t *rapid.T) string {
				ch := rapid.SampledFrom([]string{"\r", "\n", "\x00"}).Draw(t, "badEmailChar")
				return "svc" + ch + "@example.com"
			}),
		).Draw(t, "badEmail")
		if _, err := NewFCMBackend(FCMConfig{
			ProjectID:     "linger-prod",
			ClientEmail:   badEmail,
			PrivateKeyPEM: rsa2048PKCS8PEM,
		}); err == nil {
			t.Fatalf("NewFCMBackend accepted invalid ClientEmail %q", badEmail)
		}

		// 3. Multi-block PEM parsing up to 16 blocks, rejecting >=16 leading non-key blocks, weak RSA, and non-RSA.
		keyPEM := rsa2048PKCS8PEM
		if rapid.Bool().Draw(t, "usePKCS1") {
			keyPEM = rsa2048PKCS1PEM
		}
		leading := rapid.IntRange(0, 20).Draw(t, "leading")
		var buf []byte
		for i := 0; i < leading; i++ {
			buf = append(buf, nonKeyBlock...)
		}
		buf = append(buf, keyPEM...)
		gotKey, parseErr := parseFCMPrivateKey(buf)
		if leading < 16 {
			if parseErr != nil || gotKey == nil || gotKey.N.BitLen() < fcmMinRSAKeyBits {
				t.Fatalf("parseFCMPrivateKey failed with %d leading blocks: %v", leading, parseErr)
			}
		} else if parseErr == nil {
			t.Fatalf("parseFCMPrivateKey should reject %d (>=16) leading blocks", leading)
		}
		if _, err := parseFCMPrivateKey(rsa1024PEM); err == nil {
			t.Fatalf("parseFCMPrivateKey accepted 1024-bit RSA key")
		}
		if _, err := parseFCMPrivateKey(ecPEM); err == nil {
			t.Fatalf("parseFCMPrivateKey accepted non-RSA ECDSA key")
		}
	})

	// 4. exchangeOAuthToken rejects control characters in access_token.
	var currentTok string
	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token": currentTok,
			"expires_in":   3600,
		})
	}))
	defer oauthSrv.Close()
	fcmBackend, err := NewFCMBackend(FCMConfig{
		ProjectID:     "linger-prod",
		ClientEmail:   "svc@example.iam.gserviceaccount.com",
		PrivateKeyPEM: rsa2048PKCS8PEM,
		TokenURL:      oauthSrv.URL,
		Client:        oauthSrv.Client(),
	})
	if err != nil {
		t.Fatalf("NewFCMBackend: %v", err)
	}
	rapid.Check(t, func(t *rapid.T) {
		ctrl := rapid.SampledFrom([]string{"\r", "\n", "\x00"}).Draw(t, "tokCtrl")
		prefix := rapid.StringMatching(`[A-Za-z0-9._-]{1,12}`).Draw(t, "tokPrefix")
		suffix := rapid.StringMatching(`[A-Za-z0-9._-]{1,12}`).Draw(t, "tokSuffix")
		currentTok = prefix + ctrl + suffix
		if _, _, err := fcmBackend.exchangeOAuthToken(context.Background()); err == nil {
			t.Fatalf("exchangeOAuthToken accepted access_token with control char %q", ctrl)
		}
	})
}

func TestProperty_UnwrapURLErrorAndExpoTokenControlCheck_dfd232a14(t *testing.T) {
	sealKey := make([]byte, 32)
	for i := range sealKey {
		sealKey[i] = byte(i + 1)
	}

	rapid.Check(t, func(t *rapid.T) {
		rootCause := errors.New("dial tcp: connection refused")
		depth := rapid.IntRange(0, 8).Draw(t, "depth")
		secretTok := rapid.StringMatching(`[0-9a-f]{32,64}`).Draw(t, "secretTok")

		err := rootCause
		for i := 0; i < depth; i++ {
			if rapid.Bool().Draw(t, fmt.Sprintf("wrapFmt_%d", i)) {
				err = fmt.Errorf("layer %d: %w", i, err)
			}
			err = &url.Error{
				Op:  "Post",
				URL: fmt.Sprintf("https://api.push.apple.com/3/device/%s", secretTok),
				Err: err,
			}
		}

		unwrapped := unwrapURLError(err)
		if !errors.Is(unwrapped, rootCause) {
			t.Fatalf("unwrapURLError lost root cause at depth %d: got %v", depth, unwrapped)
		}
		var stillURLErr *url.Error
		if errors.As(unwrapped, &stillURLErr) {
			t.Fatalf("unwrapURLError left *url.Error layer at depth %d: %v", depth, unwrapped)
		}
		if strings.Contains(unwrapped.Error(), secretTok) {
			t.Fatalf("unwrapURLError leaked sensitive token URL: %v", unwrapped)
		}

		// push.New rejects any ExpoAccessToken containing \r, \n, or \x00.
		ctrl := rapid.SampledFrom([]string{"\r", "\n", "\x00"}).Draw(t, "expoCtrl")
		badExpo := "expo_tok_" + ctrl + "_suffix"
		if _, err := New(Options{
			SealKey:         sealKey,
			ExpoAccessToken: badExpo,
		}); err == nil {
			t.Fatalf("push.New accepted ExpoAccessToken with control char %q", ctrl)
		}
	})
}
