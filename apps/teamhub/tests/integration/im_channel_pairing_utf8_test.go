package integration_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/imchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type configurableIMNodeClient struct {
	*stubIMNodeClient
	testResult imchannel.NodeTestResult
}

func (n *configurableIMNodeClient) TestChannel(context.Context, string, map[string]any, map[string]any) (imchannel.NodeTestResult, error) {
	return n.testResult, nil
}

type recordingRealCollab struct {
	service *collaboration.Service
	mu      sync.Mutex
	labels  []string
}

var (
	_ imchannel.NodeClient    = (*configurableIMNodeClient)(nil)
	_ imchannel.Collaboration = stubIMCollab{}
	_ imchannel.Collaboration = (*recordingRealCollab)(nil)
)

func (r *recordingRealCollab) OpenAnotherMeChannel(
	ctx context.Context,
	accountID, tenantID string,
	channel httpapi.RoomChannel,
	label string,
) (collaboration.DirectRoom, error) {
	r.mu.Lock()
	r.labels = append(r.labels, label)
	r.mu.Unlock()
	return r.service.OpenAnotherMeChannel(ctx, accountID, tenantID, channel, label)
}

func (r *recordingRealCollab) CreateMessage(
	ctx context.Context,
	accountID, roomID string,
	request httpapi.MessageCreateRequest,
	content collaboration.MessageContent,
	key string,
) (idempotency.Result, error) {
	return r.service.CreateMessage(ctx, accountID, roomID, request, content, key)
}

func (r *recordingRealCollab) ListMessages(
	ctx context.Context,
	accountID, roomID string,
	page collaboration.Page,
	stages collaboration.MessageReadStages,
) (httpapi.MessagePage, error) {
	return r.service.ListMessages(ctx, accountID, roomID, page, stages)
}

func (r *recordingRealCollab) ListRoomEvents(
	ctx context.Context,
	accountID, roomID string,
	after int64,
	limit int32,
) (collaboration.RoomEventPage, error) {
	return r.service.ListRoomEvents(ctx, accountID, roomID, after, limit)
}

func (r *recordingRealCollab) snapshotLabels() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.labels...)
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
	t.Cleanup(svc.Close)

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
			{
				name:        "node_display_label_nul_with_whitespace_bot_username_succeeds_without_lone_at",
				customLabel: "",
				nodeResult: imchannel.NodeTestResult{
					OK:           true,
					BotID:        "990027",
					BotUsername:  "   \t ",
					DisplayLabel: "\x00",
				},
				wantDisplay:     "Telegram",
				wantBotUsername: "   \t ",
				wantBotID:       "990027",
			},
		}

		for _, tc := range fallbackCases {
			t.Run(tc.name, func(t *testing.T) {
				customNode := &configurableIMNodeClient{
					stubIMNodeClient: &stubIMNodeClient{},
					testResult:       tc.nodeResult,
				}
				customSvc := imchannel.New(queries, stubIMCollab{}, nil, box, customNode, nil)
				t.Cleanup(customSvc.Close)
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

		// Untouched identity field bot_username containing NUL is not silently rewritten;
		// real PostgreSQL jsonb rejects it with SQLSTATE 22P05 instead of forging success.
		t.Run("nul_bot_username_not_rewritten_and_rejected_by_pg17_22p05", func(t *testing.T) {
			nulNode := &configurableIMNodeClient{
				stubIMNodeClient: &stubIMNodeClient{},
				testResult: imchannel.NodeTestResult{
					OK:           true,
					BotID:        "990028",
					BotUsername:  "\x00",
					DisplayLabel: "Safe Label",
				},
			}
			nulSvc := imchannel.New(queries, stubIMCollab{}, nil, box, nulNode, nil)
			t.Cleanup(nulSvc.Close)
			_, cfgErr := nulSvc.ConfigureProvider(
				ctx, tenantID, accountID, humanActorID, "telegram",
				map[string]any{"bot_token": "990011:AAH_pg_utf8_telegram_token_1234"},
				nil,
			)
			var pgErr *pgconn.PgError
			if !errors.As(cfgErr, &pgErr) || pgErr.Code != "22P05" {
				t.Fatalf("ConfigureProvider with NUL bot_username err = %v, want PG SQLSTATE 22P05", cfgErr)
			}
		})
	})

	// 4. Exercise DingTalk card_template_id 256-codepoint contract, blank-on-edit inheritance,
	// and fail-closed rejection with zero PG side effects.
	t.Run("dingtalk_card_template_id_contract_and_no_side_effects", func(t *testing.T) {
		creds := map[string]any{"client_id": "dt_pg_card", "client_secret": "dt_sec_card"}
		mixed256 := strings.Repeat("a", 200) + strings.Repeat("\u4e2d", 40) + strings.Repeat("\U0001f680", 16) // 256 runes, 384 bytes
		mixed257 := mixed256 + "\U0001f680"                                                                    // 257 runes, 388 bytes

		validCases := []struct {
			name string
			id   string
		}{
			{name: "255_ascii_plus_e_acute_256_runes_257_bytes", id: strings.Repeat("a", 255) + "\u00e9"},
			{name: "100_hanzi_100_runes_300_bytes", id: strings.Repeat("\u4e2d", 100)},
			{name: "mixed_with_4byte_emoji_256_runes_384_bytes", id: mixed256},
		}

		seedBaseline := func(t *testing.T, baselineCardID string) string {
			t.Helper()
			res, cfgErr := svc.ConfigureProvider(ctx, tenantID, accountID, humanActorID, "dingtalk", creds, map[string]any{
				"card_template_id": baselineCardID,
				"display_label":    "DingTalk Card Baseline",
			})
			if cfgErr != nil {
				t.Fatalf("seed DingTalk baseline: %v", cfgErr)
			}
			return res.Binding.ID
		}

		for _, tc := range validCases {
			t.Run("accept_and_inherit/"+tc.name, func(t *testing.T) {
				validRes, cfgErr := svc.ConfigureProvider(ctx, tenantID, accountID, humanActorID, "dingtalk", creds, map[string]any{
					"card_template_id": tc.id,
					"display_label":    "DingTalk Card Valid",
				})
				if cfgErr != nil {
					t.Fatalf("ConfigureProvider(%s): %v", tc.name, cfgErr)
				}
				var persistedCard string
				if scanErr := pool.QueryRow(
					ctx,
					`SELECT COALESCE(config_json->>'card_template_id', '') FROM im_channel_bindings WHERE id = $1`,
					validRes.Binding.ID,
				).Scan(&persistedCard); scanErr != nil {
					t.Fatalf("query persisted card_template_id (%s): %v", tc.name, scanErr)
				}
				if persistedCard != tc.id {
					t.Fatalf("PG persisted card_template_id (%s) bytes=%d runes=%d, want exact bytes=%d runes=%d",
						tc.name, len(persistedCard), utf8.RuneCountInString(persistedCard), len(tc.id), utf8.RuneCountInString(tc.id))
				}

				// Blank-on-edit inherits the >256-byte, <=256-codepoint card_template_id losslessly in PG17.
				editRes, editErr := svc.ConfigureProvider(ctx, tenantID, accountID, humanActorID, "dingtalk", map[string]any{
					"client_id":     "dt_pg_card",
					"client_secret": "",
				}, map[string]any{
					"display_label": "DingTalk Card Inherited",
				})
				if editErr != nil {
					t.Fatalf("ConfigureProvider blank-edit inherit (%s): %v", tc.name, editErr)
				}
				var inheritedCard string
				if scanErr := pool.QueryRow(
					ctx,
					`SELECT COALESCE(config_json->>'card_template_id', '') FROM im_channel_bindings WHERE id = $1`,
					editRes.Binding.ID,
				).Scan(&inheritedCard); scanErr != nil {
					t.Fatalf("query inherited card_template_id (%s): %v", tc.name, scanErr)
				}
				if inheritedCard != tc.id {
					t.Fatalf("PG inherited card_template_id (%s) bytes=%d, want exact bytes=%d", tc.name, len(inheritedCard), len(tc.id))
				}
			})
		}

		for _, tc := range []struct {
			name string
			id   string
		}{
			{name: "257_ascii_runes", id: strings.Repeat("c", 257)},
			{name: "257_mixed_runes_with_4byte_emoji", id: mixed257},
			{name: "nul_byte", id: "tpl\x00pg"},
			{name: "invalid_utf8", id: "tpl\xffpg"},
			{name: "control_char", id: "tpl\npg"},
		} {
			t.Run("reject_no_side_effects/"+tc.name, func(t *testing.T) {
				baselineBindingID := seedBaseline(t, mixed256)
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
				if currentID != baselineBindingID || currentCard != mixed256 {
					t.Fatalf("rejected %s mutated PG binding: id=%q (want %q), cardBytes=%d (want %d)",
						tc.name, currentID, baselineBindingID, len(currentCard), len(mixed256))
				}
			})
		}
	})

	// 5. Exercise real collaboration.Service.OpenAnotherMeChannel against PG17 to prove
	// the 128-byte binding display_label cap and 120-byte Channel Room name fallback
	// introduced by #2866 work seamlessly with #2988 UTF-8 truncation and fallback logic.
	t.Run("binding_label_128b_and_channel_room_name_120b_fallback", func(t *testing.T) {
		hanzi40 := strings.Repeat("\u4e2d", 40) // 120 bytes exact (Channel Room limit)
		hanzi42 := strings.Repeat("\u4e2d", 42) // 126 bytes
		hanzi43 := strings.Repeat("\u4e2d", 43) // 129 bytes -> truncated to 126 bytes
		label128 := "ab" + hanzi42              // 128 bytes exact (binding label limit)

		roomCases := []struct {
			name             string
			provider         string
			credentials      map[string]any
			config           map[string]any
			nodeResult       imchannel.NodeTestResult
			wantBindingLabel string
			wantRoomName     string
			checkRefresh     bool
		}{
			{
				name:        "custom_120b_utf8_names_binding_and_channel_room",
				provider:    "feishu",
				credentials: map[string]any{"app_id": "cli_room_120", "app_secret": "sec_room_120"},
				config:      map[string]any{"region": "feishu", "display_label": hanzi40},
				nodeResult: imchannel.NodeTestResult{
					OK:          true,
					BotID:       "bot_room_120",
					BotUsername: "feishu_room_120",
				},
				wantBindingLabel: hanzi40,
				wantRoomName:     hanzi40,
			},
			{
				name:        "custom_128b_utf8_persists_binding_and_falls_back_room_name",
				provider:    "dingtalk",
				credentials: map[string]any{"client_id": "dt_room_128", "client_secret": "dt_sec_128"},
				config:      map[string]any{"display_label": "ab" + hanzi43}, // 131B -> 128B valid UTF-8
				nodeResult: imchannel.NodeTestResult{
					OK:          true,
					BotID:       "bot_room_128",
					BotUsername: "dt_room_128",
				},
				wantBindingLabel: label128,
				wantRoomName:     "DingTalk",
			},
			{
				name:        "fallback_node_label_129b_truncates_to_126b_binding_and_falls_back_room_name",
				provider:    "telegram",
				credentials: map[string]any{"bot_token": "990077:AAH_room_fallback_token_123456"},
				config:      map[string]any{"display_label": "   "},
				nodeResult: imchannel.NodeTestResult{
					OK:           true,
					BotID:        "bot_room_126",
					BotUsername:  "tg_room_126",
					DisplayLabel: hanzi43,
				},
				wantBindingLabel: hanzi42,
				wantRoomName:     "Telegram",
			},
			{
				name:        "fallback_node_label_120b_names_room_and_refresh_forwards_label",
				provider:    "slack",
				credentials: map[string]any{"app_token": "xapp-1-room-120-token", "bot_token": "xoxb-room-120-token"},
				config:      map[string]any{},
				nodeResult: imchannel.NodeTestResult{
					OK:           true,
					BotID:        "bot_room_slack_120",
					BotUsername:  "slack_room_120",
					DisplayLabel: hanzi40,
				},
				wantBindingLabel: hanzi40,
				wantRoomName:     hanzi40,
				checkRefresh:     true,
			},
		}

		for _, tc := range roomCases {
			t.Run(tc.name, func(t *testing.T) {
				leafURL := newIntegrationDatabase(t)
				leafPool, leafErr := pgxpool.New(ctx, leafURL)
				if leafErr != nil {
					t.Fatalf("connect leaf postgres: %v", leafErr)
				}
				t.Cleanup(leafPool.Close)

				var leafHumanActorID, leafTenantID, leafAccountID string
				if scanErr := leafPool.QueryRow(
					ctx,
					`SELECT id, tenant_id, account_id FROM actors WHERE kind = 'human' AND account_id IS NOT NULL ORDER BY id LIMIT 1`,
				).Scan(&leafHumanActorID, &leafTenantID, &leafAccountID); scanErr != nil {
					t.Fatalf("lookup seeded human actor: %v", scanErr)
				}
				tag, execErr := leafPool.Exec(
					ctx,
					`UPDATE agent_registrations
					 SET agent_type = 'anotherme',
					     receives_all_messages = true,
					     represented_human_actor_id = $1
					 WHERE actor_id = (
					     SELECT actor_id FROM agent_registrations
					     WHERE tenant_id = $2 AND status = 'active'
					     ORDER BY actor_id LIMIT 1
					 )`,
					leafHumanActorID, leafTenantID,
				)
				if execErr != nil || tag.RowsAffected() != 1 {
					t.Fatalf("seed active Another Me registration: rows=%d err=%v", tag.RowsAffected(), execErr)
				}

				leafQueries := store.New(leafPool)
				realCollab := &recordingRealCollab{
					service: collaboration.New(leafPool, nil, nil, nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil))),
				}
				leafNode := &configurableIMNodeClient{
					stubIMNodeClient: &stubIMNodeClient{},
					testResult:       tc.nodeResult,
				}
				leafSvc := imchannel.New(leafQueries, realCollab, nil, box, leafNode, nil)
				t.Cleanup(leafSvc.Close)

				res, cfgErr := leafSvc.ConfigureProvider(
					ctx, leafTenantID, leafAccountID, leafHumanActorID,
					tc.provider, tc.credentials, tc.config,
				)
				if cfgErr != nil {
					t.Fatalf("ConfigureProvider(%s): %v", tc.provider, cfgErr)
				}

				var persistedLabel, outboundRoomID string
				if scanErr := leafPool.QueryRow(
					ctx,
					`SELECT COALESCE(config_json->>'display_label', ''), COALESCE(outbound_room_id, '')
					 FROM im_channel_bindings WHERE id = $1`,
					res.Binding.ID,
				).Scan(&persistedLabel, &outboundRoomID); scanErr != nil {
					t.Fatalf("query binding display_label and outbound_room_id: %v", scanErr)
				}
				if !utf8.ValidString(persistedLabel) || len(persistedLabel) > 128 || persistedLabel != tc.wantBindingLabel {
					t.Fatalf("PG binding display_label = %q (len=%d valid=%v), want %q (len=%d)",
						persistedLabel, len(persistedLabel), utf8.ValidString(persistedLabel), tc.wantBindingLabel, len(tc.wantBindingLabel))
				}
				if outboundRoomID == "" {
					t.Fatalf("expected non-empty outbound_room_id for %s with active Another Me", tc.provider)
				}

				var roomName string
				if scanErr := leafPool.QueryRow(
					ctx,
					`SELECT name FROM rooms WHERE id = $1`,
					outboundRoomID,
				).Scan(&roomName); scanErr != nil {
					t.Fatalf("query channel room name (%s): %v", outboundRoomID, scanErr)
				}
				if !utf8.ValidString(roomName) || roomName != tc.wantRoomName {
					t.Fatalf("PG channel room name = %q (len=%d), want %q (len=%d)",
						roomName, len(roomName), tc.wantRoomName, len(tc.wantRoomName))
				}

				labels := realCollab.snapshotLabels()
				if len(labels) != 1 || labels[0] != tc.wantBindingLabel {
					t.Fatalf("OpenAnotherMeChannel labels = %q, want [%q]", labels, tc.wantBindingLabel)
				}

				if tc.checkRefresh {
					refreshed, refErr := leafSvc.RefreshPairingCode(ctx, leafTenantID, leafAccountID, leafHumanActorID, tc.provider)
					if refErr != nil {
						t.Fatalf("RefreshPairingCode(%s): %v", tc.provider, refErr)
					}
					var refreshedRoomID string
					if scanErr := leafPool.QueryRow(
						ctx,
						`SELECT COALESCE(outbound_room_id, '') FROM im_channel_bindings WHERE id = $1`,
						refreshed.Binding.ID,
					).Scan(&refreshedRoomID); scanErr != nil {
						t.Fatalf("query refreshed outbound_room_id: %v", scanErr)
					}
					if refreshedRoomID != outboundRoomID {
						t.Fatalf("refreshed outbound_room_id = %q, want %q", refreshedRoomID, outboundRoomID)
					}
					labelsAfterRefresh := realCollab.snapshotLabels()
					if len(labelsAfterRefresh) != 2 || labelsAfterRefresh[1] != tc.wantBindingLabel {
						t.Fatalf("OpenAnotherMeChannel labels after refresh = %q, want 2 calls with %q", labelsAfterRefresh, tc.wantBindingLabel)
					}
				}
			})
		}
	})
}
