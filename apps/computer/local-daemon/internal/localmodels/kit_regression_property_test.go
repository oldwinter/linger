package localmodels

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"pgregory.net/rapid"
)

type propRollbackMockBackend struct {
	calls           atomic.Int32
	rollbackEntered chan struct{}
	rollbackCtxDone chan error
	rollbackHasDL   atomic.Bool
}

func (b *propRollbackMockBackend) Name() string { return "prop-mock" }

func (b *propRollbackMockBackend) Snapshot(ctx context.Context, _ time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	n := b.calls.Add(1)
	if n == 1 {
		// Force post-swap live verification to fail and trigger rollback.
		return wire.LocalModelsSnapshot{Available: false}, nil, errors.New("simulated post-swap failure")
	}
	_, hasDL := ctx.Deadline()
	b.rollbackHasDL.Store(hasDL)
	close(b.rollbackEntered)
	select {
	case <-ctx.Done():
		b.rollbackCtxDone <- ctx.Err()
	case <-time.After(2 * time.Second):
		b.rollbackCtxDone <- errors.New("rollback refresh context was not cancelled")
	}
	return wire.LocalModelsSnapshot{Available: false}, nil, ctx.Err()
}

func (b *propRollbackMockBackend) Healthy(context.Context) bool                  { return true }
func (b *propRollbackMockBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return false }
func (b *propRollbackMockBackend) Close(context.Context) error                   { return nil }

// Regression property test for commit 5962bceb6 (bug class: kit-updater-rollback-context-cancellation).
func TestPropertyKitUpdater5962bceb6RollbackContextCancellation(t *testing.T) {
	baseRoot := t.TempDir()
	toolsRoot := filepath.Join(baseRoot, "tools")
	jobDir := filepath.Join(baseRoot, "jobs")
	target := CurrentKitTarget()
	sha := strings.Repeat("a", 64)
	kitDir := filepath.Join(toolsRoot, sha)
	for _, d := range []string{toolsRoot, jobDir, kitDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}
	discardLogger := slog.New(slog.NewTextHandler(io.Discard, nil))

	rapid.Check(t, func(t *rapid.T) {
		liveTimeout := time.Duration(rapid.IntRange(5, 600).Draw(t, "liveTimeoutSec")) * time.Second
		cancelDelay := time.Duration(0)
		if rapid.IntRange(0, 4).Draw(t, "delayRoll") == 0 {
			cancelDelay = time.Millisecond
		}

		mockBackend := &propRollbackMockBackend{
			rollbackEntered: make(chan struct{}),
			rollbackCtxDone: make(chan error, 1),
		}
		handle := NewToolHandleWithOrigin(nil, KitOriginBundled)
		lib := New(Options{
			ToolHandle:   handle,
			Backends:     []LocalModelBackend{mockBackend},
			JobDirectory: jobDir,
			Publish:      func(wire.LocalModelsSnapshot) {},
		})
		defer lib.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         handle,
			ToolsRoot:          toolsRoot,
			Library:            lib,
			Logger:             discardLogger,
			DisableAutoCheck:   true,
			DisableNpmFallback: true,
			LiveVerifyTimeout:  liveTimeout,
		})
		defer updater.Close()

		cand := &verifiedKitCandidate{
			manifestRaw: []byte(`{"schema":2}`),
			signature:   "AAAA",
			target:      target,
			manifest:    KitManifestV2{Version: "0.1.0.dev130"},
			kit:         KitManifestTarget{SHA256: sha},
		}
		staged := unpackedKitResult{
			KitDir: kitDir,
		}

		type commitRes struct {
			status KitUpdateStatus
			err    error
		}
		doneCh := make(chan commitRes, 1)
		go func() {
			st, err := updater.commitActivationLocked(context.Background(), cand, staged, false)
			doneCh <- commitRes{status: st, err: err}
		}()

		select {
		case <-mockBackend.rollbackEntered:
		case <-time.After(2 * time.Second):
			updater.stop()
			t.Fatalf("rollback Library.Refresh did not start")
		}

		if cancelDelay > 0 {
			time.Sleep(cancelDelay)
		}
		cancelStart := time.Now()
		updater.stop()

		var refreshErr error
		select {
		case refreshErr = <-mockBackend.rollbackCtxDone:
		case <-time.After(2 * time.Second):
			t.Fatalf("rollback Refresh did not observe cancellation")
		}
		cancelElapsed := time.Since(cancelStart)

		if !mockBackend.rollbackHasDL.Load() {
			t.Fatalf("rollback Refresh context missing liveVerifyTimeout deadline")
		}
		if !errors.Is(refreshErr, context.Canceled) {
			t.Fatalf("rollback Refresh err=%v, want context.Canceled", refreshErr)
		}
		if cancelElapsed >= 500*time.Millisecond {
			t.Fatalf("rollback Refresh took %v to cancel after u.ctx cancellation (liveTimeout=%v)", cancelElapsed, liveTimeout)
		}

		select {
		case res := <-doneCh:
			if res.err == nil || res.status.State != KitUpdateStateRolledBack {
				t.Fatalf("unexpected rollback result: status=%+v err=%v", res.status, res.err)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("commitActivationLocked did not return after cancellation")
		}
	})
}

func propBuildValidManifestMap(keyID, channel string, seq int64) map[string]any {
	return map[string]any{
		"schema":       KitManifestSchemaVersion,
		"keyId":        keyID,
		"channel":      channel,
		"sequence":     seq,
		"publishedAt":  "2026-12-07T00:00:00Z",
		"version":      "0.2.0",
		"npmVersion":   "0.2.0",
		"sourceCommit": strings.Repeat("b", 40),
		"compatibility": map[string]any{
			"cliContract":      "3.0",
			"archiveLayout":    SupportedKitArchiveLayout,
			"minLingerVersion": "0.1.0",
			"minDaemonVersion": "0.1.0",
			"kitPythonMinor":   "3.12",
			"maxCatalogModels": 64,
			"diskSchemas":      map[string]string{},
			"httpContracts":    map[string]int{},
		},
		"rollout": map[string]any{
			"percent": 100,
			"salt":    "salt-1",
		},
		"runtimeVersions":  map[string]string{},
		"runtimeBaselines": map[string]string{},
		"kits": map[string]any{
			"darwin-arm64": map[string]any{
				"url":            "https://releases.example.com/kits/kit.tgz",
				"sha256":         strings.Repeat("c", 64),
				"bytes":          1024,
				"sourceCommit":   strings.Repeat("b", 40),
				"manifestSha256": strings.Repeat("d", 64),
			},
		},
	}
}

// Regression property test for commit 6ea5049d3 (bug class: go-kit-strict-json-validator).
func TestPropertyKitManifest6ea5049d3StrictJSONValidator(t *testing.T) {
	t.Run("ValidateStrictJSONObjectInvariants", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			// Arbitrary bytes never panic.
			raw := rapid.SliceOfN(rapid.Byte(), 0, 256).Draw(t, "raw")
			_ = validateStrictJSONObject(raw)

			// Non-object roots rejected.
			nonObj := rapid.SampledFrom([]string{"null", "true", "false", "123", `"hello"`, "[]", "[1,2]"}).Draw(t, "nonObj")
			if err := validateStrictJSONObject([]byte(nonObj)); err == nil {
				t.Fatalf("expected non-object root %q to fail", nonObj)
			}

			// Trailing tokens rejected.
			trailing := rapid.SampledFrom([]string{" {}", " []", " 1", " null", ` "x"`, " true"}).Draw(t, "trailing")
			if err := validateStrictJSONObject([]byte(`{"a":1}` + trailing)); err == nil {
				t.Fatalf("expected trailing JSON %q to fail", trailing)
			}

			// Excessive nesting depth (> 32) rejected; valid depth <= 32 accepted.
			excessDepth := rapid.IntRange(maxKitJSONNestingDepth+1, maxKitJSONNestingDepth+8).Draw(t, "excessDepth")
			var deep strings.Builder
			for range excessDepth {
				deep.WriteString(`{"a":`)
			}
			deep.WriteString("1")
			for range excessDepth {
				deep.WriteByte('}')
			}
			if err := validateStrictJSONObject([]byte(deep.String())); err == nil {
				t.Fatalf("expected depth %d > %d to fail", excessDepth, maxKitJSONNestingDepth)
			}

			validDepth := rapid.IntRange(1, maxKitJSONNestingDepth).Draw(t, "validDepth")
			var okDeep strings.Builder
			for range validDepth {
				okDeep.WriteString(`{"a":`)
			}
			okDeep.WriteString("1")
			for range validDepth {
				okDeep.WriteByte('}')
			}
			if err := validateStrictJSONObject([]byte(okDeep.String())); err != nil {
				t.Fatalf("expected valid depth %d to pass, got %v", validDepth, err)
			}

			// Prototype pollution keys rejected at any depth.
			protoKey := rapid.SampledFrom([]string{"__proto__", "constructor", "prototype"}).Draw(t, "protoKey")
			protoDepth := rapid.IntRange(0, 4).Draw(t, "protoDepth")
			var protoDoc strings.Builder
			for i := range protoDepth {
				fmt.Fprintf(&protoDoc, `{"k%d":`, i)
			}
			fmt.Fprintf(&protoDoc, `{%q:1}`, protoKey)
			for range protoDepth {
				protoDoc.WriteByte('}')
			}
			if err := validateStrictJSONObject([]byte(protoDoc.String())); err == nil {
				t.Fatalf("expected prototype key %q at depth %d to fail", protoKey, protoDepth)
			}

			// Duplicate exact keys rejected at any depth.
			dupKey := rapid.StringMatching(`[a-z]{1,6}`).Draw(t, "dupKey")
			dupDepth := rapid.IntRange(0, 3).Draw(t, "dupDepth")
			var dupDoc strings.Builder
			for i := range dupDepth {
				fmt.Fprintf(&dupDoc, `{"n%d":`, i)
			}
			fmt.Fprintf(&dupDoc, `{%q:1,%q:2}`, dupKey, dupKey)
			for range dupDepth {
				dupDoc.WriteByte('}')
			}
			if err := validateStrictJSONObject([]byte(dupDoc.String())); err == nil {
				t.Fatalf("expected duplicate key %q at depth %d to fail", dupKey, dupDepth)
			}

			// Case-colliding sibling keys rejected at root and inside top-level compatibility/rollout.
			baseKey := rapid.StringMatching(`[a-z]{2,8}`).Draw(t, "baseKey")
			upperKey := strings.ToUpper(baseKey[:1]) + baseKey[1:]
			rootCollide := fmt.Sprintf(`{%q:1,%q:2}`, baseKey, upperKey)
			if err := validateStrictJSONObject([]byte(rootCollide)); err == nil {
				t.Fatalf("expected root case collision %s to fail", rootCollide)
			}
			section := rapid.SampledFrom([]string{"compatibility", "rollout"}).Draw(t, "section")
			secCollide := fmt.Sprintf(`{%q:{%q:1,%q:2}}`, section, baseKey, upperKey)
			if err := validateStrictJSONObject([]byte(secCollide)); err == nil {
				t.Fatalf("expected %s case collision %s to fail", section, secCollide)
			}
		})
	})

	t.Run("IsForbiddenPrototypeKeyAndIsRawJSONObject", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			key := rapid.OneOf(
				rapid.SampledFrom([]string{"__proto__", "constructor", "prototype", "PROTO", "Constructor", "proto", ""}),
				rapid.StringMatching(`[a-zA-Z0-9_]{0,16}`),
			).Draw(t, "key")
			wantForbidden := key == "__proto__" || key == "constructor" || key == "prototype"
			if got := isForbiddenPrototypeKey(key); got != wantForbidden {
				t.Fatalf("isForbiddenPrototypeKey(%q)=%v want %v", key, got, wantForbidden)
			}

			raw := rapid.OneOf(
				rapid.SampledFrom([]string{"", " ", "{", "}", "{}", " { } ", "[]", "null", "123", `{"a":1}`, "\t{\"x\":2}\n"}),
				rapid.StringOf(rapid.RuneFrom([]rune(" \t\r\n{}[]\"a:1"))),
			).Draw(t, "raw")
			trimmed := bytes.TrimSpace([]byte(raw))
			wantObj := len(trimmed) >= 2 && trimmed[0] == '{' && trimmed[len(trimmed)-1] == '}'
			if got := isRawJSONObject(json.RawMessage(raw)); got != wantObj {
				t.Fatalf("isRawJSONObject(%q)=%v want %v", raw, got, wantObj)
			}
		})
	})

	t.Run("VerifyKitManifestV2RejectsNonObjectCompatibilityOrRolloutAndTamperedJSON", func(t *testing.T) {
		pub, priv, err := ed25519.GenerateKey(nil)
		if err != nil {
			t.Fatalf("GenerateKey: %v", err)
		}
		keyID := "prop-test-key"
		opts := VerifyKitManifestOptions{
			PublicKeys: map[string]ed25519.PublicKey{keyID: pub},
		}

		rapid.Check(t, func(t *rapid.T) {
			channel := rapid.SampledFrom([]string{KitChannelNext, KitChannelStable}).Draw(t, "channel")
			seq := rapid.Int64Range(1, 10000).Draw(t, "seq")

			// Valid signed manifest succeeds.
			validDoc := propBuildValidManifestMap(keyID, channel, seq)
			validBytes, err := json.Marshal(validDoc)
			if err != nil {
				t.Fatalf("marshal valid: %v", err)
			}
			sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, validBytes))
			if _, err := VerifyKitManifestV2(validBytes, sig, opts); err != nil {
				t.Fatalf("expected valid signed manifest to pass, got %v", err)
			}

			// Non-object compatibility or rollout rejected with ErrCodeInvalidManifest even when properly signed.
			badField := rapid.SampledFrom([]string{"compatibility", "rollout"}).Draw(t, "badField")
			badVal := rapid.SampledFrom([]any{nil, []any{}, "bad", 42, true}).Draw(t, "badVal")
			badDoc := propBuildValidManifestMap(keyID, channel, seq)
			badDoc[badField] = badVal
			badBytes, err := json.Marshal(badDoc)
			if err != nil {
				t.Fatalf("marshal bad: %v", err)
			}
			badSig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, badBytes))
			_, verifyErr := VerifyKitManifestV2(badBytes, badSig, opts)
			var mErr *KitManifestError
			if !errors.As(verifyErr, &mErr) || mErr.Code != ErrCodeInvalidManifest {
				t.Fatalf("expected ErrCodeInvalidManifest for non-object %s=%#v, got %v", badField, badVal, verifyErr)
			}
		})
	})
}

func propCorruptStrictBase64Padding(t *rapid.T, validB64 string, label string) string {
	const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	padCount := 0
	for i := len(validB64) - 1; i >= 0 && validB64[i] == '='; i-- {
		padCount++
	}
	if padCount == 0 {
		t.Fatalf("expected padded base64 string, got %q", validB64)
	}
	targetIdx := len(validB64) - padCount - 1
	origIdx := strings.IndexByte(alpha, validB64[targetIdx])
	if origIdx < 0 {
		t.Fatalf("unexpected base64 char %q", validB64[targetIdx])
	}
	var badMask int
	if padCount == 2 {
		// Low 4 bits must be 0 in strict base64.
		badMask = rapid.IntRange(1, 15).Draw(t, label+"_mask4")
	} else {
		// Low 2 bits must be 0 in strict base64.
		badMask = rapid.IntRange(1, 3).Draw(t, label+"_mask2")
	}
	mutated := []byte(validB64)
	mutated[targetIdx] = alpha[origIdx|badMask]
	return string(mutated)
}

// Regression property test for commit 6ea5049d3 (bug class: go-kit-ed25519-strict-base64-and-bounds).
func TestPropertyKitManifest6ea5049d3Ed25519StrictBase64AndBounds(t *testing.T) {
	pub, _, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	spkiDER, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatalf("MarshalPKIXPublicKey: %v", err)
	}
	validSPKIB64 := base64.StdEncoding.EncodeToString(spkiDER)

	t.Run("ParseEd25519SPKIBase64BoundsAndStrictPadding", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			// Oversized (> 4096 bytes) always rejected even if padded with whitespace.
			extraWS := rapid.IntRange(maxKitSPKIRawBytes-len(validSPKIB64)+1, maxKitSPKIRawBytes+64).Draw(t, "extraWS")
			oversized := strings.Repeat(" ", extraWS) + validSPKIB64
			if _, err := ParseEd25519SPKIBase64(oversized); err == nil {
				t.Fatalf("expected SPKI len=%d > %d to be rejected", len(oversized), maxKitSPKIRawBytes)
			}

			// Non-strict padding bits always rejected.
			nonStrict := propCorruptStrictBase64Padding(t, validSPKIB64, "spki")
			if _, err := ParseEd25519SPKIBase64(nonStrict); err == nil {
				t.Fatalf("expected non-strict base64 SPKI %q to be rejected", nonStrict)
			}

			// Valid SPKI with or without PEM armor and ASCII whitespace parses back to pub.
			withPEM := rapid.Bool().Draw(t, "withPEM")
			wsL := propRandASCIIWhitespace(t, "sl")
			wsR := propRandASCIIWhitespace(t, "sr")
			encoded := wsL + validSPKIB64 + wsR
			if withPEM {
				encoded = wsL + "-----BEGIN PUBLIC KEY-----\n" + validSPKIB64 + "\n-----END PUBLIC KEY-----" + wsR
			}
			got, err := ParseEd25519SPKIBase64(encoded)
			if err != nil || !bytes.Equal(got, pub) {
				t.Fatalf("valid SPKI failed round-trip: err=%v equal=%v", err, bytes.Equal(got, pub))
			}
		})
	})

	t.Run("DecodeEd25519SignatureBoundsStrictPaddingAndRoundTrip", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			sigBytes := rapid.SliceOfN(rapid.Byte(), ed25519.SignatureSize, ed25519.SignatureSize).Draw(t, "sigBytes")
			validB64 := base64.StdEncoding.EncodeToString(sigBytes)

			// Round-trip with arbitrary ASCII whitespace inserted while total len <= 1024.
			var spaced strings.Builder
			for i := range len(validB64) {
				if rapid.IntRange(0, 4).Draw(t, "ins_"+strconv.Itoa(i)) == 0 && spaced.Len()+len(validB64)-i+1 <= maxKitSignatureRawBytes {
					ws := []byte{' ', '\t', '\r', '\n'}[rapid.IntRange(0, 3).Draw(t, "ws_"+strconv.Itoa(i))]
					spaced.WriteByte(ws)
				}
				spaced.WriteByte(validB64[i])
			}
			got, err := decodeEd25519Signature(spaced.String())
			if err != nil {
				t.Fatalf("valid signature round-trip failed: %v", err)
			}
			if !bytes.Equal(got, sigBytes) {
				t.Fatalf("decoded signature mismatch")
			}

			// Oversized (> 1024 bytes) rejected.
			oversized := strings.Repeat(" ", maxKitSignatureRawBytes-len(validB64)+1) + validB64
			if _, err := decodeEd25519Signature(oversized); err == nil {
				t.Fatalf("expected signature len=%d > %d to fail", len(oversized), maxKitSignatureRawBytes)
			}

			// Non-strict padding bits rejected.
			nonStrict := propCorruptStrictBase64Padding(t, validB64, "sig")
			if _, err := decodeEd25519Signature(nonStrict); err == nil {
				t.Fatalf("expected non-strict base64 signature %q to fail", nonStrict)
			}

			// Wrong decoded byte length (!= 64) rejected.
			wrongLen := rapid.IntRange(0, 96).Filter(func(n int) bool { return n != ed25519.SignatureSize }).Draw(t, "wrongLen")
			wrongBytes := rapid.SliceOfN(rapid.Byte(), wrongLen, wrongLen).Draw(t, "wrongBytes")
			if _, err := decodeEd25519Signature(base64.StdEncoding.EncodeToString(wrongBytes)); err == nil {
				t.Fatalf("expected signature with decoded len=%d != 64 to fail", wrongLen)
			}
		})
	})
}

func propDrawIPInPrefix(t *rapid.T, prefix netip.Prefix, label string) netip.Addr {
	bits := prefix.Bits()
	if prefix.Addr().Is4() {
		raw := prefix.Addr().As4()
		for i := range 4 {
			rnd := rapid.Byte().Draw(t, label+"_v4_"+strconv.Itoa(i))
			bitStart := i * 8
			if bitStart >= bits {
				raw[i] = rnd
			} else if bitStart+8 > bits {
				keep := uint(bits - bitStart)
				mask := byte(0xff << (8 - keep))
				raw[i] = (raw[i] & mask) | (rnd & ^mask)
			}
		}
		return netip.AddrFrom4(raw)
	}
	raw := prefix.Addr().As16()
	for i := range 16 {
		rnd := rapid.Byte().Draw(t, label+"_v6_"+strconv.Itoa(i))
		bitStart := i * 8
		if bitStart >= bits {
			raw[i] = rnd
		} else if bitStart+8 > bits {
			keep := uint(bits - bitStart)
			mask := byte(0xff << (8 - keep))
			raw[i] = (raw[i] & mask) | (rnd & ^mask)
		}
	}
	return netip.AddrFrom16(raw)
}

// Regression property test for commit 6ea5049d3 (bug class: go-kit-public-https-url-and-ipv6-ssrf-filter).
func TestPropertyKitManifest6ea5049d3PublicHTTPSURLAndIPv6SSRF(t *testing.T) {
	t.Run("ValidatePublicHTTPSURLRejectsBackslashAndControlChars", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			pathSeg := rapid.StringMatching(`[a-z0-9_-]{1,10}`).Draw(t, "seg")
			kind := rapid.IntRange(0, 2).Draw(t, "kind")
			var badURL string
			switch kind {
			case 0:
				badURL = "https://releases.example.com/" + pathSeg + `\` + "kit.tgz"
			case 1:
				ctrl := rapid.ByteRange(0x00, 0x1f).Draw(t, "ctrl")
				badURL = "https://releases.example.com/" + pathSeg + string([]byte{ctrl}) + "kit.tgz"
			case 2:
				badURL = "https://releases.example.com/" + pathSeg + "\x7fkit.tgz"
			}
			if err := validatePublicHTTPSURL(badURL); err == nil {
				t.Fatalf("expected validatePublicHTTPSURL to reject %q", badURL)
			}

			// Clean public HTTPS URL accepted.
			clean := "https://releases.example.com/" + pathSeg + "/kit.tgz"
			if err := validatePublicHTTPSURL(clean); err != nil {
				t.Fatalf("expected clean public HTTPS URL %q to pass, got %v", clean, err)
			}
		})
	})

	t.Run("IsPublicIPBlocksAllSpecialUseIPv6AndAllowsGlobalUnicast", func(t *testing.T) {
		blockedV6Prefixes := []netip.Prefix{
			netip.MustParsePrefix("2001::/32"),    // Teredo
			netip.MustParsePrefix("2001:2::/48"),  // Benchmarking
			netip.MustParsePrefix("2001:10::/28"), // ORCHIDv1
			netip.MustParsePrefix("2001:20::/28"), // ORCHIDv2
			netip.MustParsePrefix("2002::/16"),    // 6to4
			netip.MustParsePrefix("2001:db8::/32"),
			netip.MustParsePrefix("fec0::/10"),
			netip.MustParsePrefix("fc00::/7"),
			netip.MustParsePrefix("fe80::/10"),
			netip.MustParsePrefix("ff00::/8"),
		}
		publicV6Prefixes := []netip.Prefix{
			netip.MustParsePrefix("2606:4700::/32"),
			netip.MustParsePrefix("2001:4860::/32"),
			netip.MustParsePrefix("2400::/12"),
			netip.MustParsePrefix("2800::/12"),
			netip.MustParsePrefix("2a00::/12"),
		}

		rapid.Check(t, func(t *rapid.T) {
			// Exact :: and ::1.
			if isPublicIP(netip.IPv6Unspecified()) || isPublicIP(netip.MustParseAddr("::1")) {
				t.Fatalf(":: or ::1 reported as public")
			}

			// Random address from any special-use IPv6 block.
			bp := rapid.SampledFrom(blockedV6Prefixes).Draw(t, "blockedPrefix")
			blockedAddr := propDrawIPInPrefix(t, bp, "blockedV6")
			if isPublicIP(blockedAddr) {
				t.Fatalf("special-use IPv6 %s (in %s) reported as public", blockedAddr, bp)
			}

			// IPv4-mapped and NAT64 non-public IPv4 addresses.
			nonPubV4Prefix := rapid.SampledFrom(nonPublicIPv4Prefixes).Draw(t, "nonPubV4Prefix")
			v4 := propDrawIPInPrefix(t, nonPubV4Prefix, "nonPubV4")
			v4Bytes := v4.As4()
			mapped := netip.AddrFrom16([16]byte{0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, v4Bytes[0], v4Bytes[1], v4Bytes[2], v4Bytes[3]})
			nat64 := netip.AddrFrom16([16]byte{0, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0, v4Bytes[0], v4Bytes[1], v4Bytes[2], v4Bytes[3]})
			if isPublicIP(mapped) {
				t.Fatalf("IPv4-mapped non-public %s reported as public", mapped)
			}
			if isPublicIP(nat64) {
				t.Fatalf("NAT64 non-public %s reported as public", nat64)
			}

			// Standard global unicast IPv6 outside reserved blocks is public (unless zoned).
			pp := rapid.SampledFrom(publicV6Prefixes).Draw(t, "publicPrefix")
			pubAddr := propDrawIPInPrefix(t, pp, "pubV6")
			if !isPublicIP(pubAddr) {
				t.Fatalf("global unicast IPv6 %s (in %s) rejected as non-public", pubAddr, pp)
			}
			if isPublicIP(pubAddr.WithZone("eth0")) {
				t.Fatalf("zoned IPv6 %s reported as public", pubAddr.WithZone("eth0"))
			}
		})
	})
}

// Regression property test for commit 6ea5049d3 (bug class: go-kit-path-and-filesystem-confinement).
func TestPropertyKitActive6ea5049d3PathAndFilesystemConfinement(t *testing.T) {
	t.Run("IsSafeKitAbsPath", func(t *testing.T) {
		root := t.TempDir()
		rapid.Check(t, func(t *rapid.T) {
			if isSafeKitAbsPath("") {
				t.Fatalf("empty path accepted")
			}
			rel := rapid.StringMatching(`[a-z0-9_.-]{1,10}(/[a-z0-9_.-]{1,10}){0,2}`).Draw(t, "rel")
			if isSafeKitAbsPath(rel) {
				t.Fatalf("relative path %q accepted", rel)
			}
			unc := "//" + rapid.StringMatching(`[a-z0-9]{1,8}/[a-z0-9]{1,8}`).Draw(t, "unc")
			if isSafeKitAbsPath(unc) {
				t.Fatalf("UNC path %q accepted", unc)
			}
			ctrl := rapid.OneOf(rapid.ByteRange(0x00, 0x1f), rapid.Just(byte(0x7f))).Draw(t, "ctrl")
			withCtrl := filepath.Join(root, "kit"+string([]byte{ctrl})+"x")
			if isSafeKitAbsPath(withCtrl) {
				t.Fatalf("control-byte path %q accepted", withCtrl)
			}

			safeLeaf := rapid.StringMatching(`[a-zA-Z0-9_-]{1,12}`).Draw(t, "safeLeaf")
			cleanAbs := filepath.Join(root, safeLeaf)
			if !isSafeKitAbsPath(cleanAbs) {
				t.Fatalf("clean absolute path %q rejected", cleanAbs)
			}
		})
	})

	t.Run("IsWindowsReservedKitName", func(t *testing.T) {
		reserved := []string{
			"CON", "PRN", "AUX", "NUL",
			"COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
			"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
		}
		rapid.Check(t, func(t *rapid.T) {
			stem := rapid.SampledFrom(reserved).Draw(t, "reservedStem")
			cased := propRandCaseVariant(t, stem, "stem")
			ext := rapid.SampledFrom([]string{"", ".txt", ".py", ".tar.gz", "."}).Draw(t, "ext")
			if !isWindowsReservedKitName(cased + ext) {
				t.Fatalf("reserved Windows name %q not detected", cased+ext)
			}

			nonRes := rapid.SampledFrom([]string{"COM0", "COM10", "LPT0", "LPT10", "CONSOLE", "NULL", "python", "aux1", "prn2"}).Draw(t, "nonRes")
			if isWindowsReservedKitName(propRandCaseVariant(t, nonRes, "nr") + ext) {
				t.Fatalf("non-reserved name %q falsely flagged", nonRes+ext)
			}
		})
	})

	t.Run("SafeRelativeKitPath", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			bad := rapid.OneOf(
				rapid.Just(""),
				rapid.Just("/abs/path"),
				rapid.Just(`a\b`),
				rapid.Just("a:b"),
				rapid.Just("a//b"),
				rapid.Just("a/./b"),
				rapid.Just("a/../b"),
				rapid.Just(".."),
				rapid.Just("."),
				rapid.Just("a/b."),
				rapid.Just("a/b "),
				rapid.Just("dir/con.txt"),
				rapid.Just("dir/NUL"),
				rapid.Just("dir/lpt9.py"),
				rapid.Custom(func(t *rapid.T) string {
					c := rapid.OneOf(rapid.ByteRange(0x00, 0x1f), rapid.Just(byte(0x7f))).Draw(t, "c")
					return "dir/f" + string([]byte{c}) + "x"
				}),
			).Draw(t, "badRel")
			if safeRelativeKitPath(bad) {
				t.Fatalf("unsafe relative kit path %q accepted", bad)
			}

			nSegs := rapid.IntRange(1, 4).Draw(t, "nSegs")
			segs := make([]string, nSegs)
			for i := range nSegs {
				segs[i] = "ok_" + rapid.StringMatching(`[a-z0-9_-]{1,8}`).Draw(t, "seg_"+strconv.Itoa(i))
			}
			good := strings.Join(segs, "/")
			if !safeRelativeKitPath(good) {
				t.Fatalf("valid relative kit path %q rejected", good)
			}
		})
	})

	t.Run("ValidateActiveKitSnapshotSignatureCapAndEscape", func(t *testing.T) {
		toolsRoot := t.TempDir()
		sha := strings.Repeat("e", 64)
		rapid.Check(t, func(t *rapid.T) {
			overSigLen := rapid.IntRange(maxKitSignatureRawBytes+1, maxKitSignatureRawBytes+256).Draw(t, "overSigLen")
			snap := ActiveKitSnapshot{
				ManifestRaw: `{"schema":2}`,
				Signature:   strings.Repeat("A", overSigLen),
				Target:      "darwin-arm64",
				KitDir:      filepath.Join(toolsRoot, sha),
				UpdatedAt:   "2026-12-07T00:00:00Z",
			}
			if err := validateActiveKitSnapshot(toolsRoot, snap); err == nil {
				t.Fatalf("expected signature len=%d > %d to be rejected", overSigLen, maxKitSignatureRawBytes)
			}

			// Valid signature within cap passes.
			validSigLen := rapid.IntRange(1, maxKitSignatureRawBytes).Draw(t, "validSigLen")
			snap.Signature = strings.Repeat("A", validSigLen)
			if err := validateActiveKitSnapshot(toolsRoot, snap); err != nil {
				t.Fatalf("expected valid snapshot (sigLen=%d) to pass, got %v", validSigLen, err)
			}

			// Escaping kitDir rejected.
			otherRoot := filepath.Join(filepath.Dir(toolsRoot), "other-root")
			snap.KitDir = filepath.Join(otherRoot, sha)
			if err := validateActiveKitSnapshot(toolsRoot, snap); err == nil {
				t.Fatalf("expected escaping kitDir %q to be rejected", snap.KitDir)
			}
		})
	})

	t.Run("VerifyRelativeKitEntryConfinement", func(t *testing.T) {
		root := t.TempDir()
		kitDir := filepath.Join(root, "kit")
		outsideDir := filepath.Join(root, "outside")
		if err := os.MkdirAll(filepath.Join(kitDir, "bin"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(outsideDir, 0o700); err != nil {
			t.Fatal(err)
		}
		resolvedKit, err := filepath.EvalSymlinks(kitDir)
		if err != nil {
			t.Fatal(err)
		}
		outsideFile := filepath.Join(outsideDir, "secret.txt")
		if err := os.WriteFile(outsideFile, []byte("secret"), 0o600); err != nil {
			t.Fatal(err)
		}
		symFile := filepath.Join(kitDir, "bin", "link_file")
		if err := os.Symlink(outsideFile, symFile); err != nil {
			if runtime.GOOS == "windows" {
				t.Skip("symlinks require elevated privileges on Windows")
			}
			t.Fatal(err)
		}
		symDir := filepath.Join(kitDir, "escape_dir")
		if err := os.Symlink(outsideDir, symDir); err != nil {
			t.Fatal(err)
		}

		rapid.Check(t, func(t *rapid.T) {
			name := "ok_" + rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, "name")
			goodFile := filepath.Join(kitDir, "bin", name)
			if err := os.WriteFile(goodFile, []byte("ok"), 0o600); err != nil {
				t.Fatalf("write good file: %v", err)
			}
			defer func() { _ = os.Remove(goodFile) }()

			if _, err := verifyRelativeKitEntry(kitDir, resolvedKit, "bin/"+name, false); err != nil {
				t.Fatalf("expected regular kit entry to pass, got %v", err)
			}
			if _, err := verifyRelativeKitEntry(kitDir, resolvedKit, "bin/link_file", false); err == nil {
				t.Fatalf("expected symlinked file entry to fail")
			}
			if _, err := verifyRelativeKitEntry(kitDir, resolvedKit, "escape_dir", true); err == nil {
				t.Fatalf("expected symlinked dir entry to fail")
			}
			if _, err := verifyRelativeKitEntry(kitDir, resolvedKit, "escape_dir/secret.txt", false); err == nil {
				t.Fatalf("expected path through symlinked dir to fail")
			}
		})
	})
}

// Regression property test for commit 6ea5049d3 (bug class: go-bounded-regular-nofollow-file-ops).
func TestPropertyKitActive6ea5049d3BoundedRegularNoFollow(t *testing.T) {
	dir := t.TempDir()
	subDir := filepath.Join(dir, "subdir")
	if err := os.MkdirAll(subDir, 0o700); err != nil {
		t.Fatal(err)
	}
	targetFile := filepath.Join(dir, "target.txt")
	if err := os.WriteFile(targetFile, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	symPath := filepath.Join(dir, "link.txt")
	hasSymlink := os.Symlink(targetFile, symPath) == nil

	var seq atomic.Int64
	rapid.Check(t, func(t *rapid.T) {
		n := rapid.IntRange(0, 256).Draw(t, "fileSize")
		limit := rapid.Int64Range(-16, 256).Draw(t, "limit")
		content := rapid.SliceOfN(rapid.Byte(), n, n).Draw(t, "content")

		filePath := filepath.Join(dir, "f-"+strconv.FormatInt(seq.Add(1), 10))
		if err := os.WriteFile(filePath, content, 0o600); err != nil {
			t.Fatalf("write file: %v", err)
		}
		defer func() { _ = os.Remove(filePath) }()

		got, err := readBoundedRegularNoFollow(filePath, limit)
		if limit <= 0 || int64(n) > limit {
			if err == nil {
				t.Fatalf("expected error for n=%d limit=%d, got %d bytes", n, limit, len(got))
			}
		} else {
			if err != nil {
				t.Fatalf("unexpected error for n=%d limit=%d: %v", n, limit, err)
			}
			if !bytes.Equal(got, content) {
				t.Fatalf("content mismatch for n=%d limit=%d", n, limit)
			}
		}

		// Directories and symlinks must always be rejected.
		if _, err := readBoundedRegularNoFollow(subDir, 1024); err == nil {
			t.Fatalf("expected directory read to fail")
		}
		if hasSymlink {
			if _, err := readBoundedRegularNoFollow(symPath, 1024); err == nil {
				t.Fatalf("expected symlink read to fail")
			}
		}
	})
}
