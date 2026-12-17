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

func TestRound4QuestionWalIdentityCASAndMonotonicCooldownAndResult(t *testing.T) {
	strPtr := func(s string) *string { return &s }
	i64Ptr := func(v int64) *int64 { return &v }
	fs := newFakeStore()
	svc := New(fs, &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), &fakeNode{}, nil)

	bindingID := "imc_r4_cas"
	fs.bindings[bindingID] = store.ImChannelBinding{
		ID:                bindingID,
		TenantID:          "ten_1",
		HumanActorID:      "act_1",
		Provider:          "discord",
		Enabled:           true,
		RuntimeStatus:     "connected",
		OutboundRoomID:    pgtype.Text{String: "room_1", Valid: true},
		OutboundRoomSeq:   1,
		OutboundRoomEpoch: 1,
		ConfigJson:        []byte(`{"bot_id":"123456789012345678","remote_user_id":"222333444555666777"}`),
		PendingCardJson:   []byte(`{"kind":"question","decisionId":"dec_A","version":1,"currentIndex":0}`),
		AdapterStateJson:  []byte(`{"pending_question_delivery":{"phase":"dispatching_question","decisionId":"dec_A","version":1,"stepIndex":1,"sourceExternalId":"ix_A","sentChunks":1,"cardSent":false,"roomId":"room_1","roomSeq":1}}`),
	}

	// 1. R4-P1-4: Same-room new Card B clears old WAL A and installs Card B.
	seq2 := int64(2)
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_1"),
		ExpectedOutboundRoomID:    strPtr("room_1"),
		ExpectedOutboundRoomEpoch: i64Ptr(1),
		OutboundRoomSeq:           &seq2,
		PendingCard:               map[string]any{"kind": "question", "decisionId": "dec_B", "version": 1, "currentIndex": 0},
		AdapterStatePatch:         map[string]any{"pending_question_delivery": nil},
	}); err != nil {
		t.Fatalf("Card B replace: %v", err)
	}

	// Late Card A commit carrying original WAL identity MUST fail with ErrStaleCardState (409)
	// when DB WAL is empty/null and MUST NOT overwrite Card B!
	err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:                      strPtr("room_1"),
		ExpectedOutboundRoomID:              strPtr("room_1"),
		ExpectedOutboundRoomEpoch:           i64Ptr(1),
		ExpectedQuestionWalDecisionID:       strPtr("dec_A"),
		ExpectedQuestionWalSourceExternalID: strPtr("ix_A"),
		ExpectedQuestionWalStepIndex:        i64Ptr(1),
		PendingCard:                         map[string]any{"kind": "question", "decisionId": "dec_A", "version": 1, "currentIndex": 1},
		AdapterStatePatch:                   map[string]any{"pending_question_delivery": nil},
	})
	if !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("late Card A commit on cleared WAL: got %v, want ErrStaleCardState", err)
	}
	if !strings.Contains(string(fs.bindings[bindingID].PendingCardJson), `"dec_B"`) {
		t.Fatalf("Card B overwritten by stale Card A: %s", string(fs.bindings[bindingID].PendingCardJson))
	}

	// Also when DB holds Card B's own WAL, Card A's WAL-identity CAS MUST fail with ErrStaleCardState.
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_1"),
		ExpectedOutboundRoomID:    strPtr("room_1"),
		ExpectedOutboundRoomEpoch: i64Ptr(1),
		AdapterStatePatch: map[string]any{
			"pending_question_delivery": map[string]any{
				"phase":            "dispatching_question",
				"decisionId":       "dec_B",
				"version":          1,
				"stepIndex":        1,
				"sourceExternalId": "ix_B",
				"sentChunks":       0,
				"cardSent":         false,
			},
		},
	}); err != nil {
		t.Fatalf("seed Card B WAL: %v", err)
	}
	err = svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:                      strPtr("room_1"),
		ExpectedOutboundRoomID:              strPtr("room_1"),
		ExpectedOutboundRoomEpoch:           i64Ptr(1),
		ExpectedQuestionWalDecisionID:       strPtr("dec_A"),
		ExpectedQuestionWalSourceExternalID: strPtr("ix_A"),
		ExpectedQuestionWalStepIndex:        i64Ptr(1),
		PendingCard:                         map[string]any{"kind": "question", "decisionId": "dec_A", "version": 1, "currentIndex": 1},
		AdapterStatePatch:                   map[string]any{"pending_question_delivery": nil},
	})
	if !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("late Card A commit on Card B WAL: got %v, want ErrStaleCardState", err)
	}

	// Matching Card B WAL identity SUCCEEDS atomically.
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:                      strPtr("room_1"),
		ExpectedOutboundRoomID:              strPtr("room_1"),
		ExpectedOutboundRoomEpoch:           i64Ptr(1),
		ExpectedQuestionWalDecisionID:       strPtr("dec_B"),
		ExpectedQuestionWalSourceExternalID: strPtr("ix_B"),
		ExpectedQuestionWalStepIndex:        i64Ptr(1),
		PendingCard:                         map[string]any{"kind": "question", "decisionId": "dec_B", "version": 1, "currentIndex": 1},
		AdapterStatePatch:                   map[string]any{"pending_question_delivery": nil},
	}); err != nil {
		t.Fatalf("matching Card B WAL commit failed: %v", err)
	}

	// 2. R4-P2-2: Delayed T2 cooldown restore MUST NOT shorten newer T3 cooldown.
	t2 := time.Now().UTC().Add(30 * time.Second).Truncate(time.Microsecond)
	t3 := time.Now().UTC().Add(120 * time.Second).Truncate(time.Microsecond)
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:    strPtr("cooldown"),
		RuntimeErrorCode: strPtr("DISCORD_RATE_LIMITED"),
		CooldownUntil:    &t3,
	}); err != nil {
		t.Fatalf("write T3: %v", err)
	}
	resT2, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:            strPtr("cooldown"),
		RuntimeErrorCode:         strPtr("DISCORD_RATE_LIMITED"),
		CooldownUntil:            &t2,
		MonotonicCooldownRestore: true,
	})
	if err != nil {
		t.Fatalf("delayed T2 monotonic restore: %v", err)
	}
	if resT2.CooldownUntil == nil || !resT2.CooldownUntil.Equal(t3) {
		t.Fatalf("delayed T2 shortened T3: got %v, want %v", resT2.CooldownUntil, t3)
	}
	// Even non-restore out-of-order cooldown write T2 < T3 keeps T3 monotonically.
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:    strPtr("cooldown"),
		RuntimeErrorCode: strPtr("DISCORD_RATE_LIMITED"),
		CooldownUntil:    &t2,
	}); err != nil {
		t.Fatalf("out-of-order T2 write: %v", err)
	}
	if got := fs.bindings[bindingID].CooldownUntil; !got.Valid || !got.Time.Equal(t3) {
		t.Fatalf("out-of-order T2 shortened T3: got %+v, want %v", got, t3)
	}

	// 3. R4-P2-3: Non-429 error after expired cooldown clears stale cooldown_until;
	//    conditional_runtime_clear mismatch explicitly returns RuntimeCleared=false + authoritative snapshot.
	expiredT1 := time.Now().UTC().Add(-10 * time.Second).Truncate(time.Microsecond)
	b := fs.bindings[bindingID]
	b.RuntimeStatus = "cooldown"
	b.RuntimeErrorCode = pgtype.Text{String: "DISCORD_RATE_LIMITED", Valid: true}
	b.CooldownUntil = pgtype.Timestamptz{Time: expiredT1, Valid: true}
	fs.bindings[bindingID] = b

	netRes, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:    strPtr("error"),
		RuntimeErrorCode: strPtr("DISCORD_NETWORK_ERROR"),
	})
	if err != nil {
		t.Fatalf("network error after expired cooldown: %v", err)
	}
	if netRes.RuntimeStatus != "error" || netRes.RuntimeErrorCode != "DISCORD_NETWORK_ERROR" || netRes.CooldownUntil != nil {
		t.Fatalf("expired cooldown not normalized on non-429 error: %+v", netRes)
	}

	// Simulate legacy row stuck with error + stale expired cooldown_until:
	b = fs.bindings[bindingID]
	b.CooldownUntil = pgtype.Timestamptz{Time: expiredT1, Valid: true}
	fs.bindings[bindingID] = b

	missRes, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:           strPtr("connected"),
		ClearErrorCode:          true,
		ClearCooldown:           true,
		ConditionalRuntimeClear: true,
		ExpectedCooldownAbsent:  true,
	})
	if err != nil {
		t.Fatalf("mismatched conditional clear: %v", err)
	}
	if missRes.RuntimeCleared {
		t.Fatalf("expected RuntimeCleared=false on snapshot mismatch, got true")
	}
	if missRes.RuntimeStatus != "error" || missRes.RuntimeErrorCode != "DISCORD_NETWORK_ERROR" || missRes.CooldownUntil == nil || !missRes.CooldownUntil.Equal(expiredT1) {
		t.Fatalf("unexpected authoritative snapshot on mismatch: %+v", missRes)
	}

	// Follow-up conditional clear matching returned snapshot clears atomically.
	hitRes, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:            strPtr("connected"),
		ClearErrorCode:           true,
		ClearCooldown:            true,
		ConditionalRuntimeClear:  true,
		ExpectedRuntimeStatus:    strPtr(missRes.RuntimeStatus),
		ExpectedRuntimeErrorCode: strPtr(missRes.RuntimeErrorCode),
		ExpectedCooldownUntil:    missRes.CooldownUntil,
	})
	if err != nil {
		t.Fatalf("follow-up snapshot conditional clear: %v", err)
	}
	if !hitRes.RuntimeCleared || hitRes.RuntimeStatus != "connected" || hitRes.RuntimeErrorCode != "" || hitRes.CooldownUntil != nil {
		t.Fatalf("expected clean connected clear, got %+v", hitRes)
	}

	// 4. R5-P2-1: Late DISCORD_NETWORK_ERROR (both unconditional ClearCooldown=true and stale conditional clear)
	//    MUST NOT clear or overwrite a newer active future 429 cooldown T3 (> now()).
	t3Future := time.Now().UTC().Add(2 * time.Minute).Truncate(time.Microsecond)
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:    strPtr("cooldown"),
		RuntimeErrorCode: strPtr("DISCORD_RATE_LIMITED"),
		CooldownUntil:    &t3Future,
	}); err != nil {
		t.Fatalf("write active future T3: %v", err)
	}
	// Unconditional late network error with ClearCooldown=true MUST preserve active T3.
	lateUncond, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:    strPtr("error"),
		RuntimeErrorCode: strPtr("DISCORD_NETWORK_ERROR"),
		ClearCooldown:    true,
	})
	if err != nil {
		t.Fatalf("late unconditional network error: %v", err)
	}
	if lateUncond.RuntimeStatus != "cooldown" || lateUncond.RuntimeErrorCode != "DISCORD_RATE_LIMITED" || lateUncond.CooldownUntil == nil || !lateUncond.CooldownUntil.Equal(t3Future) {
		t.Fatalf("late unconditional network error clobbered active T3: got %+v, want cooldown/%v", lateUncond, t3Future)
	}
	// Conditional late network error expecting absent cooldown MUST preserve active T3 and return RuntimeCleared=false.
	lateCond, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:           strPtr("error"),
		RuntimeErrorCode:        strPtr("DISCORD_NETWORK_ERROR"),
		ClearCooldown:           true,
		ConditionalRuntimeClear: true,
		ExpectedCooldownAbsent:  true,
	})
	if err != nil {
		t.Fatalf("late conditional network error: %v", err)
	}
	if lateCond.RuntimeCleared || lateCond.RuntimeStatus != "cooldown" || lateCond.RuntimeErrorCode != "DISCORD_RATE_LIMITED" || lateCond.CooldownUntil == nil || !lateCond.CooldownUntil.Equal(t3Future) {
		t.Fatalf("late conditional network error clobbered active T3: got %+v, want cooldown/%v", lateCond, t3Future)
	}

	// 5. R6-P1-3: A decision-scoped card clear (clear_pending_card_decision_id set) MUST NEVER
	//    switch outbound_room_id back to R1 or wipe R2's active Card B even if it carries R2's CAS.
	b = fs.bindings[bindingID]
	b.OutboundRoomID = pgtype.Text{String: "room_R2", Valid: true}
	b.OutboundRoomSeq = 5
	b.OutboundRoomEpoch = 2
	b.PendingCardJson = []byte(`{"kind":"approval","decisionId":"dec_r2_B","version":1,"title":"Approve R2"}`)
	b.AdapterStateJson = []byte(`{"active_card_ref":{"tag":"bbbbbbbbbbbbbbbb","decisionId":"dec_r2_B","kind":"approval","version":1,"messageId":"msg_r2_B"}}`)
	fs.bindings[bindingID] = b

	r2Epoch := int64(2)
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:             strPtr("room_R1"),
		ExpectedOutboundRoomID:     strPtr("room_R2"),
		ExpectedOutboundRoomEpoch:  &r2Epoch,
		ClearPendingCard:           true,
		ClearPendingCardDecisionID: strPtr("dec_r1_q1"),
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("expected ErrStaleCardState when decision-scoped clear attempts cross-room switch, got %v", err)
	}
	afterBlocked := fs.bindings[bindingID]
	if !afterBlocked.OutboundRoomID.Valid || afterBlocked.OutboundRoomID.String != "room_R2" || afterBlocked.OutboundRoomEpoch != 2 {
		t.Fatalf("cross-room decision-scoped clear mutated room/epoch: room=%+v epoch=%d", afterBlocked.OutboundRoomID, afterBlocked.OutboundRoomEpoch)
	}
	if !strings.Contains(string(afterBlocked.PendingCardJson), "dec_r2_B") {
		t.Fatalf("cross-room decision-scoped clear wiped R2 Card B: %s", string(afterBlocked.PendingCardJson))
	}
	if !strings.Contains(string(afterBlocked.AdapterStateJson), "msg_r2_B") {
		t.Fatalf("cross-room decision-scoped clear wiped R2 active_card_ref: %s", string(afterBlocked.AdapterStateJson))
	}

	// 6. R7-P2-1: No-cooldown READY clear and its 503 retries (both exact starting/"" and legacy nil-predicate)
	//    MUST atomically reject (RuntimeCleared=false) and preserve newly written DISCORD_DM_BLOCKED.
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:    strPtr("error"),
		RuntimeErrorCode: strPtr("DISCORD_DM_BLOCKED"),
		ClearCooldown:    true,
	}); err != nil {
		t.Fatalf("seed DISCORD_DM_BLOCKED: %v", err)
	}
	for _, tc := range []struct {
		name   string
		update StatusUpdate
	}{
		{
			name: "exact_starting_empty_error_ready_retry",
			update: StatusUpdate{
				RuntimeStatus:            strPtr("connected"),
				ClearErrorCode:           true,
				ClearCooldown:            true,
				ConditionalRuntimeClear:  true,
				ExpectedRuntimeStatus:    strPtr("starting"),
				ExpectedRuntimeErrorCode: strPtr(""),
				ExpectedCooldownAbsent:   true,
			},
		},
		{
			name: "legacy_cooldown_absent_only_ready_retry",
			update: StatusUpdate{
				RuntimeStatus:           strPtr("connected"),
				ClearErrorCode:          true,
				ClearCooldown:           true,
				ConditionalRuntimeClear: true,
				ExpectedCooldownAbsent:  true,
			},
		},
		{
			name: "stale_network_error_snapshot_ready_retry",
			update: StatusUpdate{
				RuntimeStatus:            strPtr("connected"),
				ClearErrorCode:           true,
				ClearCooldown:            true,
				ConditionalRuntimeClear:  true,
				ExpectedRuntimeStatus:    strPtr("error"),
				ExpectedRuntimeErrorCode: strPtr("DISCORD_NETWORK_ERROR"),
				ExpectedCooldownAbsent:   true,
			},
		},
	} {
		res, err := svc.ReportStatusWithResult(context.Background(), bindingID, tc.update)
		if err != nil {
			t.Fatalf("%s: ReportStatusWithResult error = %v", tc.name, err)
		}
		if res.RuntimeCleared || res.RuntimeStatus != "error" || res.RuntimeErrorCode != "DISCORD_DM_BLOCKED" || res.CooldownUntil != nil {
			t.Fatalf("%s: READY clear clobbered DISCORD_DM_BLOCKED: %+v", tc.name, res)
		}
	}

	// Even when runtime_status is still "starting", a non-empty DISCORD_DM_BLOCKED error code
	// MUST NOT be swallowed by expected_runtime_error_code="" or nil.
	b = fs.bindings[bindingID]
	b.RuntimeStatus = "starting"
	b.RuntimeErrorCode = pgtype.Text{String: "DISCORD_DM_BLOCKED", Valid: true}
	b.CooldownUntil = pgtype.Timestamptz{}
	fs.bindings[bindingID] = b
	startBlockedRes, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		RuntimeStatus:            strPtr("connected"),
		ClearErrorCode:           true,
		ClearCooldown:            true,
		ConditionalRuntimeClear:  true,
		ExpectedRuntimeStatus:    strPtr("starting"),
		ExpectedRuntimeErrorCode: strPtr(""),
		ExpectedCooldownAbsent:   true,
	})
	if err != nil {
		t.Fatalf("starting + DISCORD_DM_BLOCKED clear: %v", err)
	}
	if startBlockedRes.RuntimeCleared || startBlockedRes.RuntimeStatus != "starting" || startBlockedRes.RuntimeErrorCode != "DISCORD_DM_BLOCKED" {
		t.Fatalf("starting + DISCORD_DM_BLOCKED was swallowed: %+v", startBlockedRes)
	}

	// 7. R8-P1-2: expected_outbound_intent_id CAS revokes ONLY the exact matching
	//    inFlightIntent and rejects cleared, replaced, or ambiguous progress with 409.
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId":              "room_R2",
				"roomSeq":             6,
				"sentChunks":          0,
				"cardSent":            false,
				"cardPersisted":       false,
				"sentHtmlAttachments": 0,
				"sentDocuments":       0,
				"inFlightIntent": map[string]any{
					"intentId":  "intent_r8_tok_1",
					"stage":     "chunk",
					"index":     0,
					"roomId":    "room_R2",
					"roomSeq":   6,
					"roomEpoch": 2,
				},
			},
		},
	}); err != nil {
		t.Fatalf("seed outbound inFlightIntent tok_1: %v", err)
	}
	// Wrong intentId MUST fail with ErrStaleCardState (409) and keep tok_1 intact.
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		ExpectedOutboundIntentID:  strPtr("intent_r8_other"),
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": 6, "sentChunks": 0,
				"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
			},
		},
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("mismatched expected_outbound_intent_id err = %v, want ErrStaleCardState", err)
	}
	// Exact intentId MUST revoke tok_1 cleanly.
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		ExpectedOutboundIntentID:  strPtr("intent_r8_tok_1"),
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": 6, "sentChunks": 0,
				"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
			},
		},
	}); err != nil {
		t.Fatalf("matching expected_outbound_intent_id revoke failed: %v", err)
	}
	// Re-revoking already-cleared progress MUST reject with ErrStaleCardState (409).
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		ExpectedOutboundIntentID:  strPtr("intent_r8_tok_1"),
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": 6, "sentChunks": 0,
				"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
			},
		},
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("re-revoking cleared outbound_progress err = %v, want ErrStaleCardState", err)
	}
	// Ambiguous progress MUST NOT be revoked even if inFlightIntent matched.
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": 6, "sentChunks": 0,
				"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				"inFlightIntent":    map[string]any{"intentId": "intent_r8_ambig", "stage": "chunk", "index": 0, "roomId": "room_R2", "roomSeq": 6},
				"ambiguousDelivery": map[string]any{"stage": "chunk", "index": 0, "errorCode": "DISCORD_AMBIGUOUS_DELIVERY"},
			},
		},
	}); err != nil {
		t.Fatalf("seed ambiguous progress: %v", err)
	}
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		ExpectedOutboundIntentID:  strPtr("intent_r8_ambig"),
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": 6, "sentChunks": 0,
				"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
			},
		},
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("revoking ambiguousDelivery progress err = %v, want ErrStaleCardState", err)
	}
	// Arming a brand-new inFlightIntent on top of an ambiguousDelivery MUST reject with 409.
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": 7, "sentChunks": 0,
				"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				"inFlightIntent": map[string]any{"intentId": "intent_r13_over_ambig", "stage": "chunk", "index": 0, "roomId": "room_R2", "roomSeq": 7},
			},
		},
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("arming new inFlightIntent over ambiguousDelivery err = %v, want ErrStaleCardState", err)
	}
	// Unguarded outbound_progress=nil omitting outbound_room_seq over unfinished
	// roomSeq=6 progress MUST reject with ErrStaleCardState (409, R15-P1-1).
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": nil,
		},
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("unguarded nil clear over unfinished roomSeq=6 err = %v, want ErrStaleCardState", err)
	}
	// Reset Section 7 synthetic ambiguousDelivery fixture state before Section 8.
	resetB := fs.bindings[bindingID]
	var resetState map[string]any
	_ = json.Unmarshal(resetB.AdapterStateJson, &resetState)
	delete(resetState, "outbound_progress")
	resetB.AdapterStateJson, _ = json.Marshal(resetState)
	fs.bindings[bindingID] = resetB

	// 8. R11-P1-3: when a card decision closes concurrently during 2xx backfill,
	//    card metadata write with matching expected_outbound_intent_id still rejects
	//    with ErrStaleCardState (409), while dedicated own-intent settlement CAS
	//    clears inFlightIntent and advances watermark without resurrecting the closed
	//    decision or forging active_card_ref (and preserves any newer open card).
	fs.decisions["dec_r11_closed"] = store.GetIMChannelDecisionStateRow{
		RoomID: "room_R2",
		Status: "approved",
		Open:   false,
	}
	fs.decisions["dec_r11_open_newer"] = store.GetIMChannelDecisionStateRow{
		RoomID: "room_R2",
		Status: "pending",
		Open:   true,
	}
	r11Seq1 := int64(6)
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		ClearPendingCard:          true,
		AdapterStatePatch: map[string]any{
			"active_card_ref": nil,
			"outbound_progress": map[string]any{
				"roomId":              "room_R2",
				"roomSeq":             r11Seq1,
				"sentChunks":          0,
				"cardSent":            false,
				"cardPersisted":       false,
				"sentHtmlAttachments": 0,
				"sentDocuments":       0,
				"inFlightIntent": map[string]any{
					"intentId":  "intent_r11_own_tok1",
					"stage":     "card",
					"index":     0,
					"roomId":    "room_R2",
					"roomSeq":   r11Seq1,
					"roomEpoch": r2Epoch,
				},
			},
		},
	}); err != nil {
		t.Fatalf("seed R11 own card intent tok1: %v", err)
	}
	// Backfilling closed decision card metadata with matching tok1 MUST still 409.
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		ExpectedOutboundIntentID:  strPtr("intent_r11_own_tok1"),
		OutboundRoomSeq:           &r11Seq1,
		PendingCard: map[string]any{
			"kind":       "approval",
			"decisionId": "dec_r11_closed",
			"version":    1,
		},
		AdapterStatePatch: map[string]any{
			"active_card_ref": map[string]any{
				"tag":        "1111111111111111",
				"decisionId": "dec_r11_closed",
				"kind":       "approval",
				"version":    1,
				"messageId":  "dc_closed_msg_1",
			},
			"outbound_progress": nil,
		},
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("closed decision card backfill err = %v, want ErrStaleCardState", err)
	}
	// Dedicated own-intent settlement CAS (no pending_card, no active_card_ref object)
	// MUST settle tok1 and advance watermark without resurrecting dec_r11_closed.
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:             strPtr("room_R2"),
		ExpectedOutboundRoomID:     strPtr("room_R2"),
		ExpectedOutboundRoomEpoch:  &r2Epoch,
		ExpectedOutboundIntentID:   strPtr("intent_r11_own_tok1"),
		OutboundRoomSeq:            &r11Seq1,
		TouchOutbound:              true,
		ClearPendingCard:           true,
		ClearPendingCardDecisionID: strPtr("dec_r11_closed"),
		AdapterStatePatch: map[string]any{
			"outbound_progress":       nil,
			"pending_card_transition": nil,
		},
	}); err != nil {
		t.Fatalf("own-intent closed-card settlement CAS failed: %v", err)
	}
	settledRow := fs.bindings[bindingID]
	if settledRow.OutboundRoomSeq != r11Seq1 {
		t.Fatalf("settled OutboundRoomSeq = %d, want %d", settledRow.OutboundRoomSeq, r11Seq1)
	}
	if len(settledRow.PendingCardJson) != 0 {
		t.Fatalf("closed decision resurrected pending_card_json: %s", string(settledRow.PendingCardJson))
	}
	settledState := decodeObjectJSON(settledRow.AdapterStateJson)
	if settledState["outbound_progress"] != nil {
		t.Fatalf("expected outbound_progress cleared, got %#v", settledState["outbound_progress"])
	}
	if settledState["active_card_ref"] != nil {
		t.Fatalf("closed decision forged active_card_ref: %#v", settledState["active_card_ref"])
	}

	// When a newer open card dec_r11_open_newer is already installed, settling closed
	// dec_r11_closed's own intent MUST preserve dec_r11_open_newer untouched.
	r11Seq2 := int64(7)
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		PendingCard: map[string]any{
			"kind":       "approval",
			"decisionId": "dec_r11_open_newer",
			"version":    1,
		},
		AdapterStatePatch: map[string]any{
			"active_card_ref": map[string]any{
				"tag":        "2222222222222222",
				"decisionId": "dec_r11_open_newer",
				"kind":       "approval",
				"version":    1,
				"messageId":  "dc_open_msg_2",
			},
			"outbound_progress": map[string]any{
				"roomId":              "room_R2",
				"roomSeq":             r11Seq2,
				"sentChunks":          0,
				"cardSent":            false,
				"cardPersisted":       false,
				"sentHtmlAttachments": 0,
				"sentDocuments":       0,
				"inFlightIntent": map[string]any{
					"intentId":  "intent_r11_own_tok2",
					"stage":     "card",
					"index":     0,
					"roomId":    "room_R2",
					"roomSeq":   r11Seq2,
					"roomEpoch": r2Epoch,
				},
			},
		},
	}); err != nil {
		t.Fatalf("seed newer open card + own intent tok2: %v", err)
	}
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:             strPtr("room_R2"),
		ExpectedOutboundRoomID:     strPtr("room_R2"),
		ExpectedOutboundRoomEpoch:  &r2Epoch,
		ExpectedOutboundIntentID:   strPtr("intent_r11_own_tok2"),
		OutboundRoomSeq:            &r11Seq2,
		TouchOutbound:              true,
		ClearPendingCard:           true,
		ClearPendingCardDecisionID: strPtr("dec_r11_closed"),
		AdapterStatePatch: map[string]any{
			"outbound_progress":       nil,
			"pending_card_transition": nil,
		},
	}); err != nil {
		t.Fatalf("own-intent settlement with newer open card failed: %v", err)
	}
	preservedRow := fs.bindings[bindingID]
	if preservedRow.OutboundRoomSeq != r11Seq2 {
		t.Fatalf("preserved OutboundRoomSeq = %d, want %d", preservedRow.OutboundRoomSeq, r11Seq2)
	}
	var preservedCard map[string]any
	if err := json.Unmarshal(preservedRow.PendingCardJson, &preservedCard); err != nil || stringField(preservedCard, "decisionId") != "dec_r11_open_newer" {
		t.Fatalf("newer open card was clobbered: %s", string(preservedRow.PendingCardJson))
	}
	preservedState := decodeObjectJSON(preservedRow.AdapterStateJson)
	if preservedState["outbound_progress"] != nil {
		t.Fatalf("expected outbound_progress cleared, got %#v", preservedState["outbound_progress"])
	}
	preservedRef, _ := preservedState["active_card_ref"].(map[string]any)
	if stringField(preservedRef, "decisionId") != "dec_r11_open_newer" || stringField(preservedRef, "messageId") != "dc_open_msg_2" {
		t.Fatalf("newer active_card_ref was clobbered: %#v", preservedState["active_card_ref"])
	}

	// 12. R12-P0-1: When superseded old Card A is still open while new Card B closed
	// concurrently after 2xx (backfill 409), settling own tok1 by old Card A's exact
	// decision ID atomically clears A's pending_card + active_card_ref + transition,
	// while protecting any newer Card C (even if pending_card_json is already NULL and
	// only active_card_ref holds Card C).
	r12Seq1 := int64(8)
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		PendingCard: map[string]any{
			"kind":       "approval",
			"decisionId": "dec_r12_old_a",
			"version":    1,
			"roomId":     "room_R2",
			"roomSeq":    r11Seq2,
		},
		AdapterStatePatch: map[string]any{
			"active_card_ref": map[string]any{
				"tag":        "3333333333333333",
				"decisionId": "dec_r12_old_a",
				"kind":       "approval",
				"version":    1,
				"messageId":  "dc_r12_msg_a",
			},
			"pending_card_transition": map[string]any{
				"roomId":     "room_R2",
				"roomSeq":    r12Seq1,
				"decisionId": "dec_r12_closed_b",
				"version":    1,
				"cardKind":   "approval",
			},
			"outbound_progress": map[string]any{
				"roomId":              "room_R2",
				"roomSeq":             r12Seq1,
				"sentChunks":          0,
				"cardSent":            false,
				"cardPersisted":       false,
				"sentHtmlAttachments": 0,
				"sentDocuments":       0,
				"inFlightIntent": map[string]any{
					"intentId":  "intent_r12_own_tok1",
					"stage":     "card",
					"index":     0,
					"roomId":    "room_R2",
					"roomSeq":   r12Seq1,
					"roomEpoch": r2Epoch,
				},
			},
		},
	}); err != nil {
		t.Fatalf("seed R12-P0-1 old Card A + B transition + tok1: %v", err)
	}
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:             strPtr("room_R2"),
		ExpectedOutboundRoomID:     strPtr("room_R2"),
		ExpectedOutboundRoomEpoch:  &r2Epoch,
		ExpectedOutboundIntentID:   strPtr("intent_r12_own_tok1"),
		OutboundRoomSeq:            &r12Seq1,
		TouchOutbound:              true,
		ClearPendingCard:           true,
		ClearPendingCardDecisionID: strPtr("dec_r12_old_a"),
		AdapterStatePatch: map[string]any{
			"active_card_ref":         nil,
			"outbound_progress":       nil,
			"pending_card_transition": nil,
		},
	}); err != nil {
		t.Fatalf("R12-P0-1 settle clearing superseded old Card A failed: %v", err)
	}
	r12ClearedRow := fs.bindings[bindingID]
	if r12ClearedRow.OutboundRoomSeq != r12Seq1 {
		t.Fatalf("R12-P0-1 OutboundRoomSeq = %d, want %d", r12ClearedRow.OutboundRoomSeq, r12Seq1)
	}
	if len(r12ClearedRow.PendingCardJson) != 0 {
		t.Fatalf("R12-P0-1 left old Card A in pending_card_json: %s", string(r12ClearedRow.PendingCardJson))
	}
	r12ClearedState := decodeObjectJSON(r12ClearedRow.AdapterStateJson)
	if r12ClearedState["active_card_ref"] != nil {
		t.Fatalf("R12-P0-1 left old Card A active_card_ref: %#v", r12ClearedState["active_card_ref"])
	}
	if r12ClearedState["pending_card_transition"] != nil {
		t.Fatalf("R12-P0-1 left pending_card_transition: %#v", r12ClearedState["pending_card_transition"])
	}

	// Guard check: even when pending_card_json is NULL while active_card_ref holds a
	// newer Card C, a decision-scoped clear for dec_r12_old_a with active_card_ref=nil
	// MUST preserve Card C's active_card_ref, while still clearing an orphaned ref for A.
	r12Seq2 := int64(9)
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"active_card_ref": map[string]any{
				"tag":        "4444444444444444",
				"decisionId": "dec_r12_newer_c",
				"kind":       "approval",
				"version":    1,
				"messageId":  "dc_r12_msg_c",
			},
			"outbound_progress": map[string]any{
				"roomId":              "room_R2",
				"roomSeq":             r12Seq2,
				"sentChunks":          0,
				"cardSent":            false,
				"cardPersisted":       false,
				"sentHtmlAttachments": 0,
				"sentDocuments":       0,
				"inFlightIntent": map[string]any{
					"intentId":  "intent_r12_own_tok2",
					"stage":     "card",
					"index":     0,
					"roomId":    "room_R2",
					"roomSeq":   r12Seq2,
					"roomEpoch": r2Epoch,
				},
			},
		},
	}); err != nil {
		t.Fatalf("seed R12-P0-1 newer Card C ref with NULL pending_card: %v", err)
	}
	r12ProtectedRes, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:             strPtr("room_R2"),
		ExpectedOutboundRoomID:     strPtr("room_R2"),
		ExpectedOutboundRoomEpoch:  &r2Epoch,
		ExpectedOutboundIntentID:   strPtr("intent_r12_own_tok2"),
		OutboundRoomSeq:            &r12Seq2,
		TouchOutbound:              true,
		ClearPendingCard:           true,
		ClearPendingCardDecisionID: strPtr("dec_r12_old_a"),
		AdapterStatePatch: map[string]any{
			"active_card_ref":   nil,
			"outbound_progress": nil,
		},
	})
	if err != nil {
		t.Fatalf("R12-P0-1 decision-scoped clear against newer Card C ref failed: %v", err)
	}
	if !r12ProtectedRes.CardStateAuthoritative {
		t.Fatalf("R13-P1-4 expected CardStateAuthoritative=true on status report response")
	}
	if stringField(r12ProtectedRes.ActiveCardRef, "decisionId") != "dec_r12_newer_c" || stringField(r12ProtectedRes.ActiveCardRef, "messageId") != "dc_r12_msg_c" {
		t.Fatalf("R13-P1-4 status report response must return SQL-preserved active_card_ref C, got %#v", r12ProtectedRes.ActiveCardRef)
	}
	r12ProtectedState := decodeObjectJSON(fs.bindings[bindingID].AdapterStateJson)
	r12ProtectedRef, _ := r12ProtectedState["active_card_ref"].(map[string]any)
	if stringField(r12ProtectedRef, "decisionId") != "dec_r12_newer_c" || stringField(r12ProtectedRef, "messageId") != "dc_r12_msg_c" {
		t.Fatalf("R12-P0-1 clobbered newer Card C active_card_ref when pending_card_json was NULL: %#v", r12ProtectedState["active_card_ref"])
	}

	// 13. R13-P1-5: Arming a new inFlightIntent (or modifying outbound_progress) without
	//     expected_outbound_intent_id MUST atomically reject with ErrStaleCardState (409)
	//     whenever another writer's active tok2 is still armed, keeping tok2 intact.
	r13Seq := int64(10)
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": r13Seq, "sentChunks": 0,
				"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				"inFlightIntent": map[string]any{
					"intentId": "intent_r13_active_tok2", "stage": "chunk", "index": 0,
					"roomId": "room_R2", "roomSeq": r13Seq, "roomEpoch": r2Epoch,
				},
			},
		},
	}); err != nil {
		t.Fatalf("R13-P1-5 arm active tok2: %v", err)
	}
	// Delayed retry attempting to arm tok3 without expected_outbound_intent_id MUST 409.
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": r13Seq, "sentChunks": 0,
				"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				"inFlightIntent": map[string]any{
					"intentId": "intent_r13_delayed_tok3", "stage": "chunk", "index": 0,
					"roomId": "room_R2", "roomSeq": r13Seq, "roomEpoch": r2Epoch,
				},
			},
		},
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("R13-P1-5 arming tok3 over active tok2 err = %v, want ErrStaleCardState", err)
	}
	// Unguarded outbound_progress=nil while tok2 is active MUST also 409.
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": nil,
		},
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("R13-P1-5 clearing outbound_progress over active tok2 err = %v, want ErrStaleCardState", err)
	}
	// Verify tok2 remained completely untouched in DB.
	r13State := decodeObjectJSON(fs.bindings[bindingID].AdapterStateJson)
	r13Prog, _ := r13State["outbound_progress"].(map[string]any)
	r13Intent, _ := r13Prog["inFlightIntent"].(map[string]any)
	if stringField(r13Intent, "intentId") != "intent_r13_active_tok2" {
		t.Fatalf("R13-P1-5 active tok2 was clobbered: %#v", r13State["outbound_progress"])
	}
	// Once tok2 settles under exact expected_outbound_intent_id CAS, arming tok3 succeeds.
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		ExpectedOutboundIntentID:  strPtr("intent_r13_active_tok2"),
		AdapterStatePatch: map[string]any{
			"outbound_progress": nil,
		},
	}); err != nil {
		t.Fatalf("R13-P1-5 settle tok2 under exact CAS: %v", err)
	}
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": r13Seq, "sentChunks": 0,
				"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				"inFlightIntent": map[string]any{
					"intentId": "intent_r13_delayed_tok3", "stage": "chunk", "index": 0,
					"roomId": "room_R2", "roomSeq": r13Seq, "roomEpoch": r2Epoch,
				},
			},
		},
	}); err != nil {
		t.Fatalf("R13-P1-5 arming tok3 after tok2 settled failed: %v", err)
	}

	// 14. R14-P1-1 + R14-P1-2: Clean checkpoint (no inFlightIntent) permits arming
	//     chunk 1, rejects already-completed chunk 0 with 409, and once watermark
	//     advances past seq 9, arming seq 9 rejects with 409.
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		ExpectedOutboundIntentID:  strPtr("intent_r13_delayed_tok3"),
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": r13Seq, "sentChunks": 1,
				"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
			},
		},
	}); err != nil {
		t.Fatalf("R14-P1-1 commit chunk 0 clean checkpoint: %v", err)
	}
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": r13Seq, "sentChunks": 0,
				"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				"inFlightIntent": map[string]any{
					"intentId": "intent_r14_dup_chunk0", "stage": "chunk", "index": 0,
					"roomId": "room_R2", "roomSeq": r13Seq, "roomEpoch": r2Epoch,
				},
			},
		},
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("R14-P1-2 stale chunk 0 arm err = %v, want ErrStaleCardState", err)
	}
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": r13Seq, "sentChunks": 1,
				"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				"inFlightIntent": map[string]any{
					"intentId": "intent_r14_chunk1", "stage": "chunk", "index": 1,
					"roomId": "room_R2", "roomSeq": r13Seq, "roomEpoch": r2Epoch,
				},
			},
		},
	}); err != nil {
		t.Fatalf("R14-P1-1 arming chunk 1 over clean progress failed: %v", err)
	}
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		ExpectedOutboundIntentID:  strPtr("intent_r14_chunk1"),
		OutboundRoomSeq:           &r13Seq,
		TouchOutbound:             true,
		AdapterStatePatch: map[string]any{
			"outbound_progress": nil,
		},
	}); err != nil {
		t.Fatalf("R14-P1-2 advance watermark to seq 9: %v", err)
	}
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": r13Seq, "sentChunks": 0,
				"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				"inFlightIntent": map[string]any{
					"intentId": "intent_r14_covered_seq9", "stage": "chunk", "index": 0,
					"roomId": "room_R2", "roomSeq": r13Seq, "roomEpoch": r2Epoch,
				},
			},
		},
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("R14-P1-2 arming covered seq 9 err = %v, want ErrStaleCardState", err)
	}

	// 15. R15-P1-1: Clearing and ordinary (non-arming) writes to outbound_progress
	//     MUST enforce monotonic (roomSeq, sentChunks/step) CAS so a late closed
	//     seq=10 clear or regressive seq=11 write NEVER erases seq=11 sentChunks=1!
	r15Seq11 := int64(11)
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": r15Seq11, "sentChunks": 1,
				"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
			},
		},
	}); err != nil {
		t.Fatalf("R15-P1-1 seed clean seq=11 sentChunks=1 progress failed: %v", err)
	}
	// Late closed seq=10 clear MUST reject with 409 and preserve seq=11 sentChunks=1!
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:             strPtr("room_R2"),
		ExpectedOutboundRoomID:     strPtr("room_R2"),
		ExpectedOutboundRoomEpoch:  &r2Epoch,
		OutboundRoomSeq:            &r13Seq,
		ClearPendingCard:           true,
		ClearPendingCardDecisionID: strPtr("dec_r15_closed_seq10"),
		AdapterStatePatch: map[string]any{
			"outbound_progress": nil,
		},
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("R15-P1-1 late closed seq=10 clear over seq=11 sentChunks=1 err = %v, want ErrStaleCardState", err)
	}
	// Clear omitting outbound_room_seq MUST also 409!
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": nil,
		},
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("R15-P1-1 nil clear without outbound_room_seq over seq=11 err = %v, want ErrStaleCardState", err)
	}
	// Ordinary non-arming write targeting older seq=10 MUST 409!
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": r13Seq, "sentChunks": 2,
				"cardSent": true, "cardPersisted": true, "sentHtmlAttachments": 0, "sentDocuments": 0,
			},
		},
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("R15-P1-1 ordinary write for stale seq=10 err = %v, want ErrStaleCardState", err)
	}
	// Ordinary non-arming write regressing sentChunks from 1 -> 0 on seq=11 MUST 409!
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": r15Seq11, "sentChunks": 0,
				"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
			},
		},
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("R15-P1-1 regressive ordinary write sentChunks=0 over 1 err = %v, want ErrStaleCardState", err)
	}
	var r15State map[string]any
	_ = json.Unmarshal(fs.bindings[bindingID].AdapterStateJson, &r15State)
	r15Prog, _ := r15State["outbound_progress"].(map[string]any)
	if r15Prog == nil || r15Prog["roomSeq"] != float64(11) || r15Prog["sentChunks"] != float64(1) {
		t.Fatalf("R15-P1-1 seq=11 sentChunks=1 was clobbered: %#v", r15State["outbound_progress"])
	}
	// Monotonic ordinary write (cardSent=true on seq=11) succeeds, then regressive cardSent=false 409s!
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": r15Seq11, "sentChunks": 1,
				"cardSent": true, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
			},
		},
	}); err != nil {
		t.Fatalf("R15-P1-1 monotonic ordinary write cardSent=true failed: %v", err)
	}
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		AdapterStatePatch: map[string]any{
			"outbound_progress": map[string]any{
				"roomId": "room_R2", "roomSeq": r15Seq11, "sentChunks": 1,
				"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
			},
		},
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("R15-P1-1 regressive cardSent=false over true err = %v, want ErrStaleCardState", err)
	}
	// Advancing watermark to seq=11 legitimately clears seq=11 outbound_progress!
	if _, err := svc.ReportStatusWithResult(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            strPtr("room_R2"),
		ExpectedOutboundRoomID:    strPtr("room_R2"),
		ExpectedOutboundRoomEpoch: &r2Epoch,
		OutboundRoomSeq:           &r15Seq11,
		TouchOutbound:             true,
		AdapterStatePatch: map[string]any{
			"outbound_progress": nil,
		},
	}); err != nil {
		t.Fatalf("R15-P1-1 covering seq=11 watermark clear failed: %v", err)
	}
}
