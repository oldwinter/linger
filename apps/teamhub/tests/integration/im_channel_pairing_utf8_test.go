package integration_test

import (
	"bytes"
	"encoding/base64"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/imchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestIMChannelPostgresPairingClaimAndProviderDisplayLabelUTF8(t *testing.T) {
	allowParallelIntegrationTest(t)
	databaseURL := newIntegrationDatabaseWithoutSkills(t)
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
}
