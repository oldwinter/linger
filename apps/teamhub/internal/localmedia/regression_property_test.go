package localmedia

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"

	"pgregory.net/rapid"
)

var allowedMP4BrandsSet = map[string]bool{
	"isom": true, "iso2": true, "iso3": true, "iso4": true,
	"iso5": true, "iso6": true, "mp41": true, "mp42": true,
	"M4V ": true, "avc1": true, "qt  ": true, "MSNV": true,
	"dash": true, "f4v ": true,
}

func genInvalidUTF8String(t *rapid.T, label string) string {
	prefix := rapid.StringMatching(`[a-z0-9 ]{0,8}`).Draw(t, label+"_pre")
	bad := rapid.SampledFrom([]byte{0x80, 0xbf, 0xc0, 0xc1, 0xf5, 0xfe, 0xff}).Draw(t, label+"_bad")
	suffix := rapid.StringMatching(`[a-z0-9 ]{0,8}`).Draw(t, label+"_suf")
	return prefix + string([]byte{bad}) + suffix
}

func genNULString(t *rapid.T, label string) string {
	prefix := rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, label+"_pre")
	suffix := rapid.StringMatching(`[a-z0-9]{0,8}`).Draw(t, label+"_suf")
	return prefix + "\x00" + suffix
}

// Regression commits: 2c5213235, 3f68fbe16
func TestPropertyLoopbackURLTokenScopeSanitizationAndMP4Brands(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		// 1. validGatewayToken: true iff non-empty and every byte > 0x20 && != 0x7f.
		rawTok := string(rapid.SliceOfN(rapid.Byte(), 0, 32).Draw(t, "rawTok"))
		wantTok := len(rawTok) > 0
		for i := range len(rawTok) {
			if rawTok[i] <= 0x20 || rawTok[i] == 0x7f {
				wantTok = false
				break
			}
		}
		if got := validGatewayToken(rawTok); got != wantTok {
			t.Fatalf("validGatewayToken(%q) = %v, want %v", rawTok, got, wantTok)
		}

		// 2. normalizeOwnerScope: trims all fields, requires non-empty TenantID & AgentID, and is idempotent.
		pad := func(label string) string {
			return rapid.SampledFrom([]string{"", " ", "\t", "  \n"}).Draw(t, label)
		}
		scope := OwnerScope{
			TenantID:   pad("tL") + rapid.StringMatching(`[a-z0-9_-]{0,12}`).Draw(t, "tenant") + pad("tR"),
			AgentID:    pad("aL") + rapid.StringMatching(`[a-z0-9_-]{0,12}`).Draw(t, "agent") + pad("aR"),
			ComputerID: pad("cL") + rapid.StringMatching(`[a-z0-9_-]{0,12}`).Draw(t, "comp") + pad("cR"),
		}
		norm, normErr := normalizeOwnerScope(scope)
		if strings.TrimSpace(scope.TenantID) == "" || strings.TrimSpace(scope.AgentID) == "" {
			if !errors.Is(normErr, ErrInvalidInput) {
				t.Fatalf("normalizeOwnerScope(%+v) err = %v, want ErrInvalidInput", scope, normErr)
			}
		} else {
			if normErr != nil {
				t.Fatalf("normalizeOwnerScope(%+v) unexpected err: %v", scope, normErr)
			}
			if norm.TenantID != strings.TrimSpace(scope.TenantID) ||
				norm.AgentID != strings.TrimSpace(scope.AgentID) ||
				norm.ComputerID != strings.TrimSpace(scope.ComputerID) {
				t.Fatalf("normalizeOwnerScope(%+v) = %+v", scope, norm)
			}
			norm2, err2 := normalizeOwnerScope(norm)
			if err2 != nil || norm2 != norm {
				t.Fatalf("normalizeOwnerScope not idempotent: %+v vs %+v (err=%v)", norm, norm2, err2)
			}
		}

		// 3. sanitizeUpstreamMessage: never returns control runes, never exceeds 1024 runes, trimmed.
		rawMsg := rapid.OneOf(
			rapid.StringOfN(rapid.Rune(), 0, 1400, -1),
			rapid.Custom(func(t *rapid.T) string {
				n := rapid.IntRange(1025, 1300).Draw(t, "longMsgLen")
				return strings.Repeat("x", n)
			}),
			rapid.Custom(func(t *rapid.T) string {
				ctrl := rapid.SampledFrom([]rune{'\x00', '\r', '\n', '\t', '\x1b', '\x7f', '\u0085', '\u009f'}).Draw(t, "msgCtrl")
				return "err" + string(ctrl) + "detail"
			}),
		).Draw(t, "rawMsg")
		sanitized := sanitizeUpstreamMessage(rawMsg)
		if strings.ContainsFunc(sanitized, unicode.IsControl) {
			t.Fatalf("sanitizeUpstreamMessage left control rune in %q", sanitized)
		}
		if utf8.RuneCountInString(sanitized) > 1024 {
			t.Fatalf("sanitizeUpstreamMessage exceeded 1024 runes: %d", utf8.RuneCountInString(sanitized))
		}
		if strings.TrimSpace(sanitized) != sanitized {
			t.Fatalf("sanitizeUpstreamMessage left surrounding whitespace: %q", sanitized)
		}

		// 4. validatedLoopbackURL: accepts ONLY http loopback origin with port in [1,65535].
		port := rapid.IntRange(1, 65535).Draw(t, "validPort")
		loopHost := rapid.OneOf(
			rapid.Just("localhost"),
			rapid.Just("[::1]"),
			rapid.Custom(func(t *rapid.T) string {
				b2 := rapid.IntRange(0, 255).Draw(t, "lo2")
				b3 := rapid.IntRange(0, 255).Draw(t, "lo3")
				b4 := rapid.IntRange(1, 254).Draw(t, "lo4")
				return fmt.Sprintf("127.%d.%d.%d", b2, b3, b4)
			}),
		).Draw(t, "loopHost")
		slash := rapid.SampledFrom([]string{"", "/"}).Draw(t, "trailSlash")
		validURL := fmt.Sprintf("http://%s:%d%s", loopHost, port, slash)
		gotURL := validatedLoopbackURL(validURL)
		wantURL := fmt.Sprintf("http://%s:%d", loopHost, port)
		if gotURL != wantURL {
			t.Fatalf("validatedLoopbackURL(%q) = %q, want %q", validURL, gotURL, wantURL)
		}

		// Adversarial invalid loopback URLs must all return "".
		badURL := rapid.OneOf(
			rapid.Just(fmt.Sprintf("https://%s:%d", loopHost, port)),
			rapid.Just(fmt.Sprintf("http://user:pass@%s:%d", loopHost, port)),
			rapid.Just(fmt.Sprintf("http://%s:%d/subpath", loopHost, port)),
			rapid.Just(fmt.Sprintf("http://%s:%d?k=v", loopHost, port)),
			rapid.Just(fmt.Sprintf("http://%s:%d#frag", loopHost, port)),
			rapid.Just(fmt.Sprintf("http://%s", loopHost)),
			rapid.Custom(func(t *rapid.T) string {
				badPort := rapid.OneOf(rapid.IntRange(-10, 0), rapid.IntRange(65536, 99999)).Draw(t, "badPort")
				return fmt.Sprintf("http://127.0.0.1:%d", badPort)
			}),
			rapid.Custom(func(t *rapid.T) string {
				zone := rapid.StringMatching(`[a-z0-9]{1,6}`).Draw(t, "z")
				return fmt.Sprintf("http://[::1%%25%s]:%d", zone, port)
			}),
			rapid.SampledFrom([]string{
				"http://169.254.169.254:8080",
				"http://10.0.0.1:8080",
				"http://93.184.215.14:8080",
				"http://example.com:8080",
				"http://0.0.0.0:8080",
				"http://[::]:8080",
				"http:opaque",
			}),
		).Draw(t, "badURL")
		if got := validatedLoopbackURL(badURL); got != "" {
			t.Fatalf("validatedLoopbackURL(%q) = %q, want empty", badURL, got)
		}

		// 5. isAllowedMP4Brand and detectVideoMimeType enforce exact brand allowlist and ftyp framing.
		brandBytes := rapid.OneOf(
			rapid.SampledFrom([]string{"isom", "iso2", "mp41", "mp42", "M4V ", "avc1", "qt  ", "dash", "heic", "avif", "svg ", "html", "xxxx"}),
			rapid.StringOfN(rapid.RuneFrom([]rune("abcdefghijklmnopqrstuvwxyz0123456789 ")), 4, 4, -1),
		).Draw(t, "brand")
		if got := isAllowedMP4Brand(brandBytes); got != allowedMP4BrandsSet[brandBytes] {
			t.Fatalf("isAllowedMP4Brand(%q) = %v, want %v", brandBytes, got, allowedMP4BrandsSet[brandBytes])
		}

		boxSize := rapid.OneOf(
			rapid.SampledFrom([]uint32{0, 4, 8, 11, 12, 13, 14, 15, 16, 20, 24, 64}),
			rapid.Uint32Range(0, 128),
		).Draw(t, "boxSize")
		payloadLen := rapid.IntRange(12, 64).Draw(t, "payloadLen")
		buf := make([]byte, payloadLen)
		binary.BigEndian.PutUint32(buf[0:4], boxSize)
		copy(buf[4:8], "ftyp")
		copy(buf[8:12], brandBytes)

		gotMime, gotOK := detectVideoMimeType(buf)
		wantMP4 := boxSize >= 12 && boxSize%4 == 0 && int(boxSize) <= len(buf) && allowedMP4BrandsSet[brandBytes]
		if wantMP4 {
			if !gotOK || gotMime != "video/mp4" {
				t.Fatalf("detectVideoMimeType(box=%d len=%d brand=%q) = (%q, %v), want (video/mp4, true)",
					boxSize, len(buf), brandBytes, gotMime, gotOK)
			}
		} else if gotOK {
			// Verify it could not accidentally be a WebM header when boxSize starts with EBML magic.
			isWebM := buf[0] == 0x1A && buf[1] == 0x45 && buf[2] == 0xDF && buf[3] == 0xA3
			if !isWebM || gotMime != "video/webm" {
				t.Fatalf("detectVideoMimeType(box=%d len=%d brand=%q) unexpectedly accepted as %q",
					boxSize, len(buf), brandBytes, gotMime)
			}
		}
	})
}

// Regression commits: 3f68fbe16
func TestPropertyGenerateValidationLoopbackClientAndSlotBounds(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		// 1. GenerateImageRequest & GenerateVideoRequest reject invalid UTF-8 / NUL prompts,
		//    non-finite or out-of-[0,30] guidance, and out-of-range video NumFrames.
		badText := rapid.OneOf(
			rapid.Custom(func(t *rapid.T) string { return genInvalidUTF8String(t, "utf8") }),
			rapid.Custom(func(t *rapid.T) string { return genNULString(t, "nul") }),
		).Draw(t, "badText")

		if _, err := validateGenerateRequest(GenerateImageRequest{
			Model: PresetFlux2Klein4B, Prompt: badText,
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("validateGenerateRequest(bad prompt %q) err = %v, want ErrInvalidInput", badText, err)
		}
		if _, err := validateGenerateRequest(GenerateImageRequest{
			Model: PresetFlux2Klein4B, Prompt: "valid prompt", NegativePrompt: badText,
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("validateGenerateRequest(bad neg %q) err = %v, want ErrInvalidInput", badText, err)
		}
		if _, err := validateGenerateVideoRequest(GenerateVideoRequest{
			Model: PresetWan21T2V13B, Prompt: badText,
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("validateGenerateVideoRequest(bad prompt %q) err = %v, want ErrInvalidInput", badText, err)
		}
		if _, err := validateGenerateVideoRequest(GenerateVideoRequest{
			Model: PresetWan21T2V13B, Prompt: "valid prompt", NegativePrompt: badText,
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("validateGenerateVideoRequest(bad neg %q) err = %v, want ErrInvalidInput", badText, err)
		}

		// Guidance bounds: finite [0, 30] accepted, NaN/+Inf/-Inf/<0/>30 rejected.
		guidance := rapid.OneOf(
			rapid.Float64Range(-100, 100),
			rapid.SampledFrom([]float64{math.NaN(), math.Inf(1), math.Inf(-1), -0.0001, 0, 15.5, 30, 30.0001}),
		).Draw(t, "guidance")
		gCopy := guidance
		wantGuidanceOK := !math.IsNaN(guidance) && !math.IsInf(guidance, 0) && guidance >= 0 && guidance <= 30
		_, imgErr := validateGenerateRequest(GenerateImageRequest{
			Model: PresetFlux2Klein4B, Prompt: "clean lamp", Guidance: &gCopy,
		})
		if wantGuidanceOK != (imgErr == nil) {
			t.Fatalf("validateGenerateRequest(guidance=%v) err = %v, wantOK=%v", guidance, imgErr, wantGuidanceOK)
		}
		if !wantGuidanceOK && !errors.Is(imgErr, ErrInvalidInput) {
			t.Fatalf("validateGenerateRequest(bad guidance=%v) err = %v, want ErrInvalidInput", guidance, imgErr)
		}

		// Video NumFrames bounds: 0 or [5, MaxVideoDurationSeconds*MaxVideoFPS+1].
		maxFrames := MaxVideoDurationSeconds*MaxVideoFPS + 1
		numFrames := rapid.OneOf(
			rapid.IntRange(-20, maxFrames+40),
			rapid.SampledFrom([]int{-1, 0, 1, 4, 5, maxFrames, maxFrames + 1}),
		).Draw(t, "numFrames")
		wantFramesOK := numFrames == 0 || (numFrames >= 5 && numFrames <= maxFrames)
		_, vidErr := validateGenerateVideoRequest(GenerateVideoRequest{
			Model: PresetWan21T2V13B, Prompt: "calm ocean", NumFrames: numFrames,
		})
		if wantFramesOK != (vidErr == nil) {
			t.Fatalf("validateGenerateVideoRequest(numFrames=%d) err = %v, wantOK=%v", numFrames, vidErr, wantFramesOK)
		}
		if !wantFramesOK && !errors.Is(vidErr, ErrInvalidInput) {
			t.Fatalf("validateGenerateVideoRequest(bad numFrames=%d) err = %v, want ErrInvalidInput", numFrames, vidErr)
		}

		// 2. wrapLoopbackHTTPClient enforces no-redirect, no-proxy, header limit, and does not mutate caller client.
		callerIdle := rapid.IntRange(0, 200).Draw(t, "callerIdle")
		callerTransport := &http.Transport{
			Proxy:        http.ProxyFromEnvironment,
			MaxIdleConns: callerIdle,
		}
		callerCheckCalled := false
		callerClient := &http.Client{
			Timeout:   3 * time.Second,
			Transport: callerTransport,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				callerCheckCalled = true
				return nil
			},
		}
		wrapped := wrapLoopbackHTTPClient(callerClient, 5*time.Second)
		if err := wrapped.CheckRedirect(nil, nil); !errors.Is(err, http.ErrUseLastResponse) {
			t.Fatalf("wrapped CheckRedirect = %v, want http.ErrUseLastResponse", err)
		}
		if callerCheckCalled {
			t.Fatal("wrapped CheckRedirect invoked caller callback")
		}
		if err := callerClient.CheckRedirect(nil, nil); err != nil || !callerCheckCalled {
			t.Fatal("wrapLoopbackHTTPClient mutated caller CheckRedirect")
		}
		wtr, ok := wrapped.Transport.(*http.Transport)
		if !ok {
			t.Fatalf("wrapped transport = %T, want *http.Transport", wrapped.Transport)
		}
		if wtr.Proxy != nil || wtr.MaxResponseHeaderBytes != localMediaMaxResponseHeaderBytes ||
			wtr.MaxIdleConns <= 0 || wtr.MaxIdleConns > 16 {
			t.Fatalf("wrapped transport hardening broken: proxy=%v maxHdr=%d maxIdle=%d",
				wtr.Proxy != nil, wtr.MaxResponseHeaderBytes, wtr.MaxIdleConns)
		}
		if callerTransport.Proxy == nil || callerTransport.MaxIdleConns != callerIdle {
			t.Fatal("wrapLoopbackHTTPClient mutated caller transport")
		}

		// dialLoopbackOnly refuses non-loopback and zoned IP addresses immediately.
		dial := dialLoopbackOnly(nil)
		nonLoopAddr := rapid.OneOf(
			rapid.Custom(func(t *rapid.T) string {
				o1 := rapid.SampledFrom([]int{10, 172, 192, 169, 93, 8, 1}).Draw(t, "o1")
				o2 := rapid.IntRange(0, 255).Draw(t, "o2")
				o3 := rapid.IntRange(0, 255).Draw(t, "o3")
				o4 := rapid.IntRange(1, 254).Draw(t, "o4")
				ip := netip.AddrFrom4([4]byte{byte(o1), byte(o2), byte(o3), byte(o4)})
				return ip.String() + ":" + strconv.Itoa(rapid.IntRange(1, 65535).Draw(t, "p"))
			}),
			rapid.Custom(func(t *rapid.T) string {
				z := rapid.StringMatching(`[a-z0-9]{1,6}`).Draw(t, "dz")
				return "[::1%" + z + "]:8080"
			}),
			rapid.SampledFrom([]string{"[2606:4700::1111]:80", "[fe80::1]:80", "bad-addr-no-port"}),
		).Draw(t, "nonLoopAddr")
		conn, dialErr := dial(context.Background(), "tcp", nonLoopAddr)
		if conn != nil {
			_ = conn.Close()
		}
		if dialErr == nil {
			t.Fatalf("dialLoopbackOnly allowed non-loopback address %q", nonLoopAddr)
		}

		// 3. acquireGenerationSlot enforces exact MaxConcurrentRequests capacity under concurrency.
		capSlots := rapid.IntRange(1, 8).Draw(t, "capSlots")
		svc := NewService(Config{MaxConcurrentRequests: capSlots})
		workers := capSlots + rapid.IntRange(1, 6).Draw(t, "extraWorkers")

		var active atomic.Int32
		var peak atomic.Int32
		var rejected atomic.Int32
		gate := make(chan struct{})
		var attempted sync.WaitGroup
		attempted.Add(workers)
		var wg sync.WaitGroup
		wg.Add(workers)
		for range workers {
			go func() {
				defer wg.Done()
				release, err := svc.acquireGenerationSlot()
				if err != nil {
					if !errors.Is(err, ErrTooManyRequests) {
						t.Errorf("unexpected slot error: %v", err)
					}
					rejected.Add(1)
					attempted.Done()
					return
				}
				cur := active.Add(1)
				for {
					prev := peak.Load()
					if cur <= prev || peak.CompareAndSwap(prev, cur) {
						break
					}
				}
				attempted.Done()
				<-gate
				active.Add(-1)
				release()
			}()
		}
		attempted.Wait()
		// Any additional synchronous attempt while full MUST fail with ErrTooManyRequests.
		if _, err := svc.acquireGenerationSlot(); !errors.Is(err, ErrTooManyRequests) {
			close(gate)
			wg.Wait()
			t.Fatalf("acquireGenerationSlot while full err = %v, want ErrTooManyRequests", err)
		}
		close(gate)
		wg.Wait()

		if int(peak.Load()) > capSlots {
			t.Fatalf("peak active slots %d exceeded capacity %d", peak.Load(), capSlots)
		}
		if int(rejected.Load()) != workers-capSlots {
			t.Fatalf("rejected = %d, want %d", rejected.Load(), workers-capSlots)
		}
		// After all releases, full capacity must be available again.
		releases := make([]func(), 0, capSlots)
		for range capSlots {
			rel, err := svc.acquireGenerationSlot()
			if err != nil {
				t.Fatalf("post-release acquireGenerationSlot failed: %v", err)
			}
			releases = append(releases, rel)
		}
		for _, rel := range releases {
			rel()
		}
	})
}

// Regression commits: 3f68fbe16
func TestPropertyDescriptorFileSecurity(t *testing.T) {
	t.Parallel()

	baseDir := t.TempDir()
	var counter atomic.Int64

	rapid.Check(t, func(t *rapid.T) {
		iterDir := filepath.Join(baseDir, fmt.Sprintf("i%d", counter.Add(1)))
		if err := os.MkdirAll(iterDir, 0o700); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.RemoveAll(iterDir) }()

		payload := rapid.SliceOfN(rapid.Byte(), 0, 256).Draw(t, "payload")
		maxBytes := int64(rapid.IntRange(1, 300).Draw(t, "maxBytes"))

		// Valid owner-only regular file round-trips iff len(payload) <= maxBytes.
		goodPath := filepath.Join(iterDir, "gateway.json")
		if err := os.WriteFile(goodPath, payload, 0o600); err != nil {
			t.Fatal(err)
		}
		if runtime.GOOS != "windows" {
			ownerPerm := os.FileMode(rapid.SampledFrom([]uint32{0o600, 0o400}).Draw(t, "ownerPerm"))
			if err := os.Chmod(goodPath, ownerPerm); err != nil {
				t.Fatal(err)
			}
		}

		got, err := readDescriptorFile(goodPath, maxBytes)
		if int64(len(payload)) <= maxBytes {
			if err != nil || !bytes.Equal(got, payload) {
				t.Fatalf("readDescriptorFile(valid len=%d max=%d) = (len=%d, %v), want exact round-trip",
					len(payload), maxBytes, len(got), err)
			}
		} else {
			if !errors.Is(err, errDescriptorInsecure) {
				t.Fatalf("readDescriptorFile(oversized len=%d max=%d) err = %v, want errDescriptorInsecure",
					len(payload), maxBytes, err)
			}
		}

		// Non-positive maxBytes always fails.
		nonPosMax := int64(rapid.IntRange(-100, 0).Draw(t, "nonPosMax"))
		if _, err := readDescriptorFile(goodPath, nonPosMax); !errors.Is(err, errDescriptorInsecure) {
			t.Fatalf("readDescriptorFile(maxBytes=%d) err = %v, want errDescriptorInsecure", nonPosMax, err)
		}

		// Relative path always fails.
		relPath := rapid.StringMatching(`[a-z0-9_.-]{1,12}`).Draw(t, "relPath")
		if _, err := readDescriptorFile(relPath, MaxDescriptorBytes); !errors.Is(err, errDescriptorInsecure) {
			t.Fatalf("readDescriptorFile(relative %q) err = %v, want errDescriptorInsecure", relPath, err)
		}

		// Path containing NUL or ".." traversal segment always fails.
		if _, err := readDescriptorFile(goodPath+"\x00", MaxDescriptorBytes); !errors.Is(err, errDescriptorInsecure) {
			t.Fatalf("readDescriptorFile(NUL path) err = %v, want errDescriptorInsecure", err)
		}
		traversalPath := filepath.Join(iterDir, "sub") + string(os.PathSeparator) + ".." + string(os.PathSeparator) + "gateway.json"
		if _, err := readDescriptorFile(traversalPath, MaxDescriptorBytes); !errors.Is(err, errDescriptorInsecure) {
			t.Fatalf("readDescriptorFile(traversal %q) err = %v, want errDescriptorInsecure", traversalPath, err)
		}

		// Directory path always fails with errDescriptorInsecure.
		if _, err := readDescriptorFile(iterDir, MaxDescriptorBytes); !errors.Is(err, errDescriptorInsecure) {
			t.Fatalf("readDescriptorFile(dir) err = %v, want errDescriptorInsecure", err)
		}

		// Symlink to valid file always fails.
		linkPath := filepath.Join(iterDir, "link.json")
		if err := os.Symlink(goodPath, linkPath); err == nil {
			if _, err := readDescriptorFile(linkPath, MaxDescriptorBytes); err == nil {
				t.Fatal("readDescriptorFile followed symlink")
			}
		}

		// On Unix, any group/other permission bit (perm & 0o077 != 0) fails with errDescriptorInsecure.
		if runtime.GOOS != "windows" {
			extraPerm := os.FileMode(rapid.IntRange(1, 0o77).Draw(t, "extraPerm"))
			insecurePath := filepath.Join(iterDir, "insecure.json")
			if err := os.WriteFile(insecurePath, []byte(`{"url":"http://127.0.0.1:8080","token":"t"}`), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(insecurePath, 0o600|extraPerm); err != nil {
				t.Fatal(err)
			}
			if _, err := readDescriptorFile(insecurePath, MaxDescriptorBytes); !errors.Is(err, errDescriptorInsecure) {
				t.Fatalf("readDescriptorFile(perm=%#o) err = %v, want errDescriptorInsecure", 0o600|extraPerm, err)
			}
		}
	})
}
