package agentcredential

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"pgregory.net/rapid"
)

func normalizeHMACSHA256Key(key []byte) [sha256.BlockSize]byte {
	var normalized [sha256.BlockSize]byte
	if len(key) > sha256.BlockSize {
		sum := sha256.Sum256(key)
		copy(normalized[:], sum[:])
		return normalized
	}
	copy(normalized[:], key)
	return normalized
}

func genRunTokenIDValue(prefix string) *rapid.Generator[string] {
	return rapid.Custom(func(t *rapid.T) string {
		suffix := rapid.StringMatching(`[A-Za-z0-9._:-]{1,32}`).Draw(t, prefix+"_suffix")
		return prefix + suffix
	})
}

func genUnicodeDisplayName() *rapid.Generator[string] {
	return rapid.Custom(func(t *rapid.T) string {
		atoms := []string{"a", "Z", "0", " ", "\t", "\u00e9", "\u20ac", "\u4e2d", "\U0001f680"}
		count := rapid.IntRange(0, 180).Draw(t, "nameLen")
		var b strings.Builder
		for range count {
			b.WriteString(rapid.SampledFrom(atoms).Draw(t, "atom"))
		}
		return b.String()
	})
}

func genValidRunTokenClaims() *rapid.Generator[RunTokenClaims] {
	return rapid.Custom(func(t *rapid.T) RunTokenClaims {
		jtiSuffix := rapid.StringMatching(`[a-f0-9]{16,48}`).Draw(t, "jtiSuffix")
		contextKind := rapid.SampledFrom([]string{
			ContextKindRoom,
			ContextKindTask,
			ContextKindLookAround,
			ContextKindDocument,
		}).Draw(t, "contextKind")
		contextID := genRunTokenIDValue("ctx_").Draw(t, "contextID")

		policyMode := rapid.SampledFrom([]string{PolicyModeDefault, PolicyModeReadOnlySweep}).Draw(t, "policyMode")
		participantTaskID := ""
		switch contextKind {
		case ContextKindTask:
			participantTaskID = contextID
		case ContextKindLookAround:
			policyMode = PolicyModeReadOnlySweep
		}

		iat := rapid.Int64Range(1_700_000_000, 1_900_000_000).Draw(t, "iat")
		ttl := rapid.Int64Range(1, 3600).Draw(t, "ttl")

		return RunTokenClaims{
			JTI:                runTokenIDPrefix + jtiSuffix,
			TenantID:           genRunTokenIDValue("ten_").Draw(t, "tenantID"),
			AgentActorID:       genRunTokenIDValue("act_").Draw(t, "agentActorID"),
			AgentID:            genRunTokenIDValue("agt_").Draw(t, "agentID"),
			RunID:              genRunTokenIDValue("run_").Draw(t, "runID"),
			ContextKind:        contextKind,
			ContextID:          contextID,
			ParticipantTaskID:  participantTaskID,
			PolicyMode:         policyMode,
			ExternalNonOwner:   rapid.Bool().Draw(t, "externalNonOwner"),
			AskerDisplayName:   genUnicodeDisplayName().Draw(t, "askerDisplayName"),
			AgentDisplayName:   genUnicodeDisplayName().Draw(t, "agentDisplayName"),
			AssignmentRevision: rapid.Int64Range(0, 10000).Draw(t, "assignmentRevision"),
			IAT:                iat,
			EXP:                iat + ttl,
		}
	})
}

// Regression commits: 1ca578d95
func TestPropertyRunTokenSigningVerificationAndClaimInvariants(t *testing.T) {
	t.Parallel()

	t.Run("sign_verify_roundtrip_clock_bounds_and_tamper_rejection", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			key := rapid.SliceOfN(rapid.Byte(), 1, 64).Draw(t, "signingKey")
			claims := genValidRunTokenClaims().Draw(t, "claims")

			token, err := SignRunToken(key, claims)
			if err != nil {
				t.Fatalf("SignRunToken failed for valid claims: %v", err)
			}
			if !ValidRunTokenFormat(token) {
				t.Fatalf("ValidRunTokenFormat(%q) = false", token)
			}
			if ValidToken(token) {
				t.Fatalf("th_run_* token unexpectedly matched ValidToken")
			}

			// Any timestamp in [IAT-30s, EXP-1s] must verify cleanly with trimmed/truncated display names.
			minNow := claims.IAT - int64(runTokenClockSkew.Seconds())
			maxNow := claims.EXP - 1
			nowUnix := rapid.Int64Range(minNow, maxNow).Draw(t, "nowUnix")
			parsed, err := ParseAndVerifyRunToken(token, key, time.Unix(nowUnix, 0).UTC())
			if err != nil {
				t.Fatalf("ParseAndVerifyRunToken rejected valid token at %d (iat=%d exp=%d): %v", nowUnix, claims.IAT, claims.EXP, err)
			}

			want := claims
			want.AskerDisplayName = truncateRunes(strings.TrimSpace(claims.AskerDisplayName), maxRunTokenDisplayRunes)
			want.AgentDisplayName = truncateRunes(strings.TrimSpace(claims.AgentDisplayName), maxRunTokenDisplayRunes)
			if parsed != want {
				t.Fatalf("parsed claims = %+v, want %+v", parsed, want)
			}
			if !utf8.ValidString(parsed.AskerDisplayName) || utf8.RuneCountInString(parsed.AskerDisplayName) > maxRunTokenDisplayRunes {
				t.Fatalf("invalid truncated AskerDisplayName")
			}
			if !utf8.ValidString(parsed.AgentDisplayName) || utf8.RuneCountInString(parsed.AgentDisplayName) > maxRunTokenDisplayRunes {
				t.Fatalf("invalid truncated AgentDisplayName")
			}

			// Empty signing key always fails closed on both sign and verify.
			if _, err := SignRunToken(nil, claims); !errors.Is(err, ErrInvalid) {
				t.Fatalf("SignRunToken(nil key) err = %v, want ErrInvalid", err)
			}
			if _, err := ParseAndVerifyRunToken(token, nil, time.Unix(nowUnix, 0).UTC()); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ParseAndVerifyRunToken(nil key) err = %v, want ErrInvalid", err)
			}

			// Any HMAC-distinct signing key fails closed (RFC 2104 zero-pads
			// keys <= 64 bytes to sha256.BlockSize and hashes longer keys).
			normalizedKey := normalizeHMACSHA256Key(key)
			otherKey := rapid.SliceOfN(rapid.Byte(), 1, 64).Filter(func(k []byte) bool {
				return normalizeHMACSHA256Key(k) != normalizedKey
			}).Draw(t, "otherKey")
			if _, err := ParseAndVerifyRunToken(token, otherKey, time.Unix(nowUnix, 0).UTC()); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ParseAndVerifyRunToken(wrong key) err = %v, want ErrInvalid", err)
			}

			// Any single-byte mutation of the token fails closed.
			mutPos := rapid.IntRange(0, len(token)-1).Draw(t, "mutPos")
			mutByte := rapid.Byte().Filter(func(b byte) bool { return b != token[mutPos] }).Draw(t, "mutByte")
			mutated := token[:mutPos] + string(mutByte) + token[mutPos+1:]
			if _, err := ParseAndVerifyRunToken(mutated, key, time.Unix(nowUnix, 0).UTC()); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ParseAndVerifyRunToken accepted single-byte mutation at %d", mutPos)
			}

			// Extra dot fails both format check and verification.
			extraDot := token + ".extra"
			if ValidRunTokenFormat(extraDot) {
				t.Fatalf("ValidRunTokenFormat accepted extra dot")
			}
			if _, err := ParseAndVerifyRunToken(extraDot, key, time.Unix(nowUnix, 0).UTC()); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ParseAndVerifyRunToken accepted extra dot: %v", err)
			}

			// Clock boundaries: now >= EXP and now + 30s < IAT must always fail with ErrInvalid.
			expiredDelta := rapid.Int64Range(0, 86400).Draw(t, "expiredDelta")
			if _, err := ParseAndVerifyRunToken(token, key, time.Unix(claims.EXP+expiredDelta, 0).UTC()); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ParseAndVerifyRunToken accepted expired token (delta=%d): %v", expiredDelta, err)
			}
			tooEarlyDelta := rapid.Int64Range(1, 86400).Draw(t, "tooEarlyDelta")
			if _, err := ParseAndVerifyRunToken(token, key, time.Unix(minNow-tooEarlyDelta, 0).UTC()); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ParseAndVerifyRunToken accepted future-IAT token (delta=%d): %v", tooEarlyDelta, err)
			}
		})
	})

	t.Run("claim_structure_and_context_policy_invariants", func(t *testing.T) {
		t.Parallel()
		signingKey := []byte("0123456789abcdef0123456789abcdef")
		rapid.Check(t, func(t *rapid.T) {
			base := genValidRunTokenClaims().Draw(t, "base")

			// look_around with non-read_only_sweep PolicyMode or non-empty ParticipantTaskID fails.
			la := base
			la.ContextKind = ContextKindLookAround
			la.ParticipantTaskID = ""
			la.PolicyMode = rapid.SampledFrom([]string{PolicyModeDefault, "", "admin", "sweep"}).Draw(t, "badLAPolicy")
			if err := validateRunTokenClaims(la); !errors.Is(err, ErrInvalid) {
				t.Fatalf("look_around with policy %q err = %v, want ErrInvalid", la.PolicyMode, err)
			}
			if _, err := SignRunToken(signingKey, la); !errors.Is(err, ErrInvalid) {
				t.Fatalf("SignRunToken accepted look_around with policy %q", la.PolicyMode)
			}
			laTask := base
			laTask.ContextKind = ContextKindLookAround
			laTask.PolicyMode = PolicyModeReadOnlySweep
			laTask.ParticipantTaskID = genRunTokenIDValue("task_").Draw(t, "laTaskID")
			if err := validateRunTokenClaims(laTask); !errors.Is(err, ErrInvalid) {
				t.Fatalf("look_around with non-empty ParticipantTaskID err = %v, want ErrInvalid", err)
			}

			// task with ParticipantTaskID != ContextID fails.
			badTask := base
			badTask.ContextKind = ContextKindTask
			badTask.ParticipantTaskID = rapid.String().Filter(func(s string) bool {
				return s != badTask.ContextID
			}).Draw(t, "mismatchTaskID")
			if err := validateRunTokenClaims(badTask); !errors.Is(err, ErrInvalid) {
				t.Fatalf("task with mismatched ParticipantTaskID err = %v, want ErrInvalid", err)
			}

			// room and document with non-empty ParticipantTaskID fail.
			nonTaskKind := rapid.SampledFrom([]string{ContextKindRoom, ContextKindDocument}).Draw(t, "nonTaskKind")
			badNonTask := base
			badNonTask.ContextKind = nonTaskKind
			badNonTask.ParticipantTaskID = rapid.StringMatching(`[A-Za-z0-9_-]{1,24}`).Draw(t, "unexpectedTaskID")
			if err := validateRunTokenClaims(badNonTask); !errors.Is(err, ErrInvalid) {
				t.Fatalf("%s with non-empty ParticipantTaskID err = %v, want ErrInvalid", nonTaskKind, err)
			}

			// Invalid EXP <= IAT, IAT <= 0, negative AssignmentRevision, bad JTI, or unknown ContextKind fail.
			badExp := base
			badExp.EXP = rapid.Int64Range(0, base.IAT).Draw(t, "badEXP")
			if err := validateRunTokenClaims(badExp); !errors.Is(err, ErrInvalid) {
				t.Fatalf("EXP<=IAT err = %v, want ErrInvalid", err)
			}

			badRev := base
			badRev.AssignmentRevision = rapid.Int64Range(-1000, -1).Draw(t, "badRev")
			if err := validateRunTokenClaims(badRev); !errors.Is(err, ErrInvalid) {
				t.Fatalf("negative AssignmentRevision err = %v, want ErrInvalid", err)
			}

			badJTI := base
			badJTI.JTI = rapid.SampledFrom([]string{"", "th_run_123", runTokenIDPrefix + strings.Repeat("a", 120)}).Draw(t, "badJTI")
			if err := validateRunTokenClaims(badJTI); !errors.Is(err, ErrInvalid) {
				t.Fatalf("invalid JTI %q err = %v, want ErrInvalid", badJTI.JTI, err)
			}

			badKind := base
			badKind.ContextKind = rapid.String().Filter(func(s string) bool {
				return s != ContextKindRoom && s != ContextKindTask && s != ContextKindLookAround && s != ContextKindDocument
			}).Draw(t, "badKind")
			if err := validateRunTokenClaims(badKind); !errors.Is(err, ErrInvalid) {
				t.Fatalf("unknown ContextKind %q err = %v, want ErrInvalid", badKind.ContextKind, err)
			}
		})
	})

	t.Run("ParseExternalTaintJSON_and_truncateRunes", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// Arbitrary bytes never panic; invalid JSON returns zero ExternalTaint.
			raw := rapid.SliceOf(rapid.Byte()).Draw(t, "rawJSON")
			got := ParseExternalTaintJSON(raw)
			if !json.Valid(raw) && got != (ExternalTaint{}) {
				t.Fatalf("ParseExternalTaintJSON returned non-zero %+v for invalid JSON", got)
			}

			// Valid ExternalTaint round-trips cleanly.
			taint := ExternalTaint{
				Tainted:             rapid.Bool().Draw(t, "tainted"),
				Provider:            rapid.StringN(0, 20, -1).Draw(t, "provider"),
				LinkID:              rapid.StringN(0, 20, -1).Draw(t, "linkID"),
				AskerExternalUserID: rapid.StringN(0, 20, -1).Draw(t, "askerID"),
				AskerDisplayName:    rapid.StringN(0, 20, -1).Draw(t, "askerName"),
				AgentDisplayName:    rapid.StringN(0, 20, -1).Draw(t, "agentName"),
				InheritedFromRunID:  rapid.StringN(0, 20, -1).Draw(t, "inherited"),
			}
			encoded, err := json.Marshal(taint)
			if err != nil {
				t.Fatalf("json.Marshal(ExternalTaint) failed: %v", err)
			}
			if parsed := ParseExternalTaintJSON(encoded); parsed != taint {
				t.Fatalf("ParseExternalTaintJSON roundtrip = %+v, want %+v", parsed, taint)
			}

			// truncateRunes preserves UTF-8 validity, prefix relation, and rune bound.
			s := genUnicodeDisplayName().Draw(t, "text")
			limit := rapid.IntRange(1, 200).Draw(t, "limit")
			trunc := truncateRunes(s, limit)
			if !utf8.ValidString(trunc) {
				t.Fatalf("truncateRunes produced invalid UTF-8")
			}
			if !strings.HasPrefix(s, trunc) {
				t.Fatalf("truncateRunes output is not a prefix of input")
			}
			wantCount := min(utf8.RuneCountInString(s), limit)
			if utf8.RuneCountInString(trunc) != wantCount {
				t.Fatalf("truncateRunes rune count = %d, want %d", utf8.RuneCountInString(trunc), wantCount)
			}
		})
	})
}
