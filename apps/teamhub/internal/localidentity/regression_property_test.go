package localidentity

import (
	"bytes"
	"encoding/base64"
	"strings"
	"testing"

	"pgregory.net/rapid"
)

// Regression commits: 0b90428a6
func TestPropertyStrictBase64NonceAndSessionProof(t *testing.T) {
	t.Parallel()

	t.Run("DecodeKey_strict_32_byte_canonical_base64", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			raw := rapid.SliceOfN(rapid.Byte(), keyBytes, keyBytes).Draw(t, "rawKey")
			encoded := base64.StdEncoding.EncodeToString(raw)
			if len(encoded) != encodedKeyLength {
				t.Fatalf("unexpected encoded key length %d, want %d", len(encoded), encodedKeyLength)
			}

			decoded, err := DecodeKey(encoded)
			if err != nil {
				t.Fatalf("DecodeKey rejected canonical 32-byte key: %v", err)
			}
			if !bytes.Equal(decoded, raw) {
				t.Fatalf("DecodeKey roundtrip mismatch")
			}

			// Any inserted whitespace (including CR/LF ignored by stdlib base64) must be rejected.
			ws := rapid.SampledFrom([]string{" ", "\t", "\r", "\n", "\r\n"}).Draw(t, "ws")
			pos := rapid.IntRange(0, len(encoded)).Draw(t, "wsPos")
			withWS := encoded[:pos] + ws + encoded[pos:]
			if _, err := DecodeKey(withWS); err == nil {
				t.Fatalf("DecodeKey accepted whitespace-injected key %q", withWS)
			}

			// Flipping any of the 4 unused trailing bits at index 41 (since 32 bytes = 256 bits,
			// 42*6 = 252 bits? No: 32 bytes -> 10 full 3-byte groups (40 chars) + 2 leftover bytes (3 chars + "=")?
			// Wait: 32 = 3*10 + 2 -> 40 + 3 + 1 '=' = 44 chars; char index 42 carries 2 unused trailing bits.
			// Let's mutate index 42 with a non-zero low-2-bit delta on the base64 alphabet index.
			const stdAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
			lastDataIdx := strings.IndexByte(stdAlphabet, encoded[42])
			delta := rapid.IntRange(1, 3).Draw(t, "padDelta")
			badChar := stdAlphabet[(lastDataIdx&^3)|delta]
			nonCanonical := encoded[:42] + string(badChar) + "="
			if _, err := DecodeKey(nonCanonical); err == nil {
				t.Fatalf("DecodeKey accepted non-canonical padding bits %q", nonCanonical)
			}

			// Wrong decoded lengths (0..64 excluding 32) must always be rejected.
			badLen := rapid.IntRange(0, 64).Filter(func(n int) bool { return n != keyBytes }).Draw(t, "badLen")
			wrongRaw := rapid.SliceOfN(rapid.Byte(), badLen, badLen).Draw(t, "wrongRaw")
			if _, err := DecodeKey(base64.StdEncoding.EncodeToString(wrongRaw)); err == nil {
				t.Fatalf("DecodeKey accepted %d-byte key", badLen)
			}

			// Arbitrary strings are accepted iff they are 44 chars without whitespace and
			// strictly decode as 32 bytes under standard base64.
			arb := rapid.String().Draw(t, "arbitrary")
			got, gotErr := DecodeKey(arb)
			wantOK := len(arb) == encodedKeyLength && !strings.ContainsAny(arb, " \t\r\n")
			if wantOK {
				dec, decErr := base64.StdEncoding.Strict().DecodeString(arb)
				wantOK = decErr == nil && len(dec) == keyBytes
			}
			if (gotErr == nil) != wantOK {
				t.Fatalf("DecodeKey(%q) ok=%v, want %v (got len=%d)", arb, gotErr == nil, wantOK, len(got))
			}
		})
	})

	t.Run("ValidNonce_strict_43_char_canonical_base64url", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			raw := rapid.SliceOfN(rapid.Byte(), keyBytes, keyBytes).Draw(t, "rawNonce")
			nonce := base64.RawURLEncoding.EncodeToString(raw)
			if len(nonce) != encodedProofLength {
				t.Fatalf("unexpected nonce length %d", len(nonce))
			}
			if !ValidNonce(nonce) {
				t.Fatalf("ValidNonce rejected canonical 32-byte nonce %q", nonce)
			}

			// Non-zero trailing 2 bits on the 43rd character must be rejected.
			const urlAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
			lastIdx := strings.IndexByte(urlAlphabet, nonce[42])
			delta := rapid.IntRange(1, 3).Draw(t, "noncePadDelta")
			badLast := urlAlphabet[(lastIdx&^3)|delta]
			nonCanonical := nonce[:42] + string(badLast)
			if ValidNonce(nonCanonical) {
				t.Fatalf("ValidNonce accepted non-canonical trailing bits %q", nonCanonical)
			}

			// Adding padding, whitespace, or altering length must fail.
			if ValidNonce(nonce + "=") {
				t.Fatalf("ValidNonce accepted padded nonce")
			}
			ws := rapid.SampledFrom([]string{" ", "\t", "\r", "\n"}).Draw(t, "ws")
			if ValidNonce(ws+nonce) || ValidNonce(nonce+ws) {
				t.Fatalf("ValidNonce accepted whitespace-padded nonce")
			}

			// Arbitrary strings must match canonical base64url 32-byte oracle.
			arb := rapid.String().Draw(t, "arbitraryNonce")
			got := ValidNonce(arb)
			want := len(arb) == encodedProofLength && !strings.ContainsAny(arb, " \t\r\n+/=")
			if want {
				dec, err := base64.RawURLEncoding.Strict().DecodeString(arb)
				want = err == nil && len(dec) == keyBytes
			}
			if got != want {
				t.Fatalf("ValidNonce(%q) = %v, want %v", arb, got, want)
			}
		})
	})

	t.Run("VerifySessionProof_roundtrip_and_fail_closed", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			key := rapid.SliceOfN(rapid.Byte(), keyBytes, keyBytes).Draw(t, "key")
			nonceRaw := rapid.SliceOfN(rapid.Byte(), keyBytes, keyBytes).Draw(t, "nonceRaw")
			nonce := base64.RawURLEncoding.EncodeToString(nonceRaw)
			ts := rapid.Int64().Draw(t, "timestamp")
			origin := rapid.StringMatching(`[\x20-\x7e]{1,64}`).Draw(t, "origin")

			proof := SessionProof(key, nonce, ts, origin)
			if len(proof) != encodedProofLength {
				t.Fatalf("SessionProof length = %d, want %d", len(proof), encodedProofLength)
			}
			if !VerifySessionProof(key, nonce, ts, origin, proof) {
				t.Fatalf("VerifySessionProof rejected valid proof")
			}

			// Mutating any single input must fail verification.
			mutKey := append([]byte(nil), key...)
			keyIdx := rapid.IntRange(0, keyBytes-1).Draw(t, "keyIdx")
			mutKey[keyIdx] ^= rapid.ByteRange(1, 255).Draw(t, "keyMask")
			if VerifySessionProof(mutKey, nonce, ts, origin, proof) {
				t.Fatalf("VerifySessionProof accepted proof with wrong key")
			}

			otherNonceRaw := append([]byte(nil), nonceRaw...)
			nIdx := rapid.IntRange(0, keyBytes-1).Draw(t, "nonceIdx")
			otherNonceRaw[nIdx] ^= rapid.ByteRange(1, 255).Draw(t, "nonceMask")
			otherNonce := base64.RawURLEncoding.EncodeToString(otherNonceRaw)
			if VerifySessionProof(key, otherNonce, ts, origin, proof) {
				t.Fatalf("VerifySessionProof accepted proof with wrong nonce")
			}

			deltaTS := rapid.Int64Range(1, 1_000_000).Draw(t, "deltaTS")
			if VerifySessionProof(key, nonce, ts^deltaTS, origin, proof) {
				t.Fatalf("VerifySessionProof accepted proof with wrong timestamp")
			}

			if VerifySessionProof(key, nonce, ts, origin+"x", proof) {
				t.Fatalf("VerifySessionProof accepted proof with wrong origin")
			}

			// Tampering any byte of proof must fail.
			pIdx := rapid.IntRange(0, len(proof)-1).Draw(t, "proofIdx")
			tamperedChar := byte('A')
			if proof[pIdx] == 'A' {
				tamperedChar = 'B'
			}
			tamperedProof := proof[:pIdx] + string(tamperedChar) + proof[pIdx+1:]
			if VerifySessionProof(key, nonce, ts, origin, tamperedProof) {
				t.Fatalf("VerifySessionProof accepted tampered proof")
			}

			// Wrong key length fails closed even when proof is freshly computed for that bad key.
			badKeyLen := rapid.IntRange(0, 64).Filter(func(n int) bool { return n != keyBytes }).Draw(t, "badKeyLen")
			badKey := rapid.SliceOfN(rapid.Byte(), badKeyLen, badKeyLen).Draw(t, "badKey")
			if VerifySessionProof(badKey, nonce, ts, origin, SessionProof(badKey, nonce, ts, origin)) {
				t.Fatalf("VerifySessionProof accepted invalid key length %d", badKeyLen)
			}

			// Empty or delimiter-unsafe origins (\r, \n, \x00) fail closed even with freshly computed proof.
			badDelim := rapid.SampledFrom([]string{"\r", "\n", "\r\n", "\x00"}).Draw(t, "badDelim")
			badOrigin := rapid.SampledFrom([]string{"", origin + badDelim + "evil", badDelim + origin}).Draw(t, "badOrigin")
			if VerifySessionProof(key, nonce, ts, badOrigin, SessionProof(key, nonce, ts, badOrigin)) {
				t.Fatalf("VerifySessionProof accepted invalid origin %q", badOrigin)
			}

			// Malformed nonce fails closed even with freshly computed proof.
			badNonce := rapid.SampledFrom([]string{"", "short", nonce + "=", nonce[:42] + "!", "a\nb\nc"}).Draw(t, "badNonce")
			if VerifySessionProof(key, badNonce, ts, origin, SessionProof(key, badNonce, ts, origin)) {
				t.Fatalf("VerifySessionProof accepted invalid nonce %q", badNonce)
			}

			// Wrong proof length fails closed.
			badProof := rapid.SampledFrom([]string{"", proof[:len(proof)-1], proof + "="}).Draw(t, "badProof")
			if VerifySessionProof(key, nonce, ts, origin, badProof) {
				t.Fatalf("VerifySessionProof accepted wrong proof length %d", len(badProof))
			}
		})
	})
}
