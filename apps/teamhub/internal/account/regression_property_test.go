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
	"image/color"
	"image/jpeg"
	"image/png"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
	"pgregory.net/rapid"
)

// Regression commits: 0b90428a6
func TestPropertyEmailNormalizationAndRFCDomainBounds(t *testing.T) {
	t.Parallel()

	t.Run("ValidateLoginEmail_valid_normalization_and_idempotence", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			local := rapid.StringMatching(`[A-Za-z0-9][A-Za-z0-9._+-]{0,40}[A-Za-z0-9]`).Filter(func(s string) bool {
				return !strings.Contains(s, "..")
			}).Draw(t, "local")
			labelCount := rapid.IntRange(2, 4).Draw(t, "labelCount")
			labels := make([]string, labelCount)
			for i := range labelCount {
				labels[i] = rapid.StringMatching(`[A-Za-z0-9]{1,20}`).Draw(t, fmt.Sprintf("label_%d", i))
			}
			domain := strings.Join(labels, ".")
			padL := strings.Repeat(" ", rapid.IntRange(0, 8).Draw(t, "padL"))
			padR := strings.Repeat(" ", rapid.IntRange(0, 8).Draw(t, "padR"))
			raw := padL + local + "@" + domain + padR

			got, err := ValidateLoginEmail(raw)
			if err != nil {
				t.Fatalf("ValidateLoginEmail(%q) rejected valid email: %v", raw, err)
			}
			want := strings.ToLower(strings.TrimSpace(raw))
			if got != want {
				t.Fatalf("ValidateLoginEmail(%q) = %q, want %q", raw, got, want)
			}

			// Idempotence under re-validation.
			got2, err2 := ValidateLoginEmail(got)
			if err2 != nil || got2 != got {
				t.Fatalf("ValidateLoginEmail not idempotent: %q -> %q (err=%v)", got, got2, err2)
			}
		})
	})

	t.Run("ValidateLoginEmail_adversarial_rejection", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			kind := rapid.IntRange(0, 10).Draw(t, "invalidKind")
			var bad string
			switch kind {
			case 0:
				// Invalid UTF-8 bytes.
				bad = "alice\xff@example.com"
			case 1:
				// NUL or ASCII control character.
				ctrl := rapid.SampledFrom([]string{"\x00", "\r", "\n", "\t", "\x07", "\x1f", "\x7f"}).Draw(t, "ctrl")
				bad = "alice" + ctrl + "@example.com"
			case 2:
				// Raw byte cap > 1024 even with benign whitespace padding.
				extra := rapid.IntRange(1, 100).Draw(t, "extraWS")
				bad = strings.Repeat(" ", maxRawEmailBytes+extra) + "a@b.co"
			case 3:
				// Normalized length > 320.
				bad = strings.Repeat("a", 80) + "@" + strings.Repeat("b", 60) + "." + strings.Repeat("c", 60) + "." + strings.Repeat("d", 60) + "." + strings.Repeat("e", 60) + ".com"
			case 4:
				// Zero or multiple '@'.
				bad = rapid.SampledFrom([]string{"alice.example.com", "a@b@example.com", "@example.com", "alice@"}).Draw(t, "badAt")
			case 5:
				// Internal whitespace.
				bad = "ali ce@example.com"
			case 6:
				// Domain > 253 bytes (with each label <= 63 bytes).
				bad = "a@" + strings.Repeat("x", 60) + "." + strings.Repeat("y", 60) + "." + strings.Repeat("z", 60) + "." + strings.Repeat("w", 60) + "." + strings.Repeat("v", 20)
			case 7:
				// DNS label > 63 bytes.
				labelLen := rapid.IntRange(64, 90).Draw(t, "longLabel")
				bad = "alice@" + strings.Repeat("a", labelLen) + ".com"
			case 8:
				// Missing dot, leading/trailing dot, or consecutive dots in domain.
				bad = rapid.SampledFrom([]string{
					"alice@localhost",
					"alice@.example.com",
					"alice@example.com.",
					"alice@example..com",
				}).Draw(t, "badDot")
			case 9:
				// Local part exceeding maxEmailLocalPart (100 runes) or MaxNameBytes (120 bytes).
				bad = strings.Repeat("a", maxEmailLocalPart+1) + "@example.com"
			default:
				// Leading/trailing CRLF.
				bad = "\r\nalice@example.com\r\n"
			}

			if norm, err := ValidateLoginEmail(bad); !errors.Is(err, ErrInvalidEmail) {
				t.Fatalf("ValidateLoginEmail(kind=%d) accepted as %q (err=%v), want ErrInvalidEmail", kind, norm, err)
			}

			// Arbitrary byte strings accepted by ValidateLoginEmail must satisfy all invariants.
			arb := string(rapid.SliceOfN(rapid.Byte(), 0, 128).Draw(t, "arbBytes"))
			if norm, err := ValidateLoginEmail(arb); err == nil {
				if !utf8.ValidString(norm) || len(norm) > 320 || strings.Count(norm, "@") != 1 || norm != strings.ToLower(strings.TrimSpace(norm)) {
					t.Fatalf("accepted email %q violated structural invariants", norm)
				}
				for _, r := range norm {
					if unicode.IsSpace(r) || unicode.IsControl(r) {
						t.Fatalf("accepted email %q contains space/control rune %U", norm, r)
					}
				}
				domain := norm[strings.IndexByte(norm, '@')+1:]
				if len(domain) > 253 {
					t.Fatalf("accepted email domain exceeds 253 bytes: %d", len(domain))
				}
				for _, label := range strings.Split(domain, ".") {
					if len(label) == 0 || len(label) > 63 {
						t.Fatalf("accepted email has invalid DNS label len=%d", len(label))
					}
				}
			}
		})
	})

	t.Run("validEmailChangePassword_bounds", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			acct := rapid.SampledFrom([]string{"", "acct_1", "acct\x001"}).Draw(t, "acct")
			sess := rapid.SampledFrom([]string{"", "sess_1", "sess\x001"}).Draw(t, "sess")
			pw := rapid.SampledFrom([]string{
				"",
				"valid-password",
				strings.Repeat("p", PasswordMaxBytes),
				strings.Repeat("p", PasswordMaxBytes+1),
			}).Draw(t, "pw")

			in := EmailChange{AccountID: acct, SessionID: sess, CurrentPassword: pw}
			want := acct != "" && sess != "" &&
				!strings.ContainsRune(acct, '\x00') && !strings.ContainsRune(sess, '\x00') &&
				pw != "" && len(pw) <= PasswordMaxBytes
			if got := validEmailChangePassword(in); got != want {
				t.Fatalf("validEmailChangePassword(%+v) = %v, want %v", in, got, want)
			}
		})
	})
}

// Regression commits: 0b90428a6
func TestPropertyHashLimiterPermitCapAndIdempotentRelease(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		rawPermits := rapid.IntRange(-5, 6).Draw(t, "permits")
		rawWaitMs := rapid.IntRange(-5, 2).Draw(t, "waitMs")
		wait := time.Duration(rawWaitMs) * time.Millisecond

		limiter := NewHashLimiter(rawPermits, wait)
		wantCap := max(1, rawPermits)
		if cap(limiter.permits) != wantCap {
			t.Fatalf("NewHashLimiter(%d) cap = %d, want %d", rawPermits, cap(limiter.permits), wantCap)
		}
		if rawWaitMs < 0 && limiter.wait != 0 {
			t.Fatalf("NewHashLimiter negative wait = %v, want 0", limiter.wait)
		}

		// Nil receiver and zero-value limiter fail closed with ErrHashBusy.
		var nilLimiter *HashLimiter
		if _, err := nilLimiter.Acquire(context.Background()); !errors.Is(err, ErrHashBusy) {
			t.Fatalf("nil HashLimiter Acquire err = %v, want ErrHashBusy", err)
		}
		if _, err := (&HashLimiter{}).Acquire(context.Background()); !errors.Is(err, ErrHashBusy) {
			t.Fatalf("zero HashLimiter Acquire err = %v, want ErrHashBusy", err)
		}

		// Canceled context always returns context.Canceled even when permits are free.
		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		if rel, err := limiter.Acquire(canceledCtx); !errors.Is(err, context.Canceled) {
			if rel != nil {
				rel()
			}
			t.Fatalf("canceled ctx Acquire err = %v, want context.Canceled", err)
		}

		// Idempotent multi-release never leaks extra permits or steals another holder's permit.
		noWait := NewHashLimiter(wantCap, 0)
		releases := make([]func(), 0, wantCap)
		for range wantCap {
			rel, err := noWait.Acquire(context.Background())
			if err != nil {
				t.Fatalf("Acquire within capacity failed: %v", err)
			}
			releases = append(releases, rel)
		}
		if _, err := noWait.Acquire(context.Background()); !errors.Is(err, ErrHashBusy) {
			t.Fatalf("Acquire beyond capacity = %v, want ErrHashBusy", err)
		}
		// Release only the first permit multiple times; at most 1 permit may become free.
		extraCalls := rapid.IntRange(2, 6).Draw(t, "extraReleaseCalls")
		for range extraCalls {
			releases[0]()
		}
		reacquired, err := noWait.Acquire(context.Background())
		if err != nil {
			t.Fatalf("re-acquire after release[0] failed: %v", err)
		}
		if _, err := noWait.Acquire(context.Background()); !errors.Is(err, ErrHashBusy) {
			t.Fatalf("repeated release leaked extra permit: err=%v", err)
		}
		reacquired()
		for _, rel := range releases[1:] {
			rel()
			rel()
		}

		// Concurrent Acquire/Release never exceeds capacity under -race.
		workers := rapid.IntRange(wantCap+1, wantCap+6).Draw(t, "workers")
		concurrent := NewHashLimiter(wantCap, 2*time.Millisecond)
		var active, peak atomic.Int32
		var wg sync.WaitGroup
		for range workers {
			wg.Add(1)
			go func() {
				defer wg.Done()
				rel, err := concurrent.Acquire(context.Background())
				if err != nil {
					return
				}
				cur := active.Add(1)
				for {
					prev := peak.Load()
					if cur <= prev || peak.CompareAndSwap(prev, cur) {
						break
					}
				}
				runtime.Gosched()
				active.Add(-1)
				rel()
				rel()
			}()
		}
		wg.Wait()
		if int(peak.Load()) > wantCap {
			t.Fatalf("concurrent peak active = %d exceeded capacity %d", peak.Load(), wantCap)
		}
		if len(concurrent.permits) != 0 {
			t.Fatalf("permits leaked after workers exited: in-use=%d", len(concurrent.permits))
		}
	})
}

// Regression commits: 0b90428a6
func TestPropertyArgon2idHashAndVerifyBounds(t *testing.T) {
	t.Parallel()

	t.Run("hash_and_verify_bounds_and_malformed_rejection", func(t *testing.T) {
		t.Parallel()
		fullRoundtrips := 0
		rapid.Check(t, func(t *rapid.T) {
			// HashPassword rejects empty and > PasswordMaxBytes passwords.
			if _, err := HashPassword(""); err == nil {
				t.Fatalf("HashPassword accepted empty password")
			}
			overLen := rapid.IntRange(PasswordMaxBytes+1, PasswordMaxBytes+64).Draw(t, "overLen")
			overPW := strings.Repeat("a", overLen)
			if _, err := HashPassword(overPW); err == nil {
				t.Fatalf("HashPassword accepted oversized password len=%d", overLen)
			}

			// Valid low-cost Argon2id hash roundtrips through VerifyPassword and rejects distinct passwords.
			pw := rapid.StringN(1, 64, -1).Draw(t, "password")
			otherPW := rapid.StringN(0, 64, -1).Filter(func(s string) bool { return s != pw }).Draw(t, "otherPassword")
			saltLen := rapid.IntRange(argonMinSaltLength, argonMaxSaltLength).Draw(t, "saltLen")
			keyLen := rapid.IntRange(argonMinKeyLength, argonMaxKeyLength).Draw(t, "keyLen")
			salt := rapid.SliceOfN(rapid.Byte(), saltLen, saltLen).Draw(t, "salt")
			mem := uint32(rapid.IntRange(8, 128).Draw(t, "mem"))
			par := uint8(rapid.IntRange(1, 4).Draw(t, "par"))

			derived := argon2.IDKey([]byte(pw), salt, 1, mem, par, uint32(keyLen))
			encoded := fmt.Sprintf("$argon2id$v=19$m=%d,t=1,p=%d$%s$%s",
				mem, par,
				base64.RawStdEncoding.EncodeToString(salt),
				base64.RawStdEncoding.EncodeToString(derived),
			)

			ok, err := VerifyPassword(pw, encoded)
			if err != nil || !ok {
				t.Fatalf("VerifyPassword failed for matching password: ok=%v err=%v", ok, err)
			}
			okOther, errOther := VerifyPassword(otherPW, encoded)
			if errOther != nil || okOther {
				t.Fatalf("VerifyPassword matched distinct password: ok=%v err=%v", okOther, errOther)
			}

			// Oversized password fails closed even against a valid hash.
			if ok, err := VerifyPassword(overPW, encoded); err == nil || ok {
				t.Fatalf("VerifyPassword accepted oversized password: ok=%v err=%v", ok, err)
			}

			// Malformed, out-of-range, oversized, and arbitrary encoded hashes fail closed without panicking.
			validSaltB64 := base64.RawStdEncoding.EncodeToString(bytes.Repeat([]byte{1}, 16))
			validKeyB64 := base64.RawStdEncoding.EncodeToString(bytes.Repeat([]byte{2}, 32))
			badHash := rapid.OneOf(
				rapid.String(),
				rapid.SampledFrom([]string{
					"",
					"prefix" + encoded,
					encoded + strings.Repeat("x", maxEncodedHashBytes),
					"$argon2id$v=18$m=64,t=1,p=1$" + validSaltB64 + "$" + validKeyB64,
					"$argon2id$v=19$m=0,t=1,p=1$" + validSaltB64 + "$" + validKeyB64,
					fmt.Sprintf("$argon2id$v=19$m=%d,t=1,p=1$%s$%s", argonMemory+1, validSaltB64, validKeyB64),
					"$argon2id$v=19$m=64,t=0,p=1$" + validSaltB64 + "$" + validKeyB64,
					"$argon2id$v=19$m=64,t=11,p=1$" + validSaltB64 + "$" + validKeyB64,
					"$argon2id$v=19$m=64,t=1,p=0$" + validSaltB64 + "$" + validKeyB64,
					"$argon2id$v=19$m=64,t=1,p=17$" + validSaltB64 + "$" + validKeyB64,
					"$argon2id$v=19$m=064,t=1,p=1$" + validSaltB64 + "$" + validKeyB64,
					"$argon2id$v=19$m=+64,t=1,p=1$" + validSaltB64 + "$" + validKeyB64,
					"$argon2id$v=19$m=64,t=1,p=1,x$" + validSaltB64 + "$" + validKeyB64,
					"$argon2id$v=19$m=64,t=1,p=1$" + validSaltB64 + "\n$" + validKeyB64,
					"$argon2id$v=19$m=64,t=1,p=1$" + base64.RawStdEncoding.EncodeToString(bytes.Repeat([]byte{1}, argonMinSaltLength-1)) + "$" + validKeyB64,
					"$argon2id$v=19$m=64,t=1,p=1$" + base64.RawStdEncoding.EncodeToString(bytes.Repeat([]byte{1}, argonMaxSaltLength+1)) + "$" + validKeyB64,
					"$argon2id$v=19$m=64,t=1,p=1$" + validSaltB64 + "$" + base64.RawStdEncoding.EncodeToString(bytes.Repeat([]byte{2}, argonMinKeyLength-1)),
					"$argon2id$v=19$m=64,t=1,p=1$" + validSaltB64 + "$" + base64.RawStdEncoding.EncodeToString(bytes.Repeat([]byte{2}, argonMaxKeyLength+1)),
				}),
			).Draw(t, "badHash")

			if ok, err := VerifyPassword(pw, badHash); err == nil || ok {
				t.Fatalf("VerifyPassword accepted invalid hash %q: ok=%v err=%v", badHash, ok, err)
			}

			// Exercise full production HashPassword -> VerifyPassword roundtrip on a deterministic subset
			// of draws so the suite stays fast (< 2s) under -race while verifying real 64 MiB parameters.
			if fullRoundtrips < 2 && rapid.IntRange(0, 31).Draw(t, "runFullHash") == 0 {
				fullRoundtrips++
				fullHash, err := HashPassword(pw)
				if err != nil {
					t.Fatalf("HashPassword(%q) failed: %v", pw, err)
				}
				if ok, err := VerifyPassword(pw, fullHash); err != nil || !ok {
					t.Fatalf("VerifyPassword rejected HashPassword output: ok=%v err=%v", ok, err)
				}
				if ok, err := VerifyPassword(otherPW, fullHash); err != nil || ok {
					t.Fatalf("VerifyPassword matched wrong password on HashPassword output: ok=%v err=%v", ok, err)
				}
			}
		})
		if fullRoundtrips == 0 {
			fullHash, err := HashPassword("correct-horse-battery-staple")
			if err != nil {
				t.Fatalf("HashPassword fallback failed: %v", err)
			}
			if ok, err := VerifyPassword("correct-horse-battery-staple", fullHash); err != nil || !ok {
				t.Fatalf("VerifyPassword fallback failed: ok=%v err=%v", ok, err)
			}
			if ok, err := VerifyPassword("wrong-password", fullHash); err != nil || ok {
				t.Fatalf("VerifyPassword fallback matched wrong password: ok=%v err=%v", ok, err)
			}
		}
	})
}

func makeRawPNGChunk(chunkType string, payload []byte) []byte {
	out := make([]byte, 0, 12+len(payload))
	var lenBuf [4]byte
	binary.BigEndian.PutUint32(lenBuf[:], uint32(len(payload)))
	out = append(out, lenBuf[:]...)
	out = append(out, chunkType...)
	out = append(out, payload...)
	crc := crc32.NewIEEE()
	_, _ = crc.Write([]byte(chunkType))
	_, _ = crc.Write(payload)
	var crcBuf [4]byte
	binary.BigEndian.PutUint32(crcBuf[:], crc.Sum32())
	out = append(out, crcBuf[:]...)
	return out
}

func craftMinimalPNGHeader(width, height uint32, bitDepth, colorType byte) []byte {
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr[0:4], width)
	binary.BigEndian.PutUint32(ihdr[4:8], height)
	ihdr[8] = bitDepth
	ihdr[9] = colorType
	out := append([]byte(nil), pngSignature...)
	out = append(out, makeRawPNGChunk("IHDR", ihdr)...)
	out = append(out, makeRawPNGChunk("IEND", nil)...)
	return out
}

// Regression commits: 0b90428a6
func TestPropertyProfileImageBombAndMetadataStrip(t *testing.T) {
	t.Parallel()

	t.Run("dimension_ram_bombs_oversized_and_polyglot_rejection", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// Empty string is valid and clears the image.
			if got, ok := normalizeProfileImage(""); !ok || got != "" {
				t.Fatalf("empty profile image = (%q, %v), want ('', true)", got, ok)
			}

			// Oversized data URL (> 512 KiB) is rejected.
			overURL := "data:image/png;base64," + strings.Repeat("A", maxProfileImageDataURLBytes)
			if validProfileImage(overURL) {
				t.Fatalf("accepted data URL exceeding maxProfileImageDataURLBytes")
			}

			// Oversized decoded payload (> 384 KiB) under valid URL cap is rejected.
			// Note: 393217 raw bytes -> 524292 base64 bytes, which exceeds 524288 anyway;
			// still check arbitrary invalid data URLs and non-PNG/JPEG headers.
			badPrefix := rapid.SampledFrom([]string{
				"https://example.com/a.png",
				"data:image/svg+xml;base64,PHN2Zy8+",
				"data:image/gif;base64,R0lGODlhAQABAAAAACw=",
				"data:image/webp;base64,UklGRg==",
				"data:image/png;base64,bm90LWEtcG5n",
				"data:image/jpeg;base64,bm90LWEtanBlZw==",
			}).Draw(t, "badPrefix")
			if validProfileImage(badPrefix) {
				t.Fatalf("accepted invalid profile image %q", badPrefix)
			}

			// PNG dimensions exceeding maxProfileImageDim (2048) are rejected cleanly.
			if rapid.Bool().Draw(t, "wideBomb") {
				w := uint32(rapid.IntRange(maxProfileImageDim+1, 65535).Draw(t, "bombW"))
				h := uint32(rapid.IntRange(1, maxProfileImageDim).Draw(t, "bombH"))
				raw := craftMinimalPNGHeader(w, h, 8, 6)
				url := "data:image/png;base64," + base64.StdEncoding.EncodeToString(raw)
				if validProfileImage(url) {
					t.Fatalf("accepted oversized PNG dimensions %dx%d", w, h)
				}
			} else {
				// 16-bit RGBA64 (8 bytes/pixel) within 2048x2048 but exceeding 16 MiB decoded RAM.
				// 16 MiB / 8 = 2,097,152 pixels -> any w, h in [1450, 2048] has w*h >= 2,102,500.
				w := uint32(rapid.IntRange(1450, maxProfileImageDim).Draw(t, "ramW"))
				h := uint32(rapid.IntRange(1450, maxProfileImageDim).Draw(t, "ramH"))
				raw := craftMinimalPNGHeader(w, h, 16, 6)
				url := "data:image/png;base64," + base64.StdEncoding.EncodeToString(raw)
				if validProfileImage(url) {
					t.Fatalf("accepted RGBA64 pixel-RAM bomb %dx%d", w, h)
				}
			}

			// Arbitrary garbage bytes never panic in inspectPNG/inspectJPEG/normalizeProfileImage.
			arb := rapid.SliceOfN(rapid.Byte(), 0, 128).Draw(t, "arbImg")
			_, _ = inspectPNG(arb)
			_, _ = inspectJPEG(arb)
			if validProfileImage("data:image/png;base64," + base64.StdEncoding.EncodeToString(arb)) {
				// Only possible if arb happened to be a genuinely valid PNG; verify decode agrees.
				if _, format, err := image.Decode(bytes.NewReader(arb)); err != nil || format != "png" {
					t.Fatalf("validProfileImage accepted non-PNG arbitrary bytes")
				}
			}
		})
	})

	t.Run("png_and_jpeg_metadata_stripping_polyglot_and_idempotence", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			w := rapid.IntRange(1, 16).Draw(t, "w")
			h := rapid.IntRange(1, 16).Draw(t, "h")
			img := image.NewRGBA(image.Rect(0, 0, w, h))
			r := rapid.Byte().Draw(t, "r")
			g := rapid.Byte().Draw(t, "g")
			b := rapid.Byte().Draw(t, "b")
			img.SetRGBA(0, 0, color.RGBA{R: r, G: g, B: b, A: 255})
			marker := "META_" + rapid.StringMatching(`[A-Z0-9]{10,20}`).Draw(t, "metaMarker")

			if rapid.Bool().Draw(t, "testPNG") {
				var buf bytes.Buffer
				if err := png.Encode(&buf, img); err != nil {
					t.Fatalf("png.Encode: %v", err)
				}
				clean := buf.Bytes()

				// Trailing polyglot bytes after IEND are rejected.
				trailer := rapid.SliceOfN(rapid.Byte(), 1, 32).Draw(t, "pngTrailer")
				poly := append(append([]byte(nil), clean...), trailer...)
				if _, ok := inspectPNG(poly); ok {
					t.Fatalf("inspectPNG accepted trailing polyglot bytes")
				}
				if validProfileImage("data:image/png;base64," + base64.StdEncoding.EncodeToString(poly)) {
					t.Fatalf("validProfileImage accepted PNG with trailing bytes")
				}

				// APNG chunk is rejected.
				apngChunk := rapid.SampledFrom([]string{"acTL", "fcTL", "fdAT"}).Draw(t, "apngChunk")
				iendPos := len(clean) - 12
				apng := make([]byte, 0, len(clean)+20)
				apng = append(apng, clean[:iendPos]...)
				apng = append(apng, makeRawPNGChunk(apngChunk, []byte{0, 0, 0, 1, 0, 0, 0, 0})...)
				apng = append(apng, clean[iendPos:]...)
				if _, ok := inspectPNG(apng); ok {
					t.Fatalf("inspectPNG accepted APNG chunk %q", apngChunk)
				}

				// Metadata chunks (tEXt, iTXt, eXIf) are detected and stripped; output re-normalizes idempotently.
				metaChunk := rapid.SampledFrom([]string{"tEXt", "iTXt", "eXIf"}).Draw(t, "metaChunk")
				withMeta := make([]byte, 0, len(clean)+12+len(marker)+8)
				withMeta = append(withMeta, clean[:iendPos]...)
				withMeta = append(withMeta, makeRawPNGChunk(metaChunk, []byte("Comment\x00"+marker))...)
				withMeta = append(withMeta, clean[iendPos:]...)

				hasMeta, ok := inspectPNG(withMeta)
				if !ok || !hasMeta {
					t.Fatalf("inspectPNG(withMeta %q) = (hasMeta=%v, ok=%v), want (true, true)", metaChunk, hasMeta, ok)
				}
				url := "data:image/png;base64," + base64.StdEncoding.EncodeToString(withMeta)
				normalized, ok := normalizeProfileImage(url)
				if !ok {
					t.Fatalf("normalizeProfileImage rejected PNG with %q metadata", metaChunk)
				}
				_, enc, _ := strings.Cut(normalized, ",")
				decoded, err := base64.StdEncoding.DecodeString(enc)
				if err != nil {
					t.Fatalf("decode normalized PNG: %v", err)
				}
				hasMetaAfter, okAfter := inspectPNG(decoded)
				if !okAfter || hasMetaAfter {
					t.Fatalf("normalized PNG still has metadata or invalid: hasMeta=%v ok=%v", hasMetaAfter, okAfter)
				}
				if bytes.Contains(decoded, []byte(marker)) {
					t.Fatalf("normalized PNG retained metadata marker %q", marker)
				}
				normalized2, ok2 := normalizeProfileImage(normalized)
				if !ok2 || normalized2 != normalized {
					t.Fatalf("normalizeProfileImage not idempotent on PNG")
				}
			} else {
				var buf bytes.Buffer
				if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 85}); err != nil {
					t.Fatalf("jpeg.Encode: %v", err)
				}
				clean := buf.Bytes()

				// Trailing polyglot bytes after EOI are rejected.
				trailer := rapid.SliceOfN(rapid.Byte(), 1, 32).Draw(t, "jpegTrailer")
				poly := append(append([]byte(nil), clean...), trailer...)
				if _, ok := inspectJPEG(poly); ok {
					t.Fatalf("inspectJPEG accepted trailing polyglot bytes")
				}
				if validProfileImage("data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(poly)) {
					t.Fatalf("validProfileImage accepted JPEG with trailing bytes")
				}

				// EXIF/APP1..APP15 or COM metadata segment is detected, stripped, and idempotent.
				segMarker := rapid.SampledFrom([]byte{0xe1, 0xe2, 0xed, 0xef, 0xfe}).Draw(t, "jpegMetaMarker")
				payload := []byte("Exif\x00\x00" + marker)
				withMeta := make([]byte, 0, len(clean)+4+len(payload))
				withMeta = append(withMeta, clean[:2]...)
				withMeta = append(withMeta, 0xff, segMarker)
				var segLen [2]byte
				binary.BigEndian.PutUint16(segLen[:], uint16(len(payload)+2))
				withMeta = append(withMeta, segLen[:]...)
				withMeta = append(withMeta, payload...)
				withMeta = append(withMeta, clean[2:]...)

				hasMeta, ok := inspectJPEG(withMeta)
				if !ok || !hasMeta {
					t.Fatalf("inspectJPEG(marker=0x%x) = (hasMeta=%v, ok=%v), want (true, true)", segMarker, hasMeta, ok)
				}
				url := "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(withMeta)
				normalized, ok := normalizeProfileImage(url)
				if !ok {
					t.Fatalf("normalizeProfileImage rejected JPEG with metadata 0x%x", segMarker)
				}
				_, enc, _ := strings.Cut(normalized, ",")
				decoded, err := base64.StdEncoding.DecodeString(enc)
				if err != nil {
					t.Fatalf("decode normalized JPEG: %v", err)
				}
				hasMetaAfter, okAfter := inspectJPEG(decoded)
				if !okAfter || hasMetaAfter {
					t.Fatalf("normalized JPEG still has metadata or invalid: hasMeta=%v ok=%v", hasMetaAfter, okAfter)
				}
				if bytes.Contains(decoded, []byte(marker)) {
					t.Fatalf("normalized JPEG retained metadata marker %q", marker)
				}
				normalized2, ok2 := normalizeProfileImage(normalized)
				if !ok2 || normalized2 != normalized {
					t.Fatalf("normalizeProfileImage not idempotent on JPEG")
				}
			}
		})
	})
}
