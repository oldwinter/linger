package integration_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/imchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type configurableIMNodeClient struct {
	*stubIMNodeClient
	testResult imchannel.NodeTestResult
}

func (n *configurableIMNodeClient) TestChannel(context.Context, string, map[string]any, map[string]any) (imchannel.NodeTestResult, error) {
	return n.testResult, nil
}

func TestIMChannelPostgresPairingClaimAndProviderDisplayLabelUTF8(t *testing.T) {
	allowParallelIntegrationTest(t)
	databaseURL := newIntegrationDatabase(t)
	ctx := t.Context()

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	t.Cleanup(pool.Close)

	var humanActorID, tenantID, accountID string
	if err := pool.QueryRow(
		ctx,
		`SELECT id, tenant_id, account_id FROM actors WHERE kind = 'human' AND account_id IS NOT NULL ORDER BY id LIMIT 1`,
	).Scan(&humanActorID, &tenantID, &accountID); err != nil {
		t.Fatalf("lookup seeded human actor: %v", err)
	}

	queries := store.New(pool)
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x44}, 32)))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}
	node := &stubIMNodeClient{}
	svc := imchannel.New(queries, stubIMCollab{}, nil, box, node, nil)

	// 1. Exercise real ConfigureProvider across all 4 provider config normalizers
	// against freshly migrated PG17 and verify persisted JSONB display_label values.
	t.Run("configure_four_provider_normalizers_display_label", func(t *testing.T) {
		overlongLabel := "a" + strings.Repeat("\u3042", 43) // 130 bytes
		wantLabel := "a" + strings.Repeat("\u3042", 42)     // 127 bytes

		providerConfigs := []struct {
			provider    string
			credentials map[string]any
			config      map[string]any
		}{
			{
				provider:    "telegram",
				credentials: map[string]any{"bot_token": "990011:AAH_pg_utf8_telegram_token_1234"},
				config:      map[string]any{"display_label": overlongLabel},
			},
			{
				provider:    "feishu",
				credentials: map[string]any{"app_id": "cli_pg_utf8", "app_secret": "sec_pg_utf8"},
				config:      map[string]any{"region": "lark", "display_label": overlongLabel},
			},
			{
				provider:    "dingtalk",
				credentials: map[string]any{"client_id": "dt_pg_utf8", "client_secret": "dt_sec_pg_utf8"},
				config:      map[string]any{"card_template_id": "tpl_pg_utf8", "display_label": overlongLabel},
			},
			{
				provider:    "matrix",
				credentials: map[string]any{"homeserver_url": "https://matrix.example.test", "access_token": "syt_pg_utf8_token"},
				config:      map[string]any{"homeserver_url": "https://matrix.example.test", "allow_private_network": false, "display_label": overlongLabel},
			},
		}

		for _, pc := range providerConfigs {
			t.Run(pc.provider, func(t *testing.T) {
				res, cfgErr := svc.ConfigureProvider(ctx, tenantID, accountID, humanActorID, pc.provider, pc.credentials, pc.config)
				if cfgErr != nil {
					t.Fatalf("ConfigureProvider(%s): %v", pc.provider, cfgErr)
				}

				var persistedLabel string
				if scanErr := pool.QueryRow(
					ctx,
					`SELECT config_json->>'display_label' FROM im_channel_bindings WHERE id = $1`,
					res.Binding.ID,
				).Scan(&persistedLabel); scanErr != nil {
					t.Fatalf("query persisted display_label for %s: %v", pc.provider, scanErr)
				}
				if !utf8.ValidString(persistedLabel) || len(persistedLabel) > 128 || persistedLabel != wantLabel {
					t.Fatalf("PG persisted %s display_label = %q (len=%d valid=%v), want %q (len=%d)",
						pc.provider, persistedLabel, len(persistedLabel), utf8.ValidString(persistedLabel), wantLabel, len(wantLabel))
				}
				if res.Binding.DisplayLabel != wantLabel {
					t.Fatalf("ConfigureProvider(%s) returned DisplayLabel = %q, want %q", pc.provider, res.Binding.DisplayLabel, wantLabel)
				}
			})
		}

		t.Run("whitespace_fallback_default_label", func(t *testing.T) {
			defaultRes, cfgErr := svc.ConfigureProvider(
				ctx, tenantID, accountID, humanActorID, "telegram",
				map[string]any{"bot_token": "990011:AAH_pg_utf8_telegram_token_1234"},
				map[string]any{"display_label": "   "},
			)
			if cfgErr != nil {
				t.Fatalf("ConfigureProvider(telegram whitespace default): %v", cfgErr)
			}
			if defaultRes.Binding.DisplayLabel != "@pg_atomicity_bot" {
				t.Fatalf("whitespace display_label fallback = %q, want @pg_atomicity_bot", defaultRes.Binding.DisplayLabel)
			}
		})
	})

	// 2. Exercise real ClaimPairingCode service entry point against PG17 with
	// multi-byte UTF-8 nicknames, boundary inputs, and invalid/NUL inputs.
	t.Run("claim_pairing_code_remote_display_name", func(t *testing.T) {
		if _, cfgErr := svc.ConfigureProvider(
			ctx, tenantID, accountID, humanActorID, "telegram",
			map[string]any{"bot_token": "990011:AAH_pg_utf8_telegram_token_1234"},
			nil,
		); cfgErr != nil {
			t.Fatalf("seed telegram binding: %v", cfgErr)
		}

		claimCases := []struct {
			name     string
			input    string
			want     string
			wantNull bool
		}{
			{
				name:  "japanese_258_bytes_issue_2988",
				input: strings.Repeat("\u3042", 86),
				want:  strings.Repeat("\u3042", 85),
			},
			{
				name:  "chinese_260_bytes_offset_2",
				input: "ab" + strings.Repeat("\u4e2d", 86),
				want:  "ab" + strings.Repeat("\u4e2d", 84),
			},
			{
				name:  "emoji_4byte_257_bytes",
				input: "a" + strings.Repeat("\U0001f680", 64),
				want:  "a" + strings.Repeat("\U0001f680", 63),
			},
			{
				name:  "exact_256_bytes_multibyte",
				input: "a" + strings.Repeat("\u3042", 85),
				want:  "a" + strings.Repeat("\u3042", 85),
			},
			{
				name:  "single_ascii_over_256",
				input: strings.Repeat("a", 257),
				want:  strings.Repeat("a", 256),
			},
			{
				name:     "whitespace_only_omits_remote_display_name",
				input:    "   \t  ",
				wantNull: true,
			},
			{
				name:  "already_invalid_utf8_sanitized",
				input: "Owner\xffName",
				want:  "OwnerName",
			},
			{
				name:  "nul_byte_sanitized",
				input: "Owner\x00Name",
				want:  "OwnerName",
			},
		}

		for i, tc := range claimCases {
			t.Run(tc.name, func(t *testing.T) {
				challenge, refreshErr := svc.RefreshPairingCode(ctx, tenantID, accountID, humanActorID, "telegram")
				if refreshErr != nil {
					t.Fatalf("RefreshPairingCode: %v", refreshErr)
				}
				senderID := "pg_owner_utf8_" + string(rune('a'+i))
				claimRes, claimErr := svc.ClaimPairingCode(ctx, challenge.Binding.ID, imchannel.ClaimInput{
					SenderExternalID:  senderID,
					Code:              challenge.PairingCode,
					RemoteDisplayName: tc.input,
				})
				if claimErr != nil {
					t.Fatalf("ClaimPairingCode failed against PG17: %v", claimErr)
				}
				if !claimRes.Claimed || claimRes.Reason != "claimed" || claimRes.RemoteUserID != senderID {
					t.Fatalf("ClaimPairingCode = %+v, want claimed for %q", claimRes, senderID)
				}

				var hasKey bool
				var persistedName string
				if scanErr := pool.QueryRow(
					ctx,
					`SELECT config_json ? 'remote_display_name', COALESCE(config_json->>'remote_display_name', '')
					 FROM im_channel_bindings WHERE id = $1`,
					challenge.Binding.ID,
				).Scan(&hasKey, &persistedName); scanErr != nil {
					t.Fatalf("read persisted remote_display_name: %v", scanErr)
				}
				if tc.wantNull {
					if hasKey || persistedName != "" {
						t.Fatalf("expected absent remote_display_name, got hasKey=%v value=%q", hasKey, persistedName)
					}
				} else {
					if !hasKey || !utf8.ValidString(persistedName) || len(persistedName) > 256 || persistedName != tc.want {
						t.Fatalf("PG persisted remote_display_name = %q (hasKey=%v len=%d valid=%v), want %q (len=%d)",
							persistedName, hasKey, len(persistedName), utf8.ValidString(persistedName), tc.want, len(tc.want))
					}
				}

				listRes, listErr := svc.ListForActor(ctx, tenantID, humanActorID)
				if listErr != nil {
					t.Fatalf("ListForActor: %v", listErr)
				}
				foundTelegram := false
				for _, b := range listRes.Bindings {
					if b.Provider != "telegram" {
						continue
					}
					foundTelegram = true
					if b.ID != challenge.Binding.ID || b.RemoteUserID != senderID || b.RemoteDisplayName != tc.want {
						t.Fatalf("ListForActor telegram binding = %+v, want id=%s remote=%s display=%q",
							b, challenge.Binding.ID, senderID, tc.want)
					}
				}
				if !foundTelegram {
					t.Fatalf("telegram binding missing from ListForActor")
				}

				// Write-once claim authorization remains intact.
				secondRes, secondErr := svc.ClaimPairingCode(ctx, challenge.Binding.ID, imchannel.ClaimInput{
					SenderExternalID: "intruder_owner",
					Code:             challenge.PairingCode,
				})
				if secondErr != nil || secondRes.Claimed || secondRes.Reason != "already_paired" {
					t.Fatalf("second claim = %+v, %v, want already_paired", secondRes, secondErr)
				}
			})
		}
	})

	// 3. Exercise real ConfigureProvider fallback display_label paths against PG17
	// and verify persisted JSONB + Service.ListForActor read-back without altering bot_id/bot_username.
	t.Run("configure_fallback_display_label_persistence_and_readback", func(t *testing.T) {
		hanzi43 := strings.Repeat("\u4e2d", 43) // 129 bytes
		hanzi42 := strings.Repeat("\u4e2d", 42) // 126 bytes

		fallbackCases := []struct {
			name            string
			customLabel     string
			nodeResult      imchannel.NodeTestResult
			wantDisplay     string
			wantBotUsername string
			wantBotID       string
		}{
			{
				name:        "node_display_label_43_hanzi_129b",
				customLabel: "   ",
				nodeResult: imchannel.NodeTestResult{
					OK:           true,
					BotID:        "990021",
					BotUsername:  "pg_fallback_bot",
					DisplayLabel: hanzi43,
				},
				wantDisplay:     hanzi42,
				wantBotUsername: "pg_fallback_bot",
				wantBotID:       "990021",
			},
			{
				name:        "custom_cleaned_empty_node_display_label_nul_no_22p05",
				customLabel: " \x00\xff ",
				nodeResult: imchannel.NodeTestResult{
					OK:           true,
					BotID:        "990022",
					BotUsername:  "pg_fallback_bot",
					DisplayLabel: "Node\x00Label\xff",
				},
				wantDisplay:     "NodeLabel",
				wantBotUsername: "pg_fallback_bot",
				wantBotID:       "990022",
			},
			{
				name:        "node_display_label_whitespace_falls_back_to_at_bot_username_43_hanzi",
				customLabel: "",
				nodeResult: imchannel.NodeTestResult{
					OK:           true,
					BotID:        "990023",
					BotUsername:  hanzi43,
					DisplayLabel: "   \t  ",
				},
				wantDisplay:     "@" + hanzi42,
				wantBotUsername: hanzi43,
				wantBotID:       "990023",
			},
			{
				name:        "bot_username_126_ascii_plus_e_acute_capped_in_final_at_form",
				customLabel: "",
				nodeResult: imchannel.NodeTestResult{
					OK:           true,
					BotID:        "990024",
					BotUsername:  strings.Repeat("a", 126) + "\u00e9",
					DisplayLabel: "\x00\xff",
				},
				wantDisplay:     "@" + strings.Repeat("a", 126),
				wantBotUsername: strings.Repeat("a", 126) + "\u00e9",
				wantBotID:       "990024",
			},
			{
				name:        "whitespace_bot_username_with_empty_node_label_falls_back_to_provider_default_no_lone_at",
				customLabel: "",
				nodeResult: imchannel.NodeTestResult{
					OK:           true,
					BotID:        "990025",
					BotUsername:  "   ",
					DisplayLabel: "",
				},
				wantDisplay:     "Telegram",
				wantBotUsername: "   ",
				wantBotID:       "990025",
			},
			{
				name:        "whitespace_node_label_and_bot_username_falls_back_to_provider_default",
				customLabel: "",
				nodeResult: imchannel.NodeTestResult{
					OK:           true,
					BotID:        "990026",
					BotUsername:  "   ",
					DisplayLabel: "   ",
				},
				wantDisplay:     "Telegram",
				wantBotUsername: "   ",
				wantBotID:       "990026",
			},
		}

		for _, tc := range fallbackCases {
			t.Run(tc.name, func(t *testing.T) {
				customNode := &configurableIMNodeClient{
					stubIMNodeClient: &stubIMNodeClient{},
					testResult:       tc.nodeResult,
				}
				customSvc := imchannel.New(queries, stubIMCollab{}, nil, box, customNode, nil)
				cfgInput := map[string]any{}
				if tc.customLabel != "" {
					cfgInput["display_label"] = tc.customLabel
				}
				res, cfgErr := customSvc.ConfigureProvider(
					ctx, tenantID, accountID, humanActorID, "telegram",
					map[string]any{"bot_token": "990011:AAH_pg_utf8_telegram_token_1234"},
					cfgInput,
				)
				if cfgErr != nil {
					t.Fatalf("ConfigureProvider failed against PG17: %v", cfgErr)
				}

				var persistedLabel, persistedBotID, persistedBotUsername string
				if scanErr := pool.QueryRow(
					ctx,
					`SELECT COALESCE(config_json->>'display_label', ''),
					        COALESCE(config_json->>'bot_id', ''),
					        COALESCE(config_json->>'bot_username', '')
					 FROM im_channel_bindings WHERE id = $1`,
					res.Binding.ID,
				).Scan(&persistedLabel, &persistedBotID, &persistedBotUsername); scanErr != nil {
					t.Fatalf("query persisted fallback config: %v", scanErr)
				}
				if !utf8.ValidString(persistedLabel) || len(persistedLabel) > 128 || persistedLabel != tc.wantDisplay {
					t.Fatalf("PG persisted display_label = %q (len=%d valid=%v), want %q (len=%d)",
						persistedLabel, len(persistedLabel), utf8.ValidString(persistedLabel), tc.wantDisplay, len(tc.wantDisplay))
				}
				if persistedBotID != tc.wantBotID || persistedBotUsername != tc.wantBotUsername {
					t.Fatalf("PG persisted bot_id=%q bot_username=%q, want bot_id=%q bot_username=%q",
						persistedBotID, persistedBotUsername, tc.wantBotID, tc.wantBotUsername)
				}
				if res.Binding.DisplayLabel != tc.wantDisplay {
					t.Fatalf("ConfigureProvider returned DisplayLabel = %q, want %q", res.Binding.DisplayLabel, tc.wantDisplay)
				}

				listRes, listErr := customSvc.ListForActor(ctx, tenantID, humanActorID)
				if listErr != nil {
					t.Fatalf("ListForActor: %v", listErr)
				}
				found := false
				for _, b := range listRes.Bindings {
					if b.Provider == "telegram" {
						found = true
						if b.ID != res.Binding.ID || b.DisplayLabel != tc.wantDisplay {
							t.Fatalf("ListForActor telegram binding = %+v, want id=%s display=%q", b, res.Binding.ID, tc.wantDisplay)
						}
					}
				}
				if !found {
					t.Fatalf("telegram binding missing from ListForActor")
				}
			})
		}
	})

	// 4. Exercise DingTalk card_template_id exact-256B persistence and fail-closed rejection with zero PG side effects.
	t.Run("dingtalk_card_template_id_contract_and_no_side_effects", func(t *testing.T) {
		exact256 := strings.Repeat("a", 254) + "\u00e9" // 256 bytes valid UTF-8
		creds := map[string]any{"client_id": "dt_pg_card", "client_secret": "dt_sec_card"}

		validRes, cfgErr := svc.ConfigureProvider(ctx, tenantID, accountID, humanActorID, "dingtalk", creds, map[string]any{
			"card_template_id": exact256,
			"display_label":    "DingTalk Card Valid",
		})
		if cfgErr != nil {
			t.Fatalf("ConfigureProvider(exact 256B card_template_id): %v", cfgErr)
		}
		var persistedCard string
		if scanErr := pool.QueryRow(
			ctx,
			`SELECT COALESCE(config_json->>'card_template_id', '') FROM im_channel_bindings WHERE id = $1`,
			validRes.Binding.ID,
		).Scan(&persistedCard); scanErr != nil {
			t.Fatalf("query persisted card_template_id: %v", scanErr)
		}
		if persistedCard != exact256 {
			t.Fatalf("PG persisted card_template_id len=%d, want exact 256B", len(persistedCard))
		}

		for _, tc := range []struct {
			name string
			id   string
		}{
			{name: "255_ascii_plus_e_acute_257b", id: strings.Repeat("a", 255) + "\u00e9"},
			{name: "nul_byte", id: "tpl\x00pg"},
			{name: "invalid_utf8", id: "tpl\xffpg"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				if _, err := svc.ConfigureProvider(ctx, tenantID, accountID, humanActorID, "dingtalk", creds, map[string]any{
					"card_template_id": tc.id,
				}); !errors.Is(err, imchannel.ErrInvalid) {
					t.Fatalf("ConfigureProvider(%s) err = %v, want ErrInvalid", tc.name, err)
				}
				var currentID, currentCard string
				if scanErr := pool.QueryRow(
					ctx,
					`SELECT id, COALESCE(config_json->>'card_template_id', '')
					 FROM im_channel_bindings
					 WHERE tenant_id = $1 AND human_actor_id = $2 AND provider = 'dingtalk'`,
					tenantID, humanActorID,
				).Scan(&currentID, &currentCard); scanErr != nil {
					t.Fatalf("query dingtalk binding after rejected %s: %v", tc.name, scanErr)
				}
				if currentID != validRes.Binding.ID || currentCard != exact256 {
					t.Fatalf("rejected %s mutated PG binding: id=%q (want %q), cardLen=%d (want 256)",
						tc.name, currentID, validRes.Binding.ID, len(currentCard))
				}
			})
		}
	})
}
