package account

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"image"
	"image/jpeg"
	"image/png"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

func TestPasswordHashAndVerifySecurityBounds(t *testing.T) {
	t.Parallel()
	if _, err := HashPassword(""); err == nil {
		t.Fatal("HashPassword accepted empty password")
	}
	if _, err := HashPassword(strings.Repeat("a", PasswordMaxBytes+1)); err == nil {
		t.Fatal("HashPassword accepted password exceeding PasswordMaxBytes")
	}
	validHash, err := HashPassword("correct horse battery staple")
	if err != nil {
		t.Fatalf("HashPassword valid: %v", err)
	}
	if ok, err := VerifyPassword(strings.Repeat("a", PasswordMaxBytes+1), validHash); err == nil || ok {
		t.Fatalf("VerifyPassword accepted oversized password: ok=%v err=%v", ok, err)
	}

	// Low-cost integration fixture hash format remains supported.
	lowCostSalt := base64.RawStdEncoding.EncodeToString(bytes.Repeat([]byte{1}, 16))
	lowCostKey := base64.RawStdEncoding.EncodeToString(bytes.Repeat([]byte{2}, 32))
	lowCostHash := fmt.Sprintf("$argon2id$v=19$m=64,t=1,p=1$%s$%s", lowCostSalt, lowCostKey)
	if _, err := VerifyPassword("anything", lowCostHash); err != nil {
		t.Fatalf("valid low-cost Argon2id hash failed to parse: %v", err)
	}

	shortSalt := base64.RawStdEncoding.EncodeToString([]byte("1234567"))
	longSalt := base64.RawStdEncoding.EncodeToString(bytes.Repeat([]byte{1}, 65))
	oneByteKey := base64.RawStdEncoding.EncodeToString([]byte{0xab})
	longKey := base64.RawStdEncoding.EncodeToString(bytes.Repeat([]byte{2}, 65))

	malformed := []struct {
		name string
		hash string
	}{
		{"non-empty prefix", "prefix" + validHash},
		{"trailing param garbage", fmt.Sprintf("$argon2id$v=19$m=64,t=1,p=1,extra$%s$%s", lowCostSalt, lowCostKey)},
		{"leading zero param", fmt.Sprintf("$argon2id$v=19$m=064,t=1,p=1$%s$%s", lowCostSalt, lowCostKey)},
		{"plus sign param", fmt.Sprintf("$argon2id$v=19$m=+64,t=1,p=1$%s$%s", lowCostSalt, lowCostKey)},
		{"newline in salt", fmt.Sprintf("$argon2id$v=19$m=64,t=1,p=1$%s\n$%s", lowCostSalt, lowCostKey)},
		{"short salt", fmt.Sprintf("$argon2id$v=19$m=64,t=1,p=1$%s$%s", shortSalt, lowCostKey)},
		{"long salt", fmt.Sprintf("$argon2id$v=19$m=64,t=1,p=1$%s$%s", longSalt, lowCostKey)},
		{"one-byte key", fmt.Sprintf("$argon2id$v=19$m=64,t=1,p=1$%s$%s", lowCostSalt, oneByteKey)},
		{"oversized key", fmt.Sprintf("$argon2id$v=19$m=64,t=1,p=1$%s$%s", lowCostSalt, longKey)},
		{"oversized encoded hash", validHash + strings.Repeat("A", maxEncodedHashBytes)},
	}
	for _, tc := range malformed {
		t.Run(tc.name, func(t *testing.T) {
			if ok, err := VerifyPassword("anything", tc.hash); err == nil || ok {
				t.Fatalf("VerifyPassword accepted malformed hash %q: ok=%v err=%v", tc.name, ok, err)
			}
		})
	}
}

func TestHashLimiterIdempotentReleaseCanceledCtxAndConcurrency(t *testing.T) {
	t.Parallel()
	// Constructor clamps non-positive permits and negative wait without panicking.
	clamped := NewHashLimiter(0, -time.Second)
	rel, err := clamped.Acquire(context.Background())
	if err != nil {
		t.Fatalf("clamped limiter Acquire: %v", err)
	}
	if _, err := clamped.Acquire(context.Background()); !errors.Is(err, ErrHashBusy) {
		t.Fatalf("clamped limiter second Acquire = %v, want ErrHashBusy", err)
	}
	// Double release must not block or corrupt capacity.
	rel()
	rel()
	rel()

	// Nil limiter fails closed without panicking.
	var nilLimiter *HashLimiter
	if _, err := nilLimiter.Acquire(context.Background()); !errors.Is(err, ErrHashBusy) {
		t.Fatalf("nil limiter Acquire = %v, want ErrHashBusy", err)
	}

	// Already-canceled context must never win the select race even when permits are free.
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	freeLimiter := NewHashLimiter(4, time.Second)
	for i := 0; i < 100; i++ {
		if rel, err := freeLimiter.Acquire(canceledCtx); !errors.Is(err, context.Canceled) {
			if rel != nil {
				rel()
			}
			t.Fatalf("iteration %d: canceled context acquired permit: err=%v", i, err)
		}
	}

	// Double release by one goroutine must never steal another goroutine's active permit.
	twoLimiter := NewHashLimiter(2, 10*time.Millisecond)
	r1, err := twoLimiter.Acquire(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	r2, err := twoLimiter.Acquire(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	r1()
	r1() // second call must be a no-op, not steal r2's permit
	r3, err := twoLimiter.Acquire(context.Background())
	if err != nil {
		t.Fatalf("expected 1 free permit after r1 release: %v", err)
	}
	if _, err := twoLimiter.Acquire(context.Background()); !errors.Is(err, ErrHashBusy) {
		t.Fatalf("double release leaked extra permit: err=%v", err)
	}
	r3()
	r2()

	// High-concurrency -race stress check.
	const maxConcurrent = 3
	stress := NewHashLimiter(maxConcurrent, 200*time.Millisecond)
	var active atomic.Int32
	var peak atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			release, err := stress.Acquire(context.Background())
			if err != nil {
				return
			}
			defer func() {
				active.Add(-1)
				release()
				release()
			}()
			cur := active.Add(1)
			for {
				prev := peak.Load()
				if cur <= prev || peak.CompareAndSwap(prev, cur) {
					break
				}
			}
			time.Sleep(time.Millisecond)
		}()
	}
	wg.Wait()
	if peak.Load() > maxConcurrent {
		t.Fatalf("peak concurrency = %d, exceeded limit %d", peak.Load(), maxConcurrent)
	}
}

func appendPNGChunk(dst []byte, chunkType string, payload []byte) []byte {
	var lenBuf [4]byte
	binary.BigEndian.PutUint32(lenBuf[:], uint32(len(payload)))
	dst = append(dst, lenBuf[:]...)
	dst = append(dst, chunkType...)
	dst = append(dst, payload...)
	crc := crc32.NewIEEE()
	_, _ = crc.Write([]byte(chunkType))
	_, _ = crc.Write(payload)
	var crcBuf [4]byte
	binary.BigEndian.PutUint32(crcBuf[:], crc.Sum32())
	dst = append(dst, crcBuf[:]...)
	return dst
}

func insertPNGChunkBeforeIEND(t *testing.T, rawPNG []byte, chunkType string, payload []byte) []byte {
	t.Helper()
	// IEND chunk is always the final 12 bytes of a valid Go-encoded PNG.
	if len(rawPNG) < 20 {
		t.Fatalf("PNG too short: %d", len(rawPNG))
	}
	iendStart := len(rawPNG) - 12
	out := make([]byte, 0, len(rawPNG)+12+len(payload))
	out = append(out, rawPNG[:iendStart]...)
	out = appendPNGChunk(out, chunkType, payload)
	out = append(out, rawPNG[iendStart:]...)
	return out
}

func insertJPEGSegmentAfterSOI(rawJPEG []byte, marker byte, payload []byte) []byte {
	out := make([]byte, 0, len(rawJPEG)+4+len(payload))
	out = append(out, rawJPEG[:2]...)
	out = append(out, 0xff, marker)
	var segLen [2]byte
	binary.BigEndian.PutUint16(segLen[:], uint16(len(payload)+2))
	out = append(out, segLen[:]...)
	out = append(out, payload...)
	out = append(out, rawJPEG[2:]...)
	return out
}

func TestProfileImageSecurityBoundaries(t *testing.T) {
	t.Parallel()
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, image.NewRGBA(image.Rect(0, 0, 4, 4))); err != nil {
		t.Fatal(err)
	}
	cleanPNG := pngBuf.Bytes()
	cleanPNGURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(cleanPNG)

	var jpegBuf bytes.Buffer
	if err := jpeg.Encode(&jpegBuf, image.NewRGBA(image.Rect(0, 0, 4, 4)), &jpeg.Options{Quality: 85}); err != nil {
		t.Fatal(err)
	}
	cleanJPEG := jpegBuf.Bytes()
	cleanJPEGURL := "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(cleanJPEG)

	// Clean PNG and JPEG pass through unchanged.
	if got, ok := normalizeProfileImage(cleanPNGURL); !ok || got != cleanPNGURL {
		t.Fatalf("clean PNG rejected or modified: ok=%v", ok)
	}
	if got, ok := normalizeProfileImage(cleanJPEGURL); !ok || got != cleanJPEGURL {
		t.Fatalf("clean JPEG rejected or modified: ok=%v", ok)
	}

	// Base64 CR/LF smuggling must be rejected.
	smuggled := cleanPNGURL[:30] + "\r\n" + cleanPNGURL[30:]
	if validProfileImage(smuggled) {
		t.Fatal("base64 CRLF smuggled profile image was accepted")
	}

	// Polyglot trailing bytes after PNG IEND and JPEG EOI must be rejected.
	polyPNG := append(append([]byte(nil), cleanPNG...), []byte("<script>alert(1)</script>")...)
	if validProfileImage("data:image/png;base64," + base64.StdEncoding.EncodeToString(polyPNG)) {
		t.Fatal("PNG with trailing polyglot payload after IEND was accepted")
	}
	polyJPEG := append(append([]byte(nil), cleanJPEG...), []byte("<script>alert(1)</script>")...)
	if validProfileImage("data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(polyJPEG)) {
		t.Fatal("JPEG with trailing polyglot payload after EOI was accepted")
	}

	// APNG animated chunks must be rejected.
	apngBytes := insertPNGChunkBeforeIEND(t, cleanPNG, "acTL", []byte{0, 0, 0, 2, 0, 0, 0, 0})
	if validProfileImage("data:image/png;base64," + base64.StdEncoding.EncodeToString(apngBytes)) {
		t.Fatal("APNG animated PNG was accepted")
	}

	// 16-bit RGBA64 2048x2048 decompression memory bomb (~33.5 MiB decoded) must be rejected.
	// Synthesize a valid PNG container with a 2048x2048 16-bit RGBA IHDR so
	// inspectPNG + image.DecodeConfig enforce the decoded-RAM cap without
	// allocating & compressing 33.5 MiB of raw pixels under -race.
	var ihdr [13]byte
	binary.BigEndian.PutUint32(ihdr[0:4], 2048)
	binary.BigEndian.PutUint32(ihdr[4:8], 2048)
	ihdr[8] = 16 // 16-bit sample depth
	ihdr[9] = 6  // truecolor with alpha (RGBA64)
	bombBytes := append([]byte(nil), pngSignature...)
	bombBytes = appendPNGChunk(bombBytes, "IHDR", ihdr[:])
	bombBytes = appendPNGChunk(bombBytes, "IEND", nil)
	bombURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(bombBytes)
	if len(bombURL) > maxProfileImageDataURLBytes {
		t.Fatalf("expected RGBA64 PNG header fixture to stay under URL cap, got %d", len(bombURL))
	}
	if validProfileImage(bombURL) {
		t.Fatal("16-bit 2048x2048 RGBA64 PNG decompression bomb was accepted")
	}

	// PNG tEXt metadata and JPEG EXIF/COM metadata must be stripped on patch.
	pngWithText := insertPNGChunkBeforeIEND(t, cleanPNG, "tEXt", []byte("Comment\x00SECRET_EXIF_XSS_<script>"))
	pngWithTextURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(pngWithText)
	nextPNG, err := applyPatch(record{Name: "Alice"}, Patch{AvatarImage: &pngWithTextURL})
	if err != nil {
		t.Fatalf("PNG with metadata failed patch: %v", err)
	}
	_, encPNG, _ := strings.Cut(nextPNG.AvatarImage, ",")
	decodedSanitizedPNG, err := base64.StdEncoding.DecodeString(encPNG)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(decodedSanitizedPNG, []byte("SECRET_EXIF_XSS")) || bytes.Contains(decodedSanitizedPNG, []byte("tEXt")) {
		t.Fatal("PNG tEXt metadata was not stripped during normalization")
	}

	jpegWithExif := insertJPEGSegmentAfterSOI(cleanJPEG, 0xe1, []byte("Exif\x00\x00GPS_PRIVATE_COORD"))
	jpegWithExif = insertJPEGSegmentAfterSOI(jpegWithExif, 0xfe, []byte("<script>comment</script>"))
	jpegWithExifURL := "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(jpegWithExif)
	nextJPEG, err := applyPatch(record{Name: "Alice"}, Patch{BackgroundImage: &jpegWithExifURL})
	if err != nil {
		t.Fatalf("JPEG with EXIF failed patch: %v", err)
	}
	_, encJPEG, _ := strings.Cut(nextJPEG.BackgroundImage, ",")
	decodedSanitizedJPEG, err := base64.StdEncoding.DecodeString(encJPEG)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(decodedSanitizedJPEG, []byte("GPS_PRIVATE_COORD")) || bytes.Contains(decodedSanitizedJPEG, []byte("<script>")) {
		t.Fatal("JPEG EXIF/COM metadata was not stripped during normalization")
	}
}

func TestProfileEmailAndSessionFailClosedBoundaries(t *testing.T) {
	t.Parallel()
	// Control characters and NUL bytes rejected in Name/Org; NUL/non-whitespace controls rejected in Bio.
	badName := "Alice\x00Admin"
	if _, err := applyPatch(record{Name: "Alice"}, Patch{Name: &badName}); !errors.Is(err, ErrProfileInvalid) {
		t.Fatalf("NUL in name accepted: %v", err)
	}
	crlfName := "Alice\r\nInjected"
	if _, err := applyPatch(record{Name: "Alice"}, Patch{Name: &crlfName}); !errors.Is(err, ErrProfileInvalid) {
		t.Fatalf("CRLF in name accepted: %v", err)
	}
	badOrg := "Acme\nCorp"
	if _, err := applyPatch(record{Name: "Alice"}, Patch{Organization: &badOrg}); !errors.Is(err, ErrProfileInvalid) {
		t.Fatalf("newline in organization accepted: %v", err)
	}
	badBio := "Line 1\x00Line 2"
	if _, err := applyPatch(record{Name: "Alice"}, Patch{Bio: &badBio}); !errors.Is(err, ErrProfileInvalid) {
		t.Fatalf("NUL in bio accepted: %v", err)
	}
	goodBio := "Line 1\n\tLine 2"
	if _, err := applyPatch(record{Name: "Alice"}, Patch{Bio: &goodBio}); err != nil {
		t.Fatalf("multiline bio rejected: %v", err)
	}

	// Email normalization and login validation reject CRLF, NUL, invalid UTF-8, and oversized labels.
	for _, badEmail := range []string{
		"\r\nalice@example.com\r\n",
		"alice\x00@example.com",
		"alice\xff@example.com",
		strings.Repeat(" ", 1100) + "alice@example.com",
		strings.Repeat("\u4e2d", 41) + "@example.com", // 123 bytes > MaxNameBytes
		"alice@" + strings.Repeat("a", 64) + ".com",
	} {
		if _, err := ValidateLoginEmail(badEmail); !errors.Is(err, ErrInvalidEmail) {
			t.Errorf("ValidateLoginEmail(%q) err=%v, want ErrInvalidEmail", badEmail, err)
		}
	}

	// Nil/empty fail-closed guards on Sessions, Lifecycle, ProfileService, and PublishTenantChange.
	sessions := NewSessionsWithMaxLifetime(nil, -time.Second)
	if sessions.maxLifetime.Microseconds <= 0 {
		t.Fatal("NewSessionsWithMaxLifetime failed to clamp non-positive lifetime")
	}
	if _, err := sessions.AccountByEmail(context.Background(), "alice@example.com"); err == nil {
		t.Fatal("nil-pool AccountByEmail unexpectedly succeeded")
	}
	if _, err := (&Sessions{}).Active(context.Background(), []byte("abc")); err == nil {
		t.Fatal("unconfigured Active unexpectedly succeeded")
	}
	if _, err := (&Sessions{}).Renew(context.Background(), []byte("abc"), -time.Second); err == nil {
		t.Fatal("unconfigured Renew unexpectedly succeeded")
	}
	if _, err := NewLifecycle(nil).ChangeEmail(context.Background(), EmailChange{}); err == nil {
		t.Fatal("nil-pool ChangeEmail unexpectedly succeeded")
	}
	if err := NewLifecycle(nil).ChangePassword(context.Background(), PasswordChange{}); err == nil {
		t.Fatal("nil-pool ChangePassword unexpectedly succeeded")
	}
	if _, err := CreateOwner(context.Background(), nil, "alice@example.com", "correct-horse-battery"); err == nil {
		t.Fatal("nil-pool CreateOwner unexpectedly succeeded")
	}
	if err := SetPassword(context.Background(), nil, "alice@example.com", "correct-horse-battery"); err == nil {
		t.Fatal("nil-pool SetPassword unexpectedly succeeded")
	}
	if _, err := NewProfileService(nil).GetActor(context.Background(), "t1", "a1"); err == nil {
		t.Fatal("nil-pool ProfileService.GetActor unexpectedly succeeded")
	}
	if err := PublishTenantChange(context.Background(), nil, "tenant_1", "tenant.directory.changed"); err == nil {
		t.Fatal("nil-queries PublishTenantChange unexpectedly succeeded")
	}
	if validPasswordChange(PasswordChange{AccountID: "acct\x001", SessionID: "s1", CurrentPassword: "x", NewPassword: "validpassword"}) {
		t.Fatal("NUL in AccountID passed validPasswordChange")
	}
	if validEmailChangePassword(EmailChange{AccountID: "acct1", SessionID: "s\x001", CurrentPassword: "x"}) {
		t.Fatal("NUL in SessionID passed validEmailChangePassword")
	}
	// Ensure sentinel error compatibility.
	_ = pgx.ErrNoRows
}
