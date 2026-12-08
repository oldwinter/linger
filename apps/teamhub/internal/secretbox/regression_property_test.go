package secretbox

import (
	"bytes"
	"encoding/base64"
	"errors"
	"strings"
	"testing"

	"pgregory.net/rapid"
)

func genValidAADComponent() *rapid.Generator[string] {
	return rapid.Custom(func(t *rapid.T) string {
		// Printable ASCII excluding ':' (0x3a) and leading/trailing spaces.
		length := rapid.IntRange(1, 32).Draw(t, "len")
		buf := make([]byte, length)
		for i := range length {
			for {
				b := rapid.ByteRange(0x20, 0x7e).Draw(t, "char")
				if b == ':' {
					continue
				}
				if (i == 0 || i == length-1) && b == ' ' {
					continue
				}
				buf[i] = b
				break
			}
		}
		return string(buf)
	})
}

func isOracleValidAADComponent(part string) bool {
	if part == "" || strings.TrimSpace(part) != part {
		return false
	}
	for i := range len(part) {
		c := part[i]
		if c == ':' || c < 0x20 || c == 0x7f {
			return false
		}
	}
	return true
}

// Regression commits: 780b7adf7
func TestPropertySecretboxAADInjectivityAndAuthenticatedRoundtrip(t *testing.T) {
	t.Parallel()

	t.Run("BuildAAD_validation_and_injectivity", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// Check validation equivalence on arbitrary/adversarial strings.
			genMaybeBad := rapid.OneOf(
				genValidAADComponent(),
				rapid.String(),
				rapid.SampledFrom([]string{
					"",
					" ",
					" lead",
					"trail ",
					"a:b",
					":",
					"ctrl\x00x",
					"ctrl\nx",
					"ctrl\rx",
					"ctrl\tx",
					"del\x7fx",
				}),
			)
			a := genMaybeBad.Draw(t, "table")
			b := genMaybeBad.Draw(t, "tenantID")
			c := genMaybeBad.Draw(t, "entityID")
			d := genMaybeBad.Draw(t, "field")

			aad, err := BuildAAD(a, b, c, d)
			wantValid := isOracleValidAADComponent(a) &&
				isOracleValidAADComponent(b) &&
				isOracleValidAADComponent(c) &&
				isOracleValidAADComponent(d)

			if wantValid {
				if err != nil {
					t.Fatalf("BuildAAD(%q,%q,%q,%q) unexpected error: %v", a, b, c, d, err)
				}
				want := "v1:" + a + ":" + b + ":" + c + ":" + d
				if string(aad) != want {
					t.Fatalf("BuildAAD = %q, want %q", aad, want)
				}
			} else if !errors.Is(err, ErrInvalidAADComponent) {
				t.Fatalf("BuildAAD(%q,%q,%q,%q) err = %v, want ErrInvalidAADComponent", a, b, c, d, err)
			}

			// Injectivity over all distinct valid 4-tuples.
			t1 := [4]string{
				genValidAADComponent().Draw(t, "t1_0"),
				genValidAADComponent().Draw(t, "t1_1"),
				genValidAADComponent().Draw(t, "t1_2"),
				genValidAADComponent().Draw(t, "t1_3"),
			}
			t2 := [4]string{
				genValidAADComponent().Draw(t, "t2_0"),
				genValidAADComponent().Draw(t, "t2_1"),
				genValidAADComponent().Draw(t, "t2_2"),
				genValidAADComponent().Draw(t, "t2_3"),
			}
			aad1, err := BuildAAD(t1[0], t1[1], t1[2], t1[3])
			if err != nil {
				t.Fatalf("valid tuple t1 rejected: %v", err)
			}
			aad2, err := BuildAAD(t2[0], t2[1], t2[2], t2[3])
			if err != nil {
				t.Fatalf("valid tuple t2 rejected: %v", err)
			}
			if t1 != t2 && bytes.Equal(aad1, aad2) {
				t.Fatalf("BuildAAD collision: %q and %q both produced %q", t1, t2, aad1)
			}
			if t1 == t2 && !bytes.Equal(aad1, aad2) {
				t.Fatalf("BuildAAD non-deterministic for %q", t1)
			}
		})
	})

	t.Run("SealWithAAD_roundtrip_tamper_wrong_aad_and_legacy_fallback", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			keyBytes := rapid.SliceOfN(rapid.Byte(), 32, 32).Draw(t, "key")
			box, err := New(base64.StdEncoding.EncodeToString(keyBytes))
			if err != nil {
				t.Fatalf("New failed: %v", err)
			}

			pt := rapid.SliceOfN(rapid.Byte(), 0, 512).Draw(t, "plaintext")
			aad, err := BuildAAD(
				genValidAADComponent().Draw(t, "table"),
				genValidAADComponent().Draw(t, "tenant"),
				genValidAADComponent().Draw(t, "entity"),
				genValidAADComponent().Draw(t, "field"),
			)
			if err != nil {
				t.Fatalf("BuildAAD failed: %v", err)
			}

			// Empty AAD always returns ErrEmptyAAD across all AAD-aware APIs.
			emptyAAD := rapid.SampledFrom([][]byte{nil, {}}).Draw(t, "emptyAAD")
			if _, err := box.SealWithAAD(pt, emptyAAD); !errors.Is(err, ErrEmptyAAD) {
				t.Fatalf("SealWithAAD(empty) err = %v, want ErrEmptyAAD", err)
			}

			ct, err := box.SealWithAAD(pt, aad)
			if err != nil {
				t.Fatalf("SealWithAAD failed: %v", err)
			}
			if !IsVersioned(ct) {
				t.Fatalf("SealWithAAD output is not flagged by IsVersioned")
			}
			if _, err := box.OpenWithAAD(ct, emptyAAD); !errors.Is(err, ErrEmptyAAD) {
				t.Fatalf("OpenWithAAD(empty) err = %v, want ErrEmptyAAD", err)
			}
			if _, _, err := box.OpenWithAADOrLegacy(ct, emptyAAD); !errors.Is(err, ErrEmptyAAD) {
				t.Fatalf("OpenWithAADOrLegacy(empty) err = %v, want ErrEmptyAAD", err)
			}

			// Exact AAD round-trips through OpenWithAAD and OpenWithAADOrLegacy (legacy == false).
			got, err := box.OpenWithAAD(ct, aad)
			if err != nil || !bytes.Equal(got, pt) {
				t.Fatalf("OpenWithAAD roundtrip failed: err=%v equal=%v", err, bytes.Equal(got, pt))
			}
			gotDual, legacy, err := box.OpenWithAADOrLegacy(ct, aad)
			if err != nil || legacy || !bytes.Equal(gotDual, pt) {
				t.Fatalf("OpenWithAADOrLegacy roundtrip failed: legacy=%v err=%v", legacy, err)
			}

			// Any distinct AAD must fail both OpenWithAAD and OpenWithAADOrLegacy without legacy fallback.
			wrongAAD := rapid.SliceOfN(rapid.Byte(), 1, 64).Filter(func(b []byte) bool {
				return !bytes.Equal(b, aad)
			}).Draw(t, "wrongAAD")
			if _, err := box.OpenWithAAD(ct, wrongAAD); err == nil {
				t.Fatalf("OpenWithAAD accepted wrong AAD")
			}
			if _, _, err := box.OpenWithAADOrLegacy(ct, wrongAAD); err == nil {
				t.Fatalf("OpenWithAADOrLegacy accepted wrong AAD")
			}

			// Single-bit flip anywhere in ciphertext must fail both APIs.
			flipIdx := rapid.IntRange(0, len(ct)-1).Draw(t, "flipIdx")
			flipBit := byte(1 << uint(rapid.IntRange(0, 7).Draw(t, "flipBit")))
			flipped := append([]byte(nil), ct...)
			flipped[flipIdx] ^= flipBit
			if _, err := box.OpenWithAAD(flipped, aad); err == nil {
				t.Fatalf("OpenWithAAD accepted bit-flipped ciphertext at index %d", flipIdx)
			}
			if _, _, err := box.OpenWithAADOrLegacy(flipped, aad); err == nil {
				t.Fatalf("OpenWithAADOrLegacy accepted bit-flipped ciphertext at index %d", flipIdx)
			}

			// Truncation to any shorter length must fail both APIs.
			truncLen := rapid.IntRange(0, len(ct)-1).Draw(t, "truncLen")
			truncated := ct[:truncLen]
			if _, err := box.OpenWithAAD(truncated, aad); err == nil {
				t.Fatalf("OpenWithAAD accepted truncated ciphertext of len %d", truncLen)
			}
			if _, _, err := box.OpenWithAADOrLegacy(truncated, aad); err == nil {
				t.Fatalf("OpenWithAADOrLegacy accepted truncated ciphertext of len %d", truncLen)
			}

			// Stripping the v1 header must not downgrade to legacy Open.
			stripped := append([]byte(nil), ct[len(sealedV1Header):]...)
			if _, err := box.Open(stripped); err == nil {
				t.Fatalf("legacy Open accepted header-stripped v1 ciphertext")
			}
			if _, _, err := box.OpenWithAADOrLegacy(stripped, aad); err == nil {
				t.Fatalf("OpenWithAADOrLegacy accepted header-stripped v1 ciphertext")
			}

			// Legacy Seal(pt) opens via OpenWithAADOrLegacy with legacy == true.
			legacyCT, err := box.Seal(pt)
			if err != nil {
				t.Fatalf("legacy Seal failed: %v", err)
			}
			legacyPT, isLegacy, err := box.OpenWithAADOrLegacy(legacyCT, aad)
			if err != nil || !isLegacy || !bytes.Equal(legacyPT, pt) {
				t.Fatalf("OpenWithAADOrLegacy(legacy) failed: legacy=%v err=%v", isLegacy, err)
			}
			if !IsVersioned(legacyCT) {
				if _, err := box.OpenWithAAD(legacyCT, aad); !errors.Is(err, ErrUnsupportedVersion) {
					t.Fatalf("OpenWithAAD(legacy) err = %v, want ErrUnsupportedVersion", err)
				}
			}
		})
	})
}
