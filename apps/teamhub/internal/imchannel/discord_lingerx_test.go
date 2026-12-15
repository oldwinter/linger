package imchannel

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestDiscordProviderTokenValidationAndAirgap(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "test", false)
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	fs := newFakeStore()
	fn := &fakeNode{
		testResult: NodeTestResult{
			OK:           true,
			BotID:        "123456789012345678",
			BotUsername:  "lingerx_bot",
			DisplayLabel: "LingerX Bot",
		},
	}
	svc := New(fs, &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), fn, nil)

	if !IsSupportedProvider("discord") {
		t.Fatalf("expected discord in SupportedProviders, got %v", SupportedProviders)
	}
	if _, err := svc.StartPairing(context.Background(), "ten_1", "acc_1", "act_1", "discord"); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("expected ErrUnsupported for QR StartPairing on discord, got %v", err)
	}

	invalidTokens := []string{
		"",
		"   ",
		"short",
		"token with space",
		"MTIzNDU2Nzg5\n.GhIjKl.MnOpQr",
		"MTIzNDU2Nzg5\x00.GhIjKl.MnOpQr",
		strings.Repeat("a", 513),
	}
	for _, raw := range invalidTokens {
		res, err := svc.TestProvider(context.Background(), "discord", map[string]any{"bot_token": raw}, nil)
		if err != nil || res.OK || res.ErrorCode != "INVALID_TOKEN_FORMAT" {
			t.Fatalf("TestProvider(%q) = %+v, %v; want INVALID_TOKEN_FORMAT", raw, res, err)
		}
	}
	if fn.testCalls != 0 {
		t.Fatalf("expected 0 node calls for invalid token formats, got %d", fn.testCalls)
	}

	syntheticBotToken := func(botID, suffix string) string {
		return strings.Join([]string{
			base64.RawStdEncoding.EncodeToString([]byte(botID)),
			"TestTs",
			suffix,
		}, ".")
	}

	// Accept both classic 3-segment Discord tokens and future opaque formats.
	validTokens := []string{
		"  " + syntheticBotToken("123456789012345678", "SyntheticFixtureToken001") + "  ",
		"discord-v2-opaque-token-format-9876543210",
	}
	for _, tok := range validTokens {
		res, err := svc.TestProvider(context.Background(), "discord", map[string]any{"bot_token": tok}, nil)
		if err != nil || !res.OK || res.BotUsername != "lingerx_bot" {
			t.Fatalf("TestProvider(%q) = %+v, %v; want OK", tok, res, err)
		}
	}
	if len(fs.bindings) != 0 {
		t.Fatalf("TestProvider must not persist bindings, got %d", len(fs.bindings))
	}

	// Air-Gapped Mode hard-blocks Discord connectivity tests in Go before calling Node Services.
	beforeCalls := fn.testCalls
	if _, err := airgap.SetEnabled(true, "test", false); err != nil {
		t.Fatalf("enable airgap: %v", err)
	}
	if _, err := svc.TestProvider(context.Background(), "discord", map[string]any{"bot_token": validTokens[0]}, nil); !errors.Is(err, ErrAirgapBlocked) {
		t.Fatalf("expected ErrAirgapBlocked under airgap, got %v", err)
	}
	if fn.testCalls != beforeCalls {
		t.Fatalf("Node Services must not be called when Air-Gapped Mode is active")
	}
	events := networkactivity.Device.Snapshot("")
	foundDiscordBlocked := false
	for _, ev := range events {
		if ev.Source == "channel" && ev.Kind == "auth" && ev.Target == "discord.com" && ev.State == "blocked" {
			foundDiscordBlocked = true
			break
		}
	}
	if !foundDiscordBlocked {
		t.Fatalf("expected blocked network activity event for discord.com, got %+v", events)
	}
}

func TestDiscordProviderConfigureClaimLockoutAndRotation(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "test", false)
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
	})

	now := time.Date(2026, 12, 16, 1, 0, 0, 0, time.UTC)
	fs := newFakeStore()
	fs.channelRooms["ten_1:act_1:discord"] = store.GetChannelRoomForActorRow{
		RoomID:       "room_channel_discord",
		AgentActorID: pgtype.Text{String: "act_am", Valid: true},
	}
	fc := &fakeCollab{latest: 3}
	fn := &fakeNode{
		testResult: NodeTestResult{
			OK:           true,
			BotID:        "123456789012345678",
			BotUsername:  "lingerx_discord_bot",
			DisplayLabel: "LingerX Discord",
		},
	}
	svc := New(fs, fc, &fakeDecisions{}, testSecretBox(t), fn, nil)
	svc.now = func() time.Time { return now }

	token := strings.Join([]string{
		base64.RawStdEncoding.EncodeToString([]byte("123456789012345678")),
		"TestTs",
		"SecretDiscordBotTokenValue999",
	}, ".")
	cfgRes, err := svc.ConfigureProvider(
		context.Background(),
		"ten_1", "acc_1", "act_1", "discord",
		map[string]any{"bot_token": token},
		map[string]any{"remote_user_id": "attacker_override"},
	)
	if err != nil {
		t.Fatalf("ConfigureProvider: %v", err)
	}
	if cfgRes.Binding.Provider != "discord" || cfgRes.Binding.BotUsername != "lingerx_discord_bot" || cfgRes.Binding.RemoteUserID != "" {
		t.Fatalf("unexpected Discord binding: %+v", cfgRes.Binding)
	}

	// Token and plaintext code must never appear in public DTO or ConfigJson.
	pubJSON, _ := json.Marshal(cfgRes.Binding)
	if strings.Contains(string(pubJSON), token) || strings.Contains(string(pubJSON), cfgRes.PairingCode) {
		t.Fatalf("public Discord binding leaked secret or pairing code: %s", pubJSON)
	}
	stored := fs.bindings[cfgRes.Binding.ID]
	if strings.Contains(string(stored.ConfigJson), token) {
		t.Fatalf("ConfigJson leaked Discord bot_token: %s", stored.ConfigJson)
	}
	if strings.Contains(stored.PairingCodeHash.String, cfgRes.PairingCode) {
		t.Fatalf("PairingCodeHash leaked plaintext code")
	}

	// Second tenant attempting to bind the same Discord bot_id MUST be rejected.
	if _, err := svc.ConfigureProvider(
		context.Background(),
		"ten_2", "acc_2", "act_2", "discord",
		map[string]any{"bot_token": token},
		nil,
	); !errors.Is(err, ErrBotAlreadyBound) {
		t.Fatalf("expected ErrBotAlreadyBound for duplicate Discord bot_id, got %v", err)
	}

	// Unbound Discord binding MUST reject inbound messages.
	if _, err := svc.IngestInbound(context.Background(), cfgRes.Binding.ID, InboundInput{
		ExternalID:       "123456789012345678:9001:9002",
		SenderExternalID: "111222333444555666",
		Text:             "hello",
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden on unbound Discord inbound, got %v", err)
	}

	// 5 wrong pairing attempts lock the challenge.
	for i := 0; i < 4; i++ {
		wrong, claimErr := svc.ClaimPairingCode(context.Background(), cfgRes.Binding.ID, ClaimInput{
			SenderExternalID: "999999999999999999",
			Code:             "AAAAAA",
		})
		if claimErr != nil || wrong.Claimed || wrong.Reason != "invalid_code" {
			t.Fatalf("attempt %d: got %+v, %v; want invalid_code", i+1, wrong, claimErr)
		}
	}
	locked, err := svc.ClaimPairingCode(context.Background(), cfgRes.Binding.ID, ClaimInput{
		SenderExternalID: "999999999999999999",
		Code:             "AAAAAA",
	})
	if err != nil || locked.Claimed || locked.Reason != "locked" {
		t.Fatalf("5th attempt: got %+v, %v; want locked", locked, err)
	}

	// RefreshPairingCode rotates binding ID, registers revoke for previous ID, and clears lockout.
	prevID := cfgRes.Binding.ID
	refreshed, err := svc.RefreshPairingCode(context.Background(), "ten_1", "acc_1", "act_1", "discord")
	if err != nil {
		t.Fatalf("RefreshPairingCode: %v", err)
	}
	if refreshed.Binding.ID == prevID {
		t.Fatalf("expected rotated binding ID after RefreshPairingCode")
	}
	revokes := fn.revokeSnapshot()
	if len(revokes) == 0 || revokes[len(revokes)-1].BindingID != prevID {
		t.Fatalf("expected previous binding %q to be revoked, got %+v", prevID, revokes)
	}

	// Valid owner claim locks Discord snowflake write-once.
	ownerSnowflake := "222333444555666777"
	claim, err := svc.ClaimPairingCode(context.Background(), refreshed.Binding.ID, ClaimInput{
		SenderExternalID:  ownerSnowflake,
		Code:              strings.ToLower(refreshed.PairingCode[:3] + "-" + refreshed.PairingCode[3:]),
		RemoteDisplayName: "@owner_discord",
		AdapterStatePatch: map[string]any{"dm_channel_id": "888777666555444333"},
	})
	if err != nil || !claim.Claimed || claim.RemoteUserID != ownerSnowflake {
		t.Fatalf("ClaimPairingCode: got %+v, %v", claim, err)
	}

	// Non-owner DM rejected; owner DM accepted.
	if _, err := svc.IngestInbound(context.Background(), refreshed.Binding.ID, InboundInput{
		ExternalID:       "123456789012345678:888777666555444333:1001",
		SenderExternalID: "999888777666555444",
		Text:             "intruder",
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for non-owner Discord user, got %v", err)
	}
	inRes, err := svc.IngestInbound(context.Background(), refreshed.Binding.ID, InboundInput{
		ExternalID:       "123456789012345678:888777666555444333:1002",
		SenderExternalID: ownerSnowflake,
		Text:             "hello from Discord",
	})
	if err != nil || !inRes.Accepted || inRes.Kind != "message" {
		t.Fatalf("owner IngestInbound = %+v, %v", inRes, err)
	}
}

func TestConditionalRuntimeClearCAS(t *testing.T) {
	strPtr := func(s string) *string { return &s }
	fs := newFakeStore()
	svc := New(fs, &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), &fakeNode{}, nil)

	bindingID := "imc_dc_cas_clear"
	fs.bindings[bindingID] = store.ImChannelBinding{
		ID:               bindingID,
		TenantID:         "ten_1",
		HumanActorID:     "act_1",
		Provider:         "discord",
		Enabled:          true,
		RuntimeStatus:    "starting",
		ConfigJson:       []byte(`{"bot_id":"123456789012345678","remote_user_id":"222333444555666777"}`),
		AdapterStateJson: []byte(`{}`),
	}

	// 1. Invalid conditional clear (no expected_* predicate) returns ErrInvalid.
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:           strPtr("connected"),
		ClearErrorCode:          true,
		ClearCooldown:           true,
		ConditionalRuntimeClear: true,
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for empty conditional clear, got %v", err)
	}

	// 2. Contradictory expected_cooldown_absent + expected_cooldown_until returns ErrInvalid.
	t1 := time.Date(2026, 12, 16, 4, 0, 10, 0, time.UTC)
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:           strPtr("connected"),
		ClearErrorCode:          true,
		ClearCooldown:           true,
		ConditionalRuntimeClear: true,
		ExpectedCooldownAbsent:  true,
		ExpectedCooldownUntil:   &t1,
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for contradictory cooldown expectations, got %v", err)
	}

	// 3. READY conditional clear with ExpectedCooldownAbsent transitions "starting" -> "connected".
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:           strPtr("connected"),
		ClearErrorCode:          true,
		ClearCooldown:           true,
		ConditionalRuntimeClear: true,
		ExpectedCooldownAbsent:  true,
		AdapterStatePatch:       map[string]any{"ready_boot": true},
	}); err != nil {
		t.Fatalf("READY conditional clear from starting: %v", err)
	}
	if b := fs.bindings[bindingID]; b.RuntimeStatus != "connected" {
		t.Fatalf("runtime_status = %q, want connected", b.RuntimeStatus)
	}

	// 4. Concurrent 429 writes cooldown T1.
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:    strPtr("cooldown"),
		RuntimeErrorCode: strPtr("DISCORD_RATE_LIMITED"),
		CooldownUntil:    &t1,
	}); err != nil {
		t.Fatalf("write 429 T1: %v", err)
	}

	// 5. Delayed READY clear (ExpectedCooldownAbsent=true) MUST NOT wipe 429 T1,
	//    while still applying non-runtime adapter_state_patch.
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:           strPtr("connected"),
		ClearErrorCode:          true,
		ClearCooldown:           true,
		ConditionalRuntimeClear: true,
		ExpectedCooldownAbsent:  true,
		AdapterStatePatch:       map[string]any{"late_ready_seen": true},
	}); err != nil {
		t.Fatalf("delayed READY conditional clear: %v", err)
	}
	if b := fs.bindings[bindingID]; b.RuntimeStatus != "cooldown" ||
		!b.RuntimeErrorCode.Valid || b.RuntimeErrorCode.String != "DISCORD_RATE_LIMITED" ||
		!b.CooldownUntil.Valid || !b.CooldownUntil.Time.Equal(t1) {
		t.Fatalf("delayed READY clobbered cooldown T1: %+v", b)
	}

	// 6. Newer 429 T2 lands in DB before a stale T1 clear arrives.
	t2 := time.Date(2026, 12, 16, 4, 5, 0, 0, time.UTC)
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:    strPtr("cooldown"),
		RuntimeErrorCode: strPtr("DISCORD_RATE_LIMITED"),
		CooldownUntil:    &t2,
	}); err != nil {
		t.Fatalf("write 429 T2: %v", err)
	}

	// 7. Delayed T1 clear carrying ExpectedCooldownUntil=T1 MUST keep T2 intact,
	//    while still committing outbound_room_seq=7.
	seq7 := int64(7)
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:            strPtr("connected"),
		ClearErrorCode:           true,
		ClearCooldown:            true,
		ConditionalRuntimeClear:  true,
		ExpectedRuntimeStatus:    strPtr("cooldown"),
		ExpectedRuntimeErrorCode: strPtr("DISCORD_RATE_LIMITED"),
		ExpectedCooldownUntil:    &t1,
		OutboundRoomSeq:          &seq7,
	}); err != nil {
		t.Fatalf("stale T1 conditional clear: %v", err)
	}
	if b := fs.bindings[bindingID]; b.RuntimeStatus != "cooldown" ||
		!b.RuntimeErrorCode.Valid || b.RuntimeErrorCode.String != "DISCORD_RATE_LIMITED" ||
		!b.CooldownUntil.Valid || !b.CooldownUntil.Time.Equal(t2) ||
		b.OutboundRoomSeq != 7 {
		t.Fatalf("stale T1 clear corrupted T2 or skipped watermark: %+v", b)
	}

	// 8. Matching T2 snapshot clears cooldown atomically and commits watermark.
	seq8 := int64(8)
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:            strPtr("connected"),
		ClearErrorCode:           true,
		ClearCooldown:            true,
		ConditionalRuntimeClear:  true,
		ExpectedRuntimeStatus:    strPtr("cooldown"),
		ExpectedRuntimeErrorCode: strPtr("DISCORD_RATE_LIMITED"),
		ExpectedCooldownUntil:    &t2,
		OutboundRoomSeq:          &seq8,
	}); err != nil {
		t.Fatalf("matching T2 conditional clear: %v", err)
	}
	if b := fs.bindings[bindingID]; b.RuntimeStatus != "connected" ||
		b.RuntimeErrorCode.Valid || b.CooldownUntil.Valid || b.OutboundRoomSeq != 8 {
		t.Fatalf("matching T2 clear failed to clear runtime state: %+v", b)
	}
}
