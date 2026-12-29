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

	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type capturingClaimStore struct {
	*fakeStore
	lastClaimParams store.ClaimIMChannelPairingChallengeParams
	claimCalls      int
}

var _ Store = (*capturingClaimStore)(nil)

type capturingLabelCollab struct {
	*fakeCollab
	labelMu     sync.Mutex
	openLabels  []string
	openChannel httpapi.RoomChannel
}

var _ Collaboration = (*capturingLabelCollab)(nil)

func (c *capturingLabelCollab) OpenAnotherMeChannel(
	ctx context.Context,
	accountID, tenantID string,
	channel httpapi.RoomChannel,
	label string,
) (collaboration.DirectRoom, error) {
	c.labelMu.Lock()
	c.openChannel = channel
	c.openLabels = append(c.openLabels, label)
	c.labelMu.Unlock()
	return c.fakeCollab.OpenAnotherMeChannel(ctx, accountID, tenantID, channel, label)
}

func (c *capturingLabelCollab) snapshotLabels() (httpapi.RoomChannel, []string) {
	c.labelMu.Lock()
	defer c.labelMu.Unlock()
	return c.openChannel, append([]string(nil), c.openLabels...)
}

func (c *capturingClaimStore) ClaimIMChannelPairingChallenge(
	ctx context.Context,
	arg store.ClaimIMChannelPairingChallengeParams,
) (store.ImChannelBinding, error) {
	c.lastClaimParams = arg
	c.claimCalls++
	return c.fakeStore.ClaimIMChannelPairingChallenge(ctx, arg)
}

func TestProviderDisplayLabelUTF8BoundaryTruncationAndIdempotence(t *testing.T) {
	t.Parallel()

	type providerSpec struct {
		id         string
		baseConfig map[string]any
		assertBase func(t *testing.T, cfg map[string]any)
	}

	providers := []providerSpec{
		{
			id:         "feishu",
			baseConfig: map[string]any{"region": " LARK "},
			assertBase: func(t *testing.T, cfg map[string]any) {
				t.Helper()
				if cfg["region"] != "lark" {
					t.Fatalf("feishu region = %#v, want lark", cfg["region"])
				}
			},
		},
		{
			id:         "telegram",
			baseConfig: map[string]any{},
			assertBase: func(t *testing.T, _ map[string]any) {},
		},
		{
			id:         "discord",
			baseConfig: map[string]any{},
			assertBase: func(t *testing.T, _ map[string]any) {},
		},
		{
			id:         "slack",
			baseConfig: map[string]any{},
			assertBase: func(t *testing.T, _ map[string]any) {},
		},
		{
			id:         "dingtalk",
			baseConfig: map[string]any{"card_template_id": "tpl_keep_me"},
			assertBase: func(t *testing.T, cfg map[string]any) {
				t.Helper()
				if cfg["card_template_id"] != "tpl_keep_me" {
					t.Fatalf("dingtalk card_template_id = %#v, want tpl_keep_me", cfg["card_template_id"])
				}
			},
		},
		{
			id:         "matrix",
			baseConfig: map[string]any{"homeserver_url": "https://matrix.example.test", "allow_private_network": false},
			assertBase: func(t *testing.T, cfg map[string]any) {
				t.Helper()
				if cfg["homeserver_url"] != "https://matrix.example.test" || cfg["allow_private_network"] != false {
					t.Fatalf("matrix base config altered: %#v", cfg)
				}
			},
		},
		{
			id:         "mattermost",
			baseConfig: map[string]any{"server_url": "https://mm.example.test", "allow_private_network": false},
			assertBase: func(t *testing.T, cfg map[string]any) {
				t.Helper()
				if cfg["server_url"] != "https://mm.example.test" || cfg["allow_private_network"] != false {
					t.Fatalf("mattermost base config altered: %#v", cfg)
				}
			},
		},
	}

	zwjFamily := "\U0001f468\u200d\U0001f469\u200d\U0001f467" // 18 bytes, 5 runes, 1 grapheme cluster
	// 7 * 18 = 126 bytes; adding one more pushes across 128 to 144 bytes.
	// At byte 128, the 8th cluster starts at byte 126 with a 4-byte rune (bytes 126..129),
	// so rune-boundary truncation stops cleanly at 126 bytes.
	// With 2 ASCII prefix bytes ("ab" + 7*18 = 128), exact limit keeps all 7 clusters.
	// With 4 ASCII prefix bytes ("abcd" + 7*18 = 130), byte 128 falls inside the 4-byte
	// girl rune of the 7th cluster (offset 126..129), keeping the valid UTF-8 prefix
	// ending at ZWJ (126 bytes), illustrating rune vs grapheme boundary behavior.
	cases := []struct {
		name      string
		input     string
		want      string
		wantOmit  bool
		validOrig bool
	}{
		{
			name:      "japanese_cut_offset_1_issue_2988",
			input:     "a" + strings.Repeat("\u3042", 43), // 130 bytes
			want:      "a" + strings.Repeat("\u3042", 42), // 127 bytes
			validOrig: true,
		},
		{
			name:      "japanese_cut_offset_2",
			input:     strings.Repeat("\u3042", 43), // 129 bytes
			want:      strings.Repeat("\u3042", 42), // 126 bytes
			validOrig: true,
		},
		{
			name:      "japanese_cut_offset_0_exact_boundary",
			input:     "ab" + strings.Repeat("\u3042", 43), // 131 bytes
			want:      "ab" + strings.Repeat("\u3042", 42), // 128 bytes
			validOrig: true,
		},
		{
			name:      "chinese_cut_offset_1",
			input:     "a" + strings.Repeat("\u4e2d", 43), // 130 bytes
			want:      "a" + strings.Repeat("\u4e2d", 42), // 127 bytes
			validOrig: true,
		},
		{
			name:      "chinese_cut_offset_2",
			input:     strings.Repeat("\u4e2d", 43), // 129 bytes
			want:      strings.Repeat("\u4e2d", 42), // 126 bytes
			validOrig: true,
		},
		{
			name:      "two_byte_utf8_cut_offset_1",
			input:     "a" + strings.Repeat("\u00e9", 64), // 129 bytes
			want:      "a" + strings.Repeat("\u00e9", 63), // 127 bytes
			validOrig: true,
		},
		{
			name:      "two_byte_utf8_cut_offset_0",
			input:     strings.Repeat("\u00e9", 65), // 130 bytes
			want:      strings.Repeat("\u00e9", 64), // 128 bytes
			validOrig: true,
		},
		{
			name:      "emoji_4byte_cut_offset_0",
			input:     strings.Repeat("\U0001f680", 33), // 132 bytes
			want:      strings.Repeat("\U0001f680", 32), // 128 bytes
			validOrig: true,
		},
		{
			name:      "emoji_4byte_cut_offset_1",
			input:     "abc" + strings.Repeat("\U0001f680", 32), // 131 bytes
			want:      "abc" + strings.Repeat("\U0001f680", 31), // 127 bytes
			validOrig: true,
		},
		{
			name:      "emoji_4byte_cut_offset_2",
			input:     "ab" + strings.Repeat("\U0001f680", 32), // 130 bytes
			want:      "ab" + strings.Repeat("\U0001f680", 31), // 126 bytes
			validOrig: true,
		},
		{
			name:      "emoji_4byte_cut_offset_3",
			input:     "a" + strings.Repeat("\U0001f680", 32), // 129 bytes
			want:      "a" + strings.Repeat("\U0001f680", 31), // 125 bytes
			validOrig: true,
		},
		{
			name:      "zwj_emoji_rune_boundary_vs_grapheme",
			input:     "abcd" + strings.Repeat(zwjFamily, 7), // 130 bytes
			want:      "abcd" + strings.Repeat(zwjFamily, 6) + "\U0001f468\u200d\U0001f469\u200d",
			validOrig: true,
		},
		{
			name:      "exact_limit_ascii_128",
			input:     strings.Repeat("a", 128),
			want:      strings.Repeat("a", 128),
			validOrig: true,
		},
		{
			name:      "exact_limit_multibyte_128",
			input:     "ab" + strings.Repeat("\u4e2d", 42),
			want:      "ab" + strings.Repeat("\u4e2d", 42),
			validOrig: true,
		},
		{
			name:      "exact_limit_emoji_128",
			input:     strings.Repeat("\U0001f680", 32),
			want:      strings.Repeat("\U0001f680", 32),
			validOrig: true,
		},
		{
			name:      "single_ascii_over_limit_129",
			input:     strings.Repeat("a", 129),
			want:      strings.Repeat("a", 128),
			validOrig: true,
		},
		{
			name:      "short_multibyte_string",
			input:     "\u4e2d\u6587\u3042\U0001f680",
			want:      "\u4e2d\u6587\u3042\U0001f680",
			validOrig: true,
		},
		{
			name:      "empty_string",
			input:     "",
			wantOmit:  true,
			validOrig: true,
		},
		{
			name:      "whitespace_only",
			input:     "  \t\n  ",
			wantOmit:  true,
			validOrig: true,
		},
		{
			name:      "leading_trailing_whitespace_trimmed_before_cap",
			input:     "   " + "a" + strings.Repeat("\u4e2d", 43) + "   ",
			want:      "a" + strings.Repeat("\u4e2d", 42),
			validOrig: true,
		},
		{
			name:      "boundary_trailing_space_stays_idempotent",
			input:     strings.Repeat("a", 127) + " b",
			want:      strings.Repeat("a", 127),
			validOrig: true,
		},
		{
			name:      "already_invalid_utf8_stripped",
			input:     "Bot\xffLabel",
			want:      "BotLabel",
			validOrig: false,
		},
		{
			name:      "already_invalid_utf8_at_limit_boundary",
			input:     strings.Repeat("a", 127) + "\xe3" + "b",
			want:      strings.Repeat("a", 127) + "b",
			validOrig: false,
		},
		{
			name:      "already_invalid_utf8_only_omitted",
			input:     " \xff\xfe ",
			wantOmit:  true,
			validOrig: false,
		},
		{
			name:      "nul_byte_handled_per_provider",
			input:     "Bot\x00Label",
			want:      "BotLabel",
			validOrig: false,
		},
	}

	for _, ps := range providers {
		desc, ok := LookupProvider(ps.id)
		if !ok || desc.NormalizeConfig == nil {
			t.Fatalf("provider %q missing NormalizeConfig", ps.id)
		}
		for _, tc := range cases {
			t.Run(ps.id+"/"+tc.name, func(t *testing.T) {
				t.Parallel()
				raw := make(map[string]any, len(ps.baseConfig)+1)
				for k, v := range ps.baseConfig {
					raw[k] = v
				}
				raw["display_label"] = tc.input

				cfg, err := desc.NormalizeConfig(raw)
				if ps.id == "dingtalk" && tc.name == "nul_byte_handled_per_provider" {
					if !errors.Is(err, ErrInvalid) {
						t.Fatalf("dingtalk NUL display_label err = %v, want ErrInvalid", err)
					}
					return
				}
				if err != nil {
					t.Fatalf("NormalizeConfig(%q): %v", ps.id, err)
				}
				ps.assertBase(t, cfg)

				gotVal, present := cfg["display_label"]
				if tc.wantOmit {
					if present {
						t.Fatalf("display_label unexpectedly present: %q", gotVal)
					}
					return
				}
				got, ok := gotVal.(string)
				if !present || !ok {
					t.Fatalf("display_label missing or non-string: %#v", gotVal)
				}
				if !utf8.ValidString(got) {
					t.Fatalf("display_label is invalid UTF-8: len=%d bytes=%x", len(got), []byte(got))
				}
				if len(got) > 128 {
					t.Fatalf("display_label exceeded 128 bytes: len=%d", len(got))
				}
				if got != tc.want {
					t.Fatalf("display_label = %q (len=%d), want %q (len=%d)", got, len(got), tc.want, len(tc.want))
				}
				if tc.validOrig {
					trimmed := strings.TrimSpace(tc.input)
					if !strings.HasPrefix(trimmed, got) {
						t.Fatalf("display_label is not a lossless prefix of trimmed input")
					}
				}

				// Idempotence: re-normalizing the normalized config must be a no-op.
				cfg2, err := desc.NormalizeConfig(cfg)
				if err != nil {
					t.Fatalf("second NormalizeConfig(%q): %v", ps.id, err)
				}
				if cfg2["display_label"] != got {
					t.Fatalf("NormalizeConfig not idempotent: first=%q second=%#v", got, cfg2["display_label"])
				}
			})
		}
	}

	t.Run("dingtalk_preserves_control_char_and_type_checks_and_card_template", func(t *testing.T) {
		t.Parallel()
		desc, _ := LookupProvider("dingtalk")
		mixed256 := strings.Repeat("a", 200) + strings.Repeat("\u4e2d", 40) + strings.Repeat("\U0001f680", 16) // 256 runes, 384 bytes
		mixed257 := mixed256 + "\U0001f680"                                                                    // 257 runes, 388 bytes
		for _, bad := range []map[string]any{
			{"display_label": "bot\nname"},
			{"display_label": "bot\x00name"},
			{"display_label": strings.Repeat("a", 127) + "\tb"},
			{"display_label": 42},
			{"card_template_id": "tpl\x01bad"},
			{"card_template_id": "tpl\x00bad"},
			{"card_template_id": "tpl\xffbad"},
			{"card_template_id": strings.Repeat("c", dingTalkCardTemplateMaxLen+1)},
			{"card_template_id": mixed257},
			{"card_template_id": 123},
		} {
			if _, err := desc.NormalizeConfig(bad); !errors.Is(err, ErrInvalid) {
				t.Fatalf("expected ErrInvalid for DingTalk config %#v, got %v", bad, err)
			}
		}

		// OpenAPI DingTalkChannelConfig.card_template_id maxLength=256 counts Unicode code points.
		// Valid values up to 256 code points are accepted verbatim without losing any bytes.
		exactASCII256 := strings.Repeat("c", dingTalkCardTemplateMaxLen)
		ascii255EAcute := strings.Repeat("a", dingTalkCardTemplateMaxLen-1) + "\u00e9" // 256 runes, 257 bytes
		hanzi100 := strings.Repeat("\u4e2d", 100)                                      // 100 runes, 300 bytes
		for _, tc := range []struct {
			name  string
			input string
			want  string
		}{
			{name: "exact_256_ascii", input: exactASCII256, want: exactASCII256},
			{name: "255_ascii_plus_e_acute_256_runes_257_bytes", input: ascii255EAcute, want: ascii255EAcute},
			{name: "100_hanzi_100_runes_300_bytes", input: hanzi100, want: hanzi100},
			{name: "mixed_with_4byte_emoji_256_runes_384_bytes", input: mixed256, want: mixed256},
			{name: "trimmed_valid", input: "  tpl_exact  ", want: "tpl_exact"},
		} {
			cfg, err := desc.NormalizeConfig(map[string]any{"card_template_id": tc.input})
			if err != nil || cfg["card_template_id"] != tc.want {
				t.Fatalf("DingTalk card_template_id %s = (%#v, %v), want %q", tc.name, cfg, err, tc.want)
			}
		}

		// Optional/blank card_template_id remains omitted for default Markdown card semantics.
		for _, blank := range []map[string]any{
			{},
			{"card_template_id": ""},
			{"card_template_id": "   \t  "},
			{"card_template_id": nil},
		} {
			cfg, err := desc.NormalizeConfig(blank)
			if err != nil {
				t.Fatalf("DingTalk optional card_template_id %#v failed: %v", blank, err)
			}
			if _, present := cfg["card_template_id"]; present {
				t.Fatalf("DingTalk optional card_template_id %#v unexpectedly present: %#v", blank, cfg)
			}
		}
	})
}

func TestConfigureProviderDisplayLabelFallbackAndDingTalkCardTemplateRejection(t *testing.T) {
	t.Parallel()

	hanzi43 := strings.Repeat("\u4e2d", 43) // 129 bytes
	hanzi42 := strings.Repeat("\u4e2d", 42) // 126 bytes

	t.Run("fallback_display_label_sanitization_truncation_and_priority", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name            string
			customLabel     string
			nodeLabel       string
			botID           string
			botUsername     string
			wantDisplay     string
			wantBotUsername string
			wantBotID       string
		}{
			{
				name:            "custom_label_wins_over_fallbacks",
				customLabel:     "  Custom Bot  ",
				nodeLabel:       "Node Label",
				botID:           "bot_100",
				botUsername:     "real_bot",
				wantDisplay:     "Custom Bot",
				wantBotUsername: "real_bot",
				wantBotID:       "bot_100",
			},
			{
				name:            "node_display_label_43_hanzi_129b_truncated_on_rune_boundary",
				customLabel:     "",
				nodeLabel:       hanzi43,
				botID:           "bot_101",
				botUsername:     "real_bot",
				wantDisplay:     hanzi42,
				wantBotUsername: "real_bot",
				wantBotID:       "bot_101",
			},
			{
				name:            "custom_cleaned_empty_falls_back_to_sanitized_node_label",
				customLabel:     " \x00\xff ",
				nodeLabel:       "Node\x00Label\xff",
				botID:           "bot_102",
				botUsername:     "real_bot",
				wantDisplay:     "NodeLabel",
				wantBotUsername: "real_bot",
				wantBotID:       "bot_102",
			},
			{
				name:            "node_display_label_whitespace_does_not_swallow_bot_username",
				customLabel:     "   ",
				nodeLabel:       "   \t\n  ",
				botID:           "bot_103",
				botUsername:     "real_bot",
				wantDisplay:     "@real_bot",
				wantBotUsername: "real_bot",
				wantBotID:       "bot_103",
			},
			{
				name:            "node_display_label_cleaned_empty_falls_back_to_43_hanzi_bot_username",
				customLabel:     "",
				nodeLabel:       "\x00\xff",
				botID:           "bot_104",
				botUsername:     hanzi43,
				wantDisplay:     "@" + hanzi42,
				wantBotUsername: hanzi43,
				wantBotID:       "bot_104",
			},
			{
				name:            "bot_username_126_ascii_plus_e_acute_capped_in_final_at_form",
				customLabel:     "",
				nodeLabel:       "",
				botID:           "bot_105",
				botUsername:     strings.Repeat("a", 126) + "\u00e9", // 128B raw -> 129B with '@'
				wantDisplay:     "@" + strings.Repeat("a", 126),      // 127B valid UTF-8
				wantBotUsername: strings.Repeat("a", 126) + "\u00e9",
				wantBotID:       "bot_105",
			},
			{
				name:            "bot_username_128_ascii_capped_in_final_at_form",
				customLabel:     "",
				nodeLabel:       "",
				botID:           "bot_106",
				botUsername:     strings.Repeat("a", 128),
				wantDisplay:     "@" + strings.Repeat("a", 127),
				wantBotUsername: strings.Repeat("a", 128),
				wantBotID:       "bot_106",
			},
			{
				name:            "whitespace_bot_username_with_empty_node_label_never_produces_lone_at",
				customLabel:     "",
				nodeLabel:       "",
				botID:           "bot_107",
				botUsername:     "   \t ",
				wantDisplay:     "Telegram",
				wantBotUsername: "   \t ",
				wantBotID:       "bot_107",
			},
			{
				name:            "whitespace_node_label_and_bot_username_falls_back_to_provider_default",
				customLabel:     "",
				nodeLabel:       "   ",
				botID:           "bot_107b",
				botUsername:     "   \t ",
				wantDisplay:     "Telegram",
				wantBotUsername: "   \t ",
				wantBotID:       "bot_107b",
			},
			{
				name:            "node_label_nul_and_whitespace_bot_username_falls_back_to_provider_default",
				customLabel:     "",
				nodeLabel:       "\x00",
				botID:           "bot_108",
				botUsername:     "   ",
				wantDisplay:     "Telegram",
				wantBotUsername: "   ",
				wantBotID:       "bot_108",
			},
			{
				name:            "all_empty_uses_provider_display_name",
				customLabel:     "",
				nodeLabel:       "",
				botID:           "bot_109",
				botUsername:     "",
				wantDisplay:     "Telegram",
				wantBotUsername: "",
				wantBotID:       "bot_109",
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				fs := newFakeStore()
				collab := &capturingLabelCollab{fakeCollab: &fakeCollab{}}
				fn := &fakeNode{testResult: NodeTestResult{
					OK:           true,
					BotID:        tc.botID,
					BotUsername:  tc.botUsername,
					DisplayLabel: tc.nodeLabel,
				}}
				svc := New(fs, collab, &fakeDecisions{}, testSecretBox(t), fn, nil)
				cfgInput := map[string]any{}
				if tc.customLabel != "" {
					cfgInput["display_label"] = tc.customLabel
				}
				res, err := svc.ConfigureProvider(
					context.Background(),
					"ten_1", "acc_1", "act_1", "telegram",
					map[string]any{"bot_token": "12345:AAH_fallback_utf8_token_123456"},
					cfgInput,
				)
				if err != nil {
					t.Fatalf("ConfigureProvider: %v", err)
				}
				gotChannel, gotLabels := collab.snapshotLabels()
				if gotChannel != "telegram" || len(gotLabels) != 1 || gotLabels[0] != tc.wantDisplay {
					t.Fatalf("OpenAnotherMeChannel received channel=%q labels=%q, want channel=telegram label=%q", gotChannel, gotLabels, tc.wantDisplay)
				}
				stored := fs.bindings[res.Binding.ID]
				var cfg map[string]any
				if err := json.Unmarshal(stored.ConfigJson, &cfg); err != nil {
					t.Fatalf("unmarshal stored ConfigJson: %v", err)
				}
				gotDisplay, _ := cfg["display_label"].(string)
				if !utf8.ValidString(gotDisplay) || strings.ContainsRune(gotDisplay, 0) || len(gotDisplay) > imChannelDisplayLabelMaxBytes {
					t.Fatalf("stored display_label unsafe: %q (len=%d valid=%v)", gotDisplay, len(gotDisplay), utf8.ValidString(gotDisplay))
				}
				if gotDisplay != tc.wantDisplay {
					t.Fatalf("stored display_label = %q (len=%d), want %q (len=%d)", gotDisplay, len(gotDisplay), tc.wantDisplay, len(tc.wantDisplay))
				}
				if res.Binding.DisplayLabel != tc.wantDisplay {
					t.Fatalf("returned DisplayLabel = %q, want %q", res.Binding.DisplayLabel, tc.wantDisplay)
				}
				gotBotID, _ := cfg["bot_id"].(string)
				if gotBotID != tc.wantBotID {
					t.Fatalf("stored bot_id = %q, want %q", gotBotID, tc.wantBotID)
				}
				gotBotUsername, _ := cfg["bot_username"].(string)
				if gotBotUsername != tc.wantBotUsername {
					t.Fatalf("stored bot_username = %q, want %q (must not be rewritten)", gotBotUsername, tc.wantBotUsername)
				}
			})
		}
	})

	// Test pure display-label fallback sanitization for NUL/invalid botUsername separately
	// from ConfigureProvider persistence, because PostgreSQL jsonb rejects untouched NUL
	// bot_username with SQLSTATE 22P05.
	t.Run("resolve_configured_display_label_pure_sanitization", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name        string
			custom      string
			nodeLabel   string
			botUsername string
			provider    string
			want        string
		}{
			{name: "nul_only_bot_username_skips_at", nodeLabel: "\x00", botUsername: "\x00", provider: "Telegram", want: "Telegram"},
			{name: "nul_and_invalid_utf8_bot_username_skips_at", nodeLabel: "\x00\xff", botUsername: "\x00\xff", provider: "Telegram", want: "Telegram"},
			{name: "invalid_utf8_only_bot_username_skips_at", botUsername: "\xff\xfe", provider: "Telegram", want: "Telegram"},
			{name: "bot_username_with_embedded_nul_sanitized_for_display_only", botUsername: "\x00alice\xff", provider: "Telegram", want: "@alice"},
			{name: "whitespace_only_bot_username_skips_at", botUsername: "  \t\n ", provider: "Telegram", want: "Telegram"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				got := resolveConfiguredDisplayLabel(tc.custom, tc.nodeLabel, tc.botUsername, tc.provider)
				if got != tc.want || !utf8.ValidString(got) || strings.ContainsRune(got, 0) || len(got) > imChannelDisplayLabelMaxBytes {
					t.Fatalf("resolveConfiguredDisplayLabel = %q, want %q", got, tc.want)
				}
			})
		}
	})

	t.Run("dingtalk_invalid_card_template_id_has_no_persistence_or_side_effects", func(t *testing.T) {
		t.Parallel()
		box := testSecretBox(t)
		existingSealed, err := box.Seal([]byte(`{"client_id":"cli_orig","client_secret":"sec_orig"}`))
		if err != nil {
			t.Fatal(err)
		}
		existingCfgJSON := []byte(`{"bot_id":"cli_orig","card_template_id":"tpl_orig","display_label":"Orig DingTalk"}`)
		fs := newFakeStore()
		fs.bindings["imc_dt_orig"] = store.ImChannelBinding{
			ID:                "imc_dt_orig",
			TenantID:          "ten_1",
			AccountID:         "acc_1",
			HumanActorID:      "act_1",
			Provider:          "dingtalk",
			Enabled:           true,
			SealedCredentials: existingSealed,
			ConfigJson:        append([]byte(nil), existingCfgJSON...),
		}
		fn := &fakeNode{testResult: NodeTestResult{OK: true, BotID: "cli_orig", BotUsername: "cli_orig"}}
		svc := New(fs, &fakeCollab{}, &fakeDecisions{}, box, fn, nil)

		mixed256 := strings.Repeat("a", 200) + strings.Repeat("\u4e2d", 40) + strings.Repeat("\U0001f680", 16) // 256 runes, 384 bytes
		mixed257 := mixed256 + "\U0001f680"                                                                    // 257 runes, 388 bytes
		invalidIDs := []string{
			strings.Repeat("c", dingTalkCardTemplateMaxLen+1), // 257 ASCII runes
			mixed257, // 257 mixed runes including 4-byte emoji
			"tpl\x00nul",
			"tpl\xffinvalid",
			"tpl\nctrl",
		}
		creds := map[string]any{"client_id": "cli_orig", "client_secret": "sec_orig"}
		for _, badID := range invalidIDs {
			if _, err := svc.TestProvider(context.Background(), "dingtalk", creds, map[string]any{"card_template_id": badID}); !errors.Is(err, ErrInvalid) {
				t.Fatalf("TestProvider(card_template_id runes=%d bytes=%d) err = %v, want ErrInvalid", utf8.RuneCountInString(badID), len(badID), err)
			}
			if _, err := svc.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "dingtalk", creds, map[string]any{"card_template_id": badID}); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ConfigureProvider(card_template_id runes=%d bytes=%d) err = %v, want ErrInvalid", utf8.RuneCountInString(badID), len(badID), err)
			}
		}

		if fn.testCalls != 0 {
			t.Fatalf("invalid card_template_id unexpectedly called Node TestChannel %d times", fn.testCalls)
		}
		if len(fn.revokeSnapshot()) != 0 {
			t.Fatalf("invalid card_template_id unexpectedly triggered revokes: %v", fn.revokeSnapshot())
		}
		if fs.upsertCount.Load() != 0 {
			t.Fatalf("invalid card_template_id unexpectedly upserted %d times", fs.upsertCount.Load())
		}
		if len(fs.bindings) != 1 || string(fs.bindings["imc_dt_orig"].ConfigJson) != string(existingCfgJSON) {
			t.Fatalf("existing DingTalk binding mutated on rejected card_template_id: %+v", fs.bindings)
		}

		// Valid >256-byte, <=256-codepoint IDs persist verbatim and survive blank-on-edit inheritance losslessly.
		validIDs := []struct {
			name string
			id   string
		}{
			{name: "255_ascii_plus_e_acute_256_runes_257_bytes", id: strings.Repeat("a", dingTalkCardTemplateMaxLen-1) + "\u00e9"},
			{name: "100_hanzi_100_runes_300_bytes", id: strings.Repeat("\u4e2d", 100)},
			{name: "mixed_with_4byte_emoji_256_runes_384_bytes", id: mixed256},
		}
		for _, tc := range validIDs {
			res, err := svc.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "dingtalk", creds, map[string]any{"card_template_id": tc.id})
			if err != nil {
				t.Fatalf("ConfigureProvider(%s): %v", tc.name, err)
			}
			var persistedCfg map[string]any
			if err := json.Unmarshal(fs.bindings[res.Binding.ID].ConfigJson, &persistedCfg); err != nil {
				t.Fatalf("unmarshal persisted DingTalk config (%s): %v", tc.name, err)
			}
			if persistedCard, _ := persistedCfg["card_template_id"].(string); persistedCard != tc.id {
				t.Fatalf("persisted card_template_id (%s) = %q (bytes=%d), want exact %q (bytes=%d)", tc.name, persistedCard, len(persistedCard), tc.id, len(tc.id))
			}

			// Blank-on-edit inheritance preserves the >256-byte, <=256-codepoint card_template_id losslessly.
			editRes, err := svc.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "dingtalk", map[string]any{"client_id": "cli_orig", "client_secret": ""}, map[string]any{"display_label": "Edited DingTalk"})
			if err != nil {
				t.Fatalf("ConfigureProvider blank-edit inherit (%s): %v", tc.name, err)
			}
			var inheritedCfg map[string]any
			if err := json.Unmarshal(fs.bindings[editRes.Binding.ID].ConfigJson, &inheritedCfg); err != nil {
				t.Fatalf("unmarshal inherited DingTalk config (%s): %v", tc.name, err)
			}
			if inheritedCard, _ := inheritedCfg["card_template_id"].(string); inheritedCard != tc.id {
				t.Fatalf("inherited card_template_id (%s) = %q (bytes=%d), want exact %q (bytes=%d)", tc.name, inheritedCard, len(inheritedCard), tc.id, len(tc.id))
			}
		}
	})

	t.Run("configure_and_refresh_forward_sanitized_display_label_to_open_another_me_channel", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name        string
			customLabel string
			wantLabel   string
		}{
			{
				name:        "exact_120_bytes_hanzi",
				customLabel: strings.Repeat("\u4e2d", 40),
				wantLabel:   strings.Repeat("\u4e2d", 40),
			},
			{
				name:        "truncated_128_bytes_hanzi",
				customLabel: "ab" + strings.Repeat("\u4e2d", 43),
				wantLabel:   "ab" + strings.Repeat("\u4e2d", 42),
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				fs := newFakeStore()
				collab := &capturingLabelCollab{fakeCollab: &fakeCollab{}}
				fn := &fakeNode{testResult: NodeTestResult{OK: true, BotID: "bot_refresh", BotUsername: "refresh_bot"}}
				svc := New(fs, collab, &fakeDecisions{}, testSecretBox(t), fn, nil)

				if _, err := svc.ConfigureProvider(
					context.Background(),
					"ten_1", "acc_1", "act_1", "telegram",
					map[string]any{"bot_token": "12345:AAH_refresh_label_token_123456"},
					map[string]any{"display_label": tc.customLabel},
				); err != nil {
					t.Fatalf("ConfigureProvider: %v", err)
				}
				if _, err := svc.RefreshPairingCode(context.Background(), "ten_1", "acc_1", "act_1", "telegram"); err != nil {
					t.Fatalf("RefreshPairingCode: %v", err)
				}
				gotChannel, gotLabels := collab.snapshotLabels()
				if gotChannel != "telegram" || len(gotLabels) != 2 || gotLabels[0] != tc.wantLabel || gotLabels[1] != tc.wantLabel {
					t.Fatalf("OpenAnotherMeChannel calls = (channel=%q, labels=%q), want 2 calls with %q", gotChannel, gotLabels, tc.wantLabel)
				}
			})
		}
	})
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
		if cs.claimCalls != 1 {
			t.Fatalf("claimCalls = %d, want 1", cs.claimCalls)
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
