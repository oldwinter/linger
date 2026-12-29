package imchannel

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type capturingClaimStore struct {
	*fakeStore
	capMu              sync.Mutex
	lastClaimParams    store.ClaimIMChannelPairingChallengeParams
	claimCalls         int
	failedAttemptCalls int
	getByIDCalls       int
}

var _ Store = (*capturingClaimStore)(nil)

func (c *capturingClaimStore) GetIMChannelBindingByID(ctx context.Context, id string) (store.ImChannelBinding, error) {
	c.capMu.Lock()
	c.getByIDCalls++
	c.capMu.Unlock()
	return c.fakeStore.GetIMChannelBindingByID(ctx, id)
}

func (c *capturingClaimStore) RecordIMChannelPairingFailedAttempt(
	ctx context.Context,
	arg store.RecordIMChannelPairingFailedAttemptParams,
) (store.RecordIMChannelPairingFailedAttemptRow, error) {
	c.capMu.Lock()
	c.failedAttemptCalls++
	c.capMu.Unlock()
	return c.fakeStore.RecordIMChannelPairingFailedAttempt(ctx, arg)
}

func (c *capturingClaimStore) ClaimIMChannelPairingChallenge(
	ctx context.Context,
	arg store.ClaimIMChannelPairingChallengeParams,
) (store.ImChannelBinding, error) {
	c.capMu.Lock()
	c.lastClaimParams = arg
	c.claimCalls++
	c.capMu.Unlock()
	return c.fakeStore.ClaimIMChannelPairingChallenge(ctx, arg)
}

func (c *capturingClaimStore) counts() (getByID, failedAttempts, claims int) {
	c.capMu.Lock()
	defer c.capMu.Unlock()
	return c.getByIDCalls, c.failedAttemptCalls, c.claimCalls
}

func TestClaimPairingCodeRemoteDisplayNameUTF8BoundaryTruncationAndIdempotence(t *testing.T) {
	t.Parallel()

	zwjFamily := "\U0001f468\u200d\U0001f469\u200d\U0001f467" // 18 bytes, 5 runes, 1 grapheme cluster
	// 14 * 18 = 252 bytes. Prefixing "abcd" makes 256 exact; "abcde" (5 bytes) + 14*18 = 257 bytes
	// places byte 256 at offset 3 of the final 4-byte girl rune, truncating cleanly at byte 253 (after ZWJ).
	cases := []struct {
		name      string
		input     string
		want      string
		wantNull  bool
		validOrig bool
	}{
		{
			name:      "japanese_cut_offset_1_issue_2988",
			input:     strings.Repeat("\u3042", 86), // 258 bytes -> byte 256 inside rune #86
			want:      strings.Repeat("\u3042", 85), // 255 bytes
			validOrig: true,
		},
		{
			name:      "japanese_cut_offset_0_exact_boundary",
			input:     "a" + strings.Repeat("\u3042", 86), // 259 bytes
			want:      "a" + strings.Repeat("\u3042", 85), // 256 bytes
			validOrig: true,
		},
		{
			name:      "japanese_cut_offset_2",
			input:     "ab" + strings.Repeat("\u3042", 86), // 260 bytes
			want:      "ab" + strings.Repeat("\u3042", 84), // 254 bytes
			validOrig: true,
		},
		{
			name:      "chinese_cut_offset_1",
			input:     strings.Repeat("\u4e2d", 86), // 258 bytes
			want:      strings.Repeat("\u4e2d", 85), // 255 bytes
			validOrig: true,
		},
		{
			name:      "chinese_cut_offset_2",
			input:     "ab" + strings.Repeat("\u4e2d", 86), // 260 bytes
			want:      "ab" + strings.Repeat("\u4e2d", 84), // 254 bytes
			validOrig: true,
		},
		{
			name:      "two_byte_utf8_cut_offset_1",
			input:     "a" + strings.Repeat("\u00e9", 128), // 257 bytes
			want:      "a" + strings.Repeat("\u00e9", 127), // 255 bytes
			validOrig: true,
		},
		{
			name:      "emoji_4byte_cut_offset_0",
			input:     strings.Repeat("\U0001f680", 65), // 260 bytes
			want:      strings.Repeat("\U0001f680", 64), // 256 bytes
			validOrig: true,
		},
		{
			name:      "emoji_4byte_cut_offset_1",
			input:     "abc" + strings.Repeat("\U0001f680", 64), // 259 bytes
			want:      "abc" + strings.Repeat("\U0001f680", 63), // 255 bytes
			validOrig: true,
		},
		{
			name:      "emoji_4byte_cut_offset_2",
			input:     "ab" + strings.Repeat("\U0001f680", 64), // 258 bytes
			want:      "ab" + strings.Repeat("\U0001f680", 63), // 254 bytes
			validOrig: true,
		},
		{
			name:      "emoji_4byte_cut_offset_3",
			input:     "a" + strings.Repeat("\U0001f680", 64), // 257 bytes
			want:      "a" + strings.Repeat("\U0001f680", 63), // 253 bytes
			validOrig: true,
		},
		{
			name:      "zwj_emoji_rune_boundary_vs_grapheme",
			input:     "abcde" + strings.Repeat(zwjFamily, 14), // 257 bytes
			want:      "abcde" + strings.Repeat(zwjFamily, 13) + "\U0001f468\u200d\U0001f469\u200d",
			validOrig: true,
		},
		{
			name:      "exact_limit_ascii_256",
			input:     strings.Repeat("a", 256),
			want:      strings.Repeat("a", 256),
			validOrig: true,
		},
		{
			name:      "exact_limit_multibyte_256",
			input:     "a" + strings.Repeat("\u3042", 85),
			want:      "a" + strings.Repeat("\u3042", 85),
			validOrig: true,
		},
		{
			name:      "exact_limit_emoji_256",
			input:     strings.Repeat("\U0001f680", 64),
			want:      strings.Repeat("\U0001f680", 64),
			validOrig: true,
		},
		{
			name:      "single_ascii_over_limit_257",
			input:     strings.Repeat("a", 257),
			want:      strings.Repeat("a", 256),
			validOrig: true,
		},
		{
			name:      "short_multibyte_string",
			input:     "@\u5f20\u4f1f_\U0001f680",
			want:      "@\u5f20\u4f1f_\U0001f680",
			validOrig: true,
		},
		{
			name:      "empty_string",
			input:     "",
			wantNull:  true,
			validOrig: true,
		},
		{
			name:      "whitespace_only",
			input:     "   \t\r\n  ",
			wantNull:  true,
			validOrig: true,
		},
		{
			name:      "leading_trailing_whitespace_trimmed_before_cap",
			input:     "   " + strings.Repeat("\u3042", 86) + "   ",
			want:      strings.Repeat("\u3042", 85),
			validOrig: true,
		},
		{
			name:      "boundary_trailing_space_stays_idempotent",
			input:     strings.Repeat("a", 255) + " b",
			want:      strings.Repeat("a", 255),
			validOrig: true,
		},
		{
			name:      "already_invalid_utf8_stripped",
			input:     "Owner\xffName",
			want:      "OwnerName",
			validOrig: false,
		},
		{
			name:      "already_invalid_utf8_at_limit_boundary",
			input:     strings.Repeat("a", 255) + "\xe3" + "b",
			want:      strings.Repeat("a", 255) + "b",
			validOrig: false,
		},
		{
			name:      "already_invalid_utf8_only_null",
			input:     " \xff\xfe ",
			wantNull:  true,
			validOrig: false,
		},
		{
			name:      "nul_byte_stripped",
			input:     "Owner\x00Name",
			want:      "OwnerName",
			validOrig: false,
		},
	}

	now := time.Date(2026, 12, 28, 8, 0, 0, 0, time.UTC)

	claimOnce := func(t *testing.T, displayName string) store.ClaimIMChannelPairingChallengeParams {
		t.Helper()
		cs := &capturingClaimStore{fakeStore: newFakeStore()}
		fn := &fakeNode{testResult: NodeTestResult{OK: true, BotID: "12345", BotUsername: "utf8_bot"}}
		svc := New(cs, &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), fn, nil)
		t.Cleanup(svc.Close)
		svc.now = func() time.Time { return now }

		cfgRes, err := svc.ConfigureProvider(
			context.Background(),
			"ten_1", "acc_1", "act_1", "telegram",
			map[string]any{"bot_token": "12345:AAH_utf8_regression_token_123456"},
			nil,
		)
		if err != nil {
			t.Fatalf("ConfigureProvider: %v", err)
		}
		res, err := svc.ClaimPairingCode(context.Background(), cfgRes.Binding.ID, ClaimInput{
			SenderExternalID:  "tg_owner_99",
			Code:              cfgRes.PairingCode,
			RemoteDisplayName: displayName,
		})
		if err != nil || !res.Claimed || res.RemoteUserID != "tg_owner_99" || res.Reason != "claimed" {
			t.Fatalf("ClaimPairingCode = %+v, %v", res, err)
		}
		if _, _, claims := cs.counts(); claims != 1 {
			t.Fatalf("claimCalls = %d, want 1", claims)
		}
		return cs.lastClaimParams
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			params := claimOnce(t, tc.input)
			if params.RemoteUserID != "tg_owner_99" {
				t.Fatalf("RemoteUserID = %q, want tg_owner_99", params.RemoteUserID)
			}
			if tc.wantNull {
				if params.RemoteDisplayName.Valid {
					t.Fatalf("RemoteDisplayName unexpectedly valid: %q", params.RemoteDisplayName.String)
				}
				return
			}
			if !params.RemoteDisplayName.Valid {
				t.Fatal("RemoteDisplayName unexpectedly NULL")
			}
			got := params.RemoteDisplayName.String
			if !utf8.ValidString(got) {
				t.Fatalf("RemoteDisplayName passed to SQL is invalid UTF-8: len=%d tail=%x", len(got), []byte(got[max(0, len(got)-8):]))
			}
			if len(got) > 256 {
				t.Fatalf("RemoteDisplayName exceeded 256 bytes: len=%d", len(got))
			}
			if got != tc.want {
				t.Fatalf("RemoteDisplayName = %q (len=%d), want %q (len=%d)", got, len(got), tc.want, len(tc.want))
			}
			if tc.validOrig {
				trimmed := strings.TrimSpace(tc.input)
				if !strings.HasPrefix(trimmed, got) {
					t.Fatalf("RemoteDisplayName is not a lossless prefix of trimmed input")
				}
			}

			// Idempotence: feeding the normalized display name back yields identical SQL parameter.
			params2 := claimOnce(t, got)
			if !params2.RemoteDisplayName.Valid || params2.RemoteDisplayName.String != got {
				t.Fatalf("ClaimPairingCode RemoteDisplayName not idempotent: first=%q second=%+v", got, params2.RemoteDisplayName)
			}
		})
	}
}

func TestClaimPairingCodeDirectValidationRejectsInvalidInputsWithoutSideEffects(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 29, 8, 0, 0, 0, time.UTC)
	mixedSender256 := strings.Repeat("u", 200) + strings.Repeat("\u4e2d", 40) + strings.Repeat("\U0001f680", 16) // 256 runes, 384 bytes
	mixedSender257 := mixedSender256 + "\U0001f680"                                                              // 257 runes, 388 bytes

	newClaimEnv := func(t *testing.T) (*Service, *capturingClaimStore, PairingChallengeResult) {
		t.Helper()
		cs := &capturingClaimStore{fakeStore: newFakeStore()}
		fn := &fakeNode{testResult: NodeTestResult{OK: true, BotID: "12345", BotUsername: "claim_val_bot"}}
		svc := New(cs, &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), fn, nil)
		t.Cleanup(svc.Close)
		svc.now = func() time.Time { return now }

		cfgRes, err := svc.ConfigureProvider(
			context.Background(),
			"ten_1", "acc_1", "act_1", "telegram",
			map[string]any{"bot_token": "12345:AAH_claim_validation_token_12345"},
			nil,
		)
		if err != nil {
			t.Fatalf("ConfigureProvider: %v", err)
		}
		return svc, cs, cfgRes
	}

	deepPatch := map[string]any{"leaf": "ok"}
	for range 70 {
		deepPatch = map[string]any{"next": deepPatch}
	}

	invalidCases := []struct {
		name      string
		bindingID string
		input     func(code string) ClaimInput
	}{
		{
			name:      "binding_id_invalid_utf8",
			bindingID: "imc_\xffbad",
			input:     func(code string) ClaimInput { return ClaimInput{SenderExternalID: "owner_1", Code: code} },
		},
		{
			name:      "binding_id_nul",
			bindingID: "imc_\x00bad",
			input:     func(code string) ClaimInput { return ClaimInput{SenderExternalID: "owner_1", Code: code} },
		},
		{
			name: "sender_invalid_utf8_0xff",
			input: func(code string) ClaimInput {
				return ClaimInput{SenderExternalID: "owner_\xffbad", Code: code}
			},
		},
		{
			name: "sender_truncated_multibyte_0xe3",
			input: func(code string) ClaimInput {
				return ClaimInput{SenderExternalID: "owner_\xe3bad", Code: code}
			},
		},
		{
			name: "sender_nul",
			input: func(code string) ClaimInput {
				return ClaimInput{SenderExternalID: "owner_\x00bad", Code: code}
			},
		},
		{
			name: "sender_257_ascii_codepoints",
			input: func(code string) ClaimInput {
				return ClaimInput{SenderExternalID: strings.Repeat("u", 257), Code: code}
			},
		},
		{
			name: "sender_257_mixed_multibyte_codepoints",
			input: func(code string) ClaimInput {
				return ClaimInput{SenderExternalID: mixedSender257, Code: code}
			},
		},
		{
			name: "code_invalid_utf8",
			input: func(string) ClaimInput {
				return ClaimInput{SenderExternalID: "owner_1", Code: "AB\xffCD1"}
			},
		},
		{
			name: "code_nul",
			input: func(string) ClaimInput {
				return ClaimInput{SenderExternalID: "owner_1", Code: "AB\x00CD1"}
			},
		},
		{
			name: "patch_nested_map_value_nul",
			input: func(code string) ClaimInput {
				return ClaimInput{
					SenderExternalID:  "owner_1",
					Code:              code,
					AdapterStatePatch: map[string]any{"nested": map[string]any{"thread": "t\x00bad"}},
				}
			},
		},
		{
			name: "patch_nested_map_value_invalid_utf8",
			input: func(code string) ClaimInput {
				return ClaimInput{
					SenderExternalID:  "owner_1",
					Code:              code,
					AdapterStatePatch: map[string]any{"nested": map[string]any{"thread": "t\xffbad"}},
				}
			},
		},
		{
			name: "patch_nested_map_key_invalid_utf8",
			input: func(code string) ClaimInput {
				return ClaimInput{
					SenderExternalID:  "owner_1",
					Code:              code,
					AdapterStatePatch: map[string]any{"nested": map[string]any{"bad\xffkey": "ok"}},
				}
			},
		},
		{
			name: "patch_nested_map_key_nul",
			input: func(code string) ClaimInput {
				return ClaimInput{
					SenderExternalID:  "owner_1",
					Code:              code,
					AdapterStatePatch: map[string]any{"nested": map[string]any{"bad\x00key": "ok"}},
				}
			},
		},
		{
			name: "patch_nested_slice_invalid_utf8",
			input: func(code string) ClaimInput {
				return ClaimInput{
					SenderExternalID:  "owner_1",
					Code:              code,
					AdapterStatePatch: map[string]any{"items": []any{"ok", map[string]any{"v": "bad\xe3"}}},
				}
			},
		},
		{
			name: "patch_typed_map_string_string_nul",
			input: func(code string) ClaimInput {
				return ClaimInput{
					SenderExternalID:  "owner_1",
					Code:              code,
					AdapterStatePatch: map[string]any{"meta": map[string]string{"k": "v\x00bad"}},
				}
			},
		},
		{
			name: "patch_typed_string_slice_invalid_utf8",
			input: func(code string) ClaimInput {
				return ClaimInput{
					SenderExternalID:  "owner_1",
					Code:              code,
					AdapterStatePatch: map[string]any{"tags": []string{"ok", "bad\xff"}},
				}
			},
		},
		{
			name: "patch_raw_json_escaped_nul",
			input: func(code string) ClaimInput {
				return ClaimInput{
					SenderExternalID:  "owner_1",
					Code:              code,
					AdapterStatePatch: map[string]any{"raw": json.RawMessage(`{"k":"bad\u0000v"}`)},
				}
			},
		},
		{
			name: "patch_raw_json_invalid_utf8",
			input: func(code string) ClaimInput {
				return ClaimInput{
					SenderExternalID:  "owner_1",
					Code:              code,
					AdapterStatePatch: map[string]any{"raw": json.RawMessage([]byte("{\"k\":\"bad\xff\"}"))},
				}
			},
		},
		{
			name: "patch_raw_json_escaped_lone_surrogate",
			input: func(code string) ClaimInput {
				return ClaimInput{
					SenderExternalID:  "owner_1",
					Code:              code,
					AdapterStatePatch: map[string]any{"raw": json.RawMessage(`{"k":"bad\uD800v"}`)},
				}
			},
		},
		{
			name: "patch_excessive_nesting_depth",
			input: func(code string) ClaimInput {
				return ClaimInput{
					SenderExternalID:  "owner_1",
					Code:              code,
					AdapterStatePatch: deepPatch,
				}
			},
		},
	}

	for _, tc := range invalidCases {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			t.Parallel()
			svc, cs, cfgRes := newClaimEnv(t)
			targetBinding := tc.bindingID
			if targetBinding == "" {
				targetBinding = cfgRes.Binding.ID
			}
			res, err := svc.ClaimPairingCode(context.Background(), targetBinding, tc.input(cfgRes.PairingCode))
			if !errors.Is(err, ErrInvalid) || res.Claimed {
				t.Fatalf("ClaimPairingCode(%s) = (%+v, %v), want ErrInvalid", tc.name, res, err)
			}
			getCalls, failedCalls, claimCalls := cs.counts()
			if getCalls != 0 || failedCalls != 0 || claimCalls != 0 {
				t.Fatalf("ClaimPairingCode(%s) caused store side effects: getByID=%d failedAttempts=%d claims=%d",
					tc.name, getCalls, failedCalls, claimCalls)
			}
			// Pairing code must remain unconsumed and immediately claimable by a valid owner.
			okRes, okErr := svc.ClaimPairingCode(context.Background(), cfgRes.Binding.ID, ClaimInput{
				SenderExternalID: "owner_after_reject",
				Code:             cfgRes.PairingCode,
			})
			if okErr != nil || !okRes.Claimed || okRes.RemoteUserID != "owner_after_reject" {
				t.Fatalf("subsequent valid claim after %s failed: %+v, %v", tc.name, okRes, okErr)
			}
		})
	}

	validCases := []struct {
		name   string
		sender string
		patch  map[string]any
	}{
		{
			name:   "255_ascii_plus_e_acute_256_runes_257_bytes",
			sender: strings.Repeat("u", 255) + "\u00e9",
			patch:  map[string]any{"chat": map[string]any{"id": "c_1", "tags": []any{"a", "\u4e2d\U0001f680"}}},
		},
		{
			name:   "100_hanzi_100_runes_300_bytes",
			sender: strings.Repeat("\u4e2d", 100),
			patch:  map[string]any{"remote_user_id": "must_be_stripped", "chat_id": "room_100"},
		},
		{
			name:   "mixed_256_codepoints_384_bytes_with_valid_nested_patch",
			sender: mixedSender256,
			patch:  map[string]any{"meta": map[string]string{"lang": "zh-CN"}, "raw": json.RawMessage(`{"ok":true}`)},
		},
	}

	for _, tc := range validCases {
		t.Run("accept/"+tc.name, func(t *testing.T) {
			t.Parallel()
			svc, cs, cfgRes := newClaimEnv(t)
			res, err := svc.ClaimPairingCode(context.Background(), cfgRes.Binding.ID, ClaimInput{
				SenderExternalID:  tc.sender,
				Code:              cfgRes.PairingCode,
				RemoteDisplayName: "Valid Owner",
				AdapterStatePatch: tc.patch,
			})
			if err != nil || !res.Claimed || res.RemoteUserID != tc.sender {
				t.Fatalf("ClaimPairingCode(%s) = (%+v, %v), want claimed for %q", tc.name, res, err, tc.sender)
			}
			if cs.lastClaimParams.RemoteUserID != tc.sender {
				t.Fatalf("persisted RemoteUserID = %q, want %q", cs.lastClaimParams.RemoteUserID, tc.sender)
			}
			if tc.name == "100_hanzi_100_runes_300_bytes" {
				var persistedPatch map[string]any
				if err := json.Unmarshal(cs.lastClaimParams.AdapterStatePatch, &persistedPatch); err != nil {
					t.Fatalf("unmarshal patch: %v", err)
				}
				if _, leaked := persistedPatch["remote_user_id"]; leaked {
					t.Fatalf("remote_user_id must still be stripped from claim patch: %#v", persistedPatch)
				}
				if persistedPatch["chat_id"] != "room_100" {
					t.Fatalf("chat_id lost from patch: %#v", persistedPatch)
				}
			}
		})
	}
}
