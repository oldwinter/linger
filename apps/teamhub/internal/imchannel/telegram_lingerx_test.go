package imchannel

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestTelegramProviderConfigureTestAndPairingClaimLifecycle(t *testing.T) {
	now := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	fs := newFakeStore()
	fs.channelRooms["ten_1:act_1:telegram"] = store.GetChannelRoomForActorRow{
		RoomID:       "room_channel_telegram",
		AgentActorID: pgtype.Text{String: "act_am", Valid: true},
	}
	fc := &fakeCollab{latest: 7}
	fn := &fakeNode{
		testResult: NodeTestResult{
			OK:           true,
			BotID:        "123456789",
			BotUsername:  "my_lingerx_bot",
			DisplayLabel: "My LingerX Bot",
		},
	}
	box := testSecretBox(t)
	svc := New(fs, fc, &fakeDecisions{}, box, fn, nil)
	svc.now = func() time.Time { return now }

	// 1. SupportedProviders includes both wechat and telegram; Telegram rejects QR pairing.
	if !IsSupportedProvider("wechat") || !IsSupportedProvider("telegram") {
		t.Fatalf("expected wechat and telegram to be supported, got %v", SupportedProviders)
	}
	if _, err := svc.StartPairing(context.Background(), "ten_1", "acc_1", "act_1", "telegram"); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("expected ErrUnsupported for QR StartPairing on telegram, got %v", err)
	}

	// 2. TestProvider catches malformed token without calling Node Services or writing DB.
	badFmt, err := svc.TestProvider(context.Background(), "telegram", map[string]any{"bot_token": "not-a-token"}, nil)
	if err != nil || badFmt.OK || badFmt.ErrorCode != "INVALID_TOKEN_FORMAT" {
		t.Fatalf("TestProvider bad format = %+v, %v", badFmt, err)
	}
	if fn.testCalls != 0 || len(fs.bindings) != 0 {
		t.Fatalf("expected 0 node calls and 0 bindings on invalid token format, got calls=%d bindings=%d", fn.testCalls, len(fs.bindings))
	}

	// 3. TestProvider succeeds via Node Services without persisting any binding.
	validToken := "123456789:AAH_valid_secret_token_987654321"
	okRes, err := svc.TestProvider(context.Background(), "telegram", map[string]any{"bot_token": validToken}, nil)
	if err != nil || !okRes.OK || okRes.BotUsername != "my_lingerx_bot" {
		t.Fatalf("TestProvider valid = %+v, %v", okRes, err)
	}
	if len(fs.bindings) != 0 {
		t.Fatalf("TestProvider must not persist state, got %d bindings", len(fs.bindings))
	}

	// 4. ConfigureProvider seals token, rotates binding ID, and issues 6-char high-entropy code.
	cfgRes, err := svc.ConfigureProvider(
		context.Background(),
		"ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": validToken},
		nil,
	)
	if err != nil {
		t.Fatalf("ConfigureProvider: %v", err)
	}
	if len(cfgRes.PairingCode) != 6 {
		t.Fatalf("expected 6-char pairing code, got %q", cfgRes.PairingCode)
	}
	if cfgRes.Binding.BotUsername != "my_lingerx_bot" || !cfgRes.Binding.PairingActive || cfgRes.Binding.RemoteUserID != "" {
		t.Fatalf("unexpected configured binding: %+v", cfgRes.Binding)
	}
	if cfgRes.Binding.PairingAttemptsRemaining == nil || *cfgRes.Binding.PairingAttemptsRemaining != 5 {
		t.Fatalf("expected 5 attempts remaining, got %+v", cfgRes.Binding.PairingAttemptsRemaining)
	}

	// Verify bot token never appears in public Binding JSON or stored ConfigJson.
	pubJSON, _ := json.Marshal(cfgRes.Binding)
	if strings.Contains(string(pubJSON), validToken) || strings.Contains(string(pubJSON), cfgRes.PairingCode) {
		t.Fatalf("public binding leaked token or plaintext pairing code: %s", pubJSON)
	}
	storedRow := fs.bindings[cfgRes.Binding.ID]
	if strings.Contains(string(storedRow.ConfigJson), validToken) {
		t.Fatalf("ConfigJson leaked bot_token: %s", storedRow.ConfigJson)
	}
	if strings.Contains(storedRow.PairingCodeHash.String, cfgRes.PairingCode) {
		t.Fatalf("PairingCodeHash must be a hash, not plaintext: %q", storedRow.PairingCodeHash.String)
	}

	// 5. Unbound Telegram binding MUST reject direct /inbound (never auto-binds remote_user_id).
	if _, err := svc.IngestInbound(context.Background(), cfgRes.Binding.ID, InboundInput{
		ExternalID:       "tg_msg_1",
		SenderExternalID: "99999",
		Text:             "sneaky bypass",
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden on unbound Telegram inbound, got %v", err)
	}

	// ReportStatus on Telegram MUST NOT inject remote_user_id into adapter_state_json.
	if err := svc.ReportStatus(context.Background(), cfgRes.Binding.ID, StatusUpdate{
		AdapterStatePatch: map[string]any{"remote_user_id": "attacker_1", "update_offset": 42},
	}); err != nil {
		t.Fatalf("ReportStatus: %v", err)
	}
	if expectedRemoteUserID(fs.bindings[cfgRes.Binding.ID]) != "" {
		t.Fatalf("ReportStatus must never populate remote_user_id for Telegram")
	}

	// 6. Claiming with lowercase/hyphenated correct code locks owner write-once.
	formattedCode := strings.ToLower(cfgRes.PairingCode[:3] + "-" + cfgRes.PairingCode[3:])
	claim, err := svc.ClaimPairingCode(context.Background(), cfgRes.Binding.ID, ClaimInput{
		SenderExternalID:  "777001",
		Code:              formattedCode,
		RemoteDisplayName: "@alice",
		AdapterStatePatch: map[string]any{"chat_id": "777001", "update_offset": 100},
	})
	if err != nil || !claim.Claimed || claim.RemoteUserID != "777001" {
		t.Fatalf("ClaimPairingCode = %+v, %v", claim, err)
	}

	// 7. Second claim attempt by another user MUST be rejected with already_paired (write-once!).
	secondClaim, err := svc.ClaimPairingCode(context.Background(), cfgRes.Binding.ID, ClaimInput{
		SenderExternalID: "888002",
		Code:             cfgRes.PairingCode,
	})
	if err != nil || secondClaim.Claimed || secondClaim.Reason != "already_paired" {
		t.Fatalf("expected already_paired for second claimant, got %+v, %v", secondClaim, err)
	}

	// 8. Non-owner inbound is rejected; owner inbound succeeds with telegram idempotency key.
	if _, err := svc.IngestInbound(context.Background(), cfgRes.Binding.ID, InboundInput{
		ExternalID:       "tg_msg_2",
		SenderExternalID: "888002",
		Text:             "intruder",
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for non-owner Telegram sender, got %v", err)
	}
	longExtID := strings.Repeat("u", 130)
	res, err := svc.IngestInbound(context.Background(), cfgRes.Binding.ID, InboundInput{
		ExternalID:       longExtID,
		SenderExternalID: "777001",
		Text:             "hello from owner",
	})
	if err != nil || !res.Accepted || res.RoomID != "room_channel_telegram" {
		t.Fatalf("owner inbound = %+v, %v", res, err)
	}
	if len(fc.keys) != 1 || !strings.HasPrefix(fc.keys[0], "im:telegram:h:") {
		t.Fatalf("expected hashed telegram idempotency key, got %v", fc.keys)
	}

	// 9. RefreshPairingCode rotates binding ID and revokes previous owner immediately.
	oldBindingID := cfgRes.Binding.ID
	refreshed, err := svc.RefreshPairingCode(context.Background(), "ten_1", "acc_1", "act_1", "telegram")
	if err != nil {
		t.Fatalf("RefreshPairingCode: %v", err)
	}
	if refreshed.Binding.ID == oldBindingID {
		t.Fatalf("expected rotated binding ID, still got %q", refreshed.Binding.ID)
	}
	if refreshed.Binding.RemoteUserID != "" || !refreshed.Binding.PairingActive {
		t.Fatalf("expected owner cleared and pairing active after refresh, got %+v", refreshed.Binding)
	}
	if _, err := svc.IngestInbound(context.Background(), oldBindingID, InboundInput{
		ExternalID:       "tg_msg_old",
		SenderExternalID: "777001",
		Text:             "stale worker",
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for stale rotated binding ID, got %v", err)
	}
}

func TestTelegramPairingLockoutAfterFiveWrongAttemptsAndExpiration(t *testing.T) {
	now := time.Date(2026, 12, 15, 11, 0, 0, 0, time.UTC)
	fs := newFakeStore()
	fn := &fakeNode{
		testResult: NodeTestResult{OK: true, BotID: "1", BotUsername: "lock_bot"},
	}
	svc := New(fs, &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), fn, nil)
	svc.now = func() time.Time { return now }

	cfgRes, err := svc.ConfigureProvider(
		context.Background(),
		"ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "123456789:AAH_lockout_test_token_12345"},
		nil,
	)
	if err != nil {
		t.Fatalf("ConfigureProvider: %v", err)
	}

	// First 4 wrong attempts return invalid_code; 5th locks the challenge.
	wrongCode := "AAAAAA"
	if cfgRes.PairingCode == wrongCode {
		wrongCode = "BBBBBB"
	}
	for i := 1; i <= 5; i++ {
		res, claimErr := svc.ClaimPairingCode(context.Background(), cfgRes.Binding.ID, ClaimInput{
			SenderExternalID: "attacker",
			Code:             wrongCode,
		})
		if claimErr != nil || res.Claimed {
			t.Fatalf("attempt %d: unexpected result %+v, %v", i, res, claimErr)
		}
		wantReason := "invalid_code"
		if i == 5 {
			wantReason = "locked"
		}
		if res.Reason != wantReason {
			t.Fatalf("attempt %d: reason = %q, want %q", i, res.Reason, wantReason)
		}
	}

	// Even the real code MUST fail once locked.
	lockedRes, err := svc.ClaimPairingCode(context.Background(), cfgRes.Binding.ID, ClaimInput{
		SenderExternalID: "owner_1",
		Code:             cfgRes.PairingCode,
	})
	if err != nil || lockedRes.Claimed || lockedRes.Reason != "locked" {
		t.Fatalf("expected locked even for real code after 5 failures, got %+v, %v", lockedRes, err)
	}

	// Refreshing clears the lock and issues a new code; advancing clock past TTL expires it.
	refreshed, err := svc.RefreshPairingCode(context.Background(), "ten_1", "acc_1", "act_1", "telegram")
	if err != nil {
		t.Fatalf("RefreshPairingCode: %v", err)
	}
	if refreshed.Binding.PairingLocked || !refreshed.Binding.PairingActive {
		t.Fatalf("expected unlocked active pairing after refresh, got %+v", refreshed.Binding)
	}

	now = now.Add(ownerPairingCodeTTL + time.Second)
	expiredRes, err := svc.ClaimPairingCode(context.Background(), refreshed.Binding.ID, ClaimInput{
		SenderExternalID: "owner_1",
		Code:             refreshed.PairingCode,
	})
	if err != nil || expiredRes.Claimed || expiredRes.Reason != "expired" {
		t.Fatalf("expected expired after TTL, got %+v, %v", expiredRes, err)
	}
}

func TestTelegramConfigureRejectsInvalidCredentialsAndAirgapWithoutOverwriting(t *testing.T) {
	fs := newFakeStore()
	fn := &fakeNode{
		testResult: NodeTestResult{
			OK:        false,
			ErrorCode: "TELEGRAM_UNAUTHORIZED",
			Message:   "Telegram rejected this token",
		},
	}
	svc := New(fs, &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), fn, nil)

	_, err := svc.ConfigureProvider(
		context.Background(),
		"ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "123456789:AAH_revoked_token_123456"},
		nil,
	)
	if !errors.Is(err, ErrChannelTestFailed) {
		t.Fatalf("expected ErrChannelTestFailed, got %v", err)
	}
	if len(fs.bindings) != 0 {
		t.Fatalf("failed ConfigureProvider must not persist binding, got %d", len(fs.bindings))
	}

	fn.testErr = ErrAirgapBlocked
	if _, err := svc.TestProvider(
		context.Background(),
		"telegram",
		map[string]any{"bot_token": "123456789:AAH_airgap_token_123456"},
		nil,
	); !errors.Is(err, ErrAirgapBlocked) {
		t.Fatalf("expected ErrAirgapBlocked, got %v", err)
	}
}

func TestAirgapPrecheckBlocksGoChannelEntriesBeforeCallingNode(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(true, "test-imchannel", false)
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test-imchannel", false)
		networkactivity.Device.Clear("")
	})

	fs := newFakeStore()
	fn := &fakeNode{
		testResult: NodeTestResult{OK: true, BotID: "100", BotUsername: "airgap_bot"},
	}
	svc := New(fs, &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), fn, nil)

	if _, err := svc.TestProvider(
		context.Background(),
		"telegram",
		map[string]any{"bot_token": "123456789:AAH_airgap_precheck_1234"},
		nil,
	); !errors.Is(err, ErrAirgapBlocked) {
		t.Fatalf("TestProvider under Go airgap = %v, want ErrAirgapBlocked", err)
	}
	if _, err := svc.ConfigureProvider(
		context.Background(),
		"ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "123456789:AAH_airgap_precheck_1234"},
		nil,
	); !errors.Is(err, ErrAirgapBlocked) {
		t.Fatalf("ConfigureProvider under Go airgap = %v, want ErrAirgapBlocked", err)
	}
	if _, err := svc.StartPairing(context.Background(), "ten_1", "acc_1", "act_1", "wechat"); !errors.Is(err, ErrAirgapBlocked) {
		t.Fatalf("StartPairing under Go airgap = %v, want ErrAirgapBlocked", err)
	}
	if fn.testCalls != 0 {
		t.Fatalf("Node Services must never be contacted when Go Air-Gapped Mode is active, got %d calls", fn.testCalls)
	}
}

func TestPauseAndReenableUnclaimedBindingClearsStaleSaltedPairingChallenge(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	fs := newFakeStore()
	fn := &fakeNode{
		testResult: NodeTestResult{OK: true, BotID: "555", BotUsername: "pause_bot"},
	}
	svc := New(fs, &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), fn, nil)
	svc.now = func() time.Time { return now }

	cfgRes, err := svc.ConfigureProvider(
		context.Background(),
		"ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "555:AAH_pause_test_token_12345"},
		nil,
	)
	if err != nil {
		t.Fatalf("ConfigureProvider: %v", err)
	}
	oldID := cfgRes.Binding.ID
	oldCode := cfgRes.PairingCode

	// Pause while unclaimed -> challenge must be cleared.
	paused, err := svc.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "telegram", false)
	if err != nil {
		t.Fatalf("SetEnabled(false): %v", err)
	}
	if paused.Enabled || paused.PairingActive || paused.PairingExpiresAt != nil {
		t.Fatalf("paused unclaimed binding must clear pairing challenge, got %+v", paused)
	}

	// Re-enable -> rotates binding ID and does NOT keep stale old-salt hash.
	resumed, err := svc.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "telegram", true)
	if err != nil {
		t.Fatalf("SetEnabled(true): %v", err)
	}
	if resumed.ID == oldID {
		t.Fatalf("expected binding ID rotation on re-enable, still %q", resumed.ID)
	}
	if resumed.PairingActive || resumed.PairingExpiresAt != nil || resumed.PairingLocked {
		t.Fatalf("re-enabled unclaimed binding must require fresh pairing code, got %+v", resumed)
	}

	// Submitting the old code returns no_challenge (never misleading invalid_code or lockout).
	claim, err := svc.ClaimPairingCode(context.Background(), resumed.ID, ClaimInput{
		SenderExternalID: "777001",
		Code:             oldCode,
	})
	if err != nil || claim.Claimed || claim.Reason != "no_challenge" {
		t.Fatalf("claim after pause/resume = %+v, %v; want reason=no_challenge", claim, err)
	}

	// Refreshing issues a fresh valid code under the new binding ID that claims cleanly.
	refreshed, err := svc.RefreshPairingCode(context.Background(), "ten_1", "acc_1", "act_1", "telegram")
	if err != nil {
		t.Fatalf("RefreshPairingCode: %v", err)
	}
	okClaim, err := svc.ClaimPairingCode(context.Background(), refreshed.Binding.ID, ClaimInput{
		SenderExternalID: "777001",
		Code:             refreshed.PairingCode,
	})
	if err != nil || !okClaim.Claimed || okClaim.RemoteUserID != "777001" {
		t.Fatalf("fresh claim after refresh = %+v, %v; want claimed", okClaim, err)
	}
}

func TestBotSwapReusingRoomNamespacesInboundIdempotencyKeyByBotID(t *testing.T) {
	now := time.Date(2026, 12, 15, 13, 0, 0, 0, time.UTC)
	fs := newFakeStore()
	fs.channelRooms["ten_1:act_1:telegram"] = store.GetChannelRoomForActorRow{
		RoomID:       "room_channel_telegram",
		AgentActorID: pgtype.Text{String: "act_am", Valid: true},
	}
	fc := &fakeCollab{latest: 1, txStore: fs}
	fn := &fakeNode{
		testResult: NodeTestResult{OK: true, BotID: "111000", BotUsername: "bot_one"},
	}
	svc := New(fs, fc, &fakeDecisions{txStore: fs}, testSecretBox(t), fn, nil)
	svc.now = func() time.Time { return now }

	// Configure Bot 1, claim owner, ingest message_id "1".
	cfg1, err := svc.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "111000:AAH_bot_one_secret_123456"}, nil)
	if err != nil {
		t.Fatalf("ConfigureProvider bot1: %v", err)
	}
	if _, err := svc.ClaimPairingCode(context.Background(), cfg1.Binding.ID, ClaimInput{
		SenderExternalID: "777001", Code: cfg1.PairingCode,
	}); err != nil {
		t.Fatalf("claim bot1: %v", err)
	}
	if _, err := svc.IngestInbound(context.Background(), cfg1.Binding.ID, InboundInput{
		ExternalID: "1", SenderExternalID: "777001", Text: "from bot one",
	}); err != nil {
		t.Fatalf("ingest bot1: %v", err)
	}

	// Swap to Bot 2 reusing the same Channel Room and receiving message_id "1".
	fn.testResult = NodeTestResult{OK: true, BotID: "222000", BotUsername: "bot_two"}
	cfg2, err := svc.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "222000:AAH_bot_two_secret_123456"}, nil)
	if err != nil {
		t.Fatalf("ConfigureProvider bot2: %v", err)
	}
	if _, err := svc.ClaimPairingCode(context.Background(), cfg2.Binding.ID, ClaimInput{
		SenderExternalID: "777001", Code: cfg2.PairingCode,
	}); err != nil {
		t.Fatalf("claim bot2: %v", err)
	}
	if _, err := svc.IngestInbound(context.Background(), cfg2.Binding.ID, InboundInput{
		ExternalID: "1", SenderExternalID: "777001", Text: "from bot two",
	}); err != nil {
		t.Fatalf("ingest bot2: %v", err)
	}

	if len(fc.keys) != 2 {
		t.Fatalf("expected 2 idempotency keys, got %v", fc.keys)
	}
	if fc.keys[0] == fc.keys[1] {
		t.Fatalf("bot swap collided on idempotency key: %q", fc.keys[0])
	}
	if fc.keys[0] != "im:telegram:111000:1" || fc.keys[1] != "im:telegram:222000:1" {
		t.Fatalf("unexpected bot-scoped keys: %v", fc.keys)
	}
}

func TestExclusiveActiveBotOwnershipAcrossTenantsAndAccounts(t *testing.T) {
	fs := newFakeStore()
	fn := &fakeNode{
		testResult: NodeTestResult{OK: true, BotID: "999888", BotUsername: "shared_bot"},
	}
	svc := New(fs, &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), fn, nil)

	// Tenant 1 / Actor 1 binds bot 999888.
	if _, err := svc.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "999888:AAH_shared_secret_123456"}, nil); err != nil {
		t.Fatalf("tenant 1 configure: %v", err)
	}

	// Tenant 2 / Actor 2 trying to bind the same bot MUST fail with ErrBotAlreadyBound.
	if _, err := svc.ConfigureProvider(context.Background(), "ten_2", "acc_2", "act_2", "telegram",
		map[string]any{"bot_token": "999888:AAH_shared_secret_123456"}, nil); !errors.Is(err, ErrBotAlreadyBound) {
		t.Fatalf("expected ErrBotAlreadyBound for tenant 2, got %v", err)
	}

	// Same actor re-configuring their own bot MUST succeed.
	if _, err := svc.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "999888:AAH_shared_secret_123456"}, nil); err != nil {
		t.Fatalf("same actor re-configure should succeed, got %v", err)
	}

	// Pause tenant 1 -> tenant 2 can now bind the bot.
	if _, err := svc.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "telegram", false); err != nil {
		t.Fatalf("pause tenant 1: %v", err)
	}
	if _, err := svc.ConfigureProvider(context.Background(), "ten_2", "acc_2", "act_2", "telegram",
		map[string]any{"bot_token": "999888:AAH_shared_secret_123456"}, nil); err != nil {
		t.Fatalf("tenant 2 configure after tenant 1 paused: %v", err)
	}

	// Tenant 1 attempting to re-enable while tenant 2 owns the bot MUST fail with ErrBotAlreadyBound.
	if _, err := svc.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "telegram", true); !errors.Is(err, ErrBotAlreadyBound) {
		t.Fatalf("expected ErrBotAlreadyBound when tenant 1 re-enables active bot, got %v", err)
	}
}

func TestTransactionalBindingGuardBlocksTOCTOURebindDuringInboundAndDecide(t *testing.T) {
	now := time.Date(2026, 12, 15, 14, 0, 0, 0, time.UTC)
	fs := newFakeStore()
	fs.channelRooms["ten_1:act_1:telegram"] = store.GetChannelRoomForActorRow{
		RoomID:       "room_channel_telegram",
		AgentActorID: pgtype.Text{String: "act_am", Valid: true},
	}
	fs.decisions["dec_1"] = store.GetIMChannelDecisionStateRow{
		RoomID: "room_channel_telegram",
		Status: "pending",
		Open:   true,
	}
	fc := &fakeCollab{latest: 1, txStore: fs}
	fd := &fakeDecisions{txStore: fs}
	fn := &fakeNode{
		testResult: NodeTestResult{OK: true, BotID: "333444", BotUsername: "race_bot"},
	}
	svc := New(fs, fc, fd, testSecretBox(t), fn, nil)
	svc.now = func() time.Time { return now }

	cfgRes, err := svc.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "333444:AAH_race_secret_1234567"}, nil)
	if err != nil {
		t.Fatalf("ConfigureProvider: %v", err)
	}
	if _, err := svc.ClaimPairingCode(context.Background(), cfgRes.Binding.ID, ClaimInput{
		SenderExternalID: "owner_old", Code: cfgRes.PairingCode,
	}); err != nil {
		t.Fatalf("claim: %v", err)
	}

	// Simulate TOCTOU race: right before CreateMessage's tx acquires FOR UPDATE,
	// owner rotates via RefreshPairingCode. Inbound MUST fail and write 0 messages!
	fc.beforeTxGuard = func() {
		_, _ = svc.RefreshPairingCode(context.Background(), "ten_1", "acc_1", "act_1", "telegram")
	}
	if _, err := svc.IngestInbound(context.Background(), cfgRes.Binding.ID, InboundInput{
		ExternalID:       "333444:10:1",
		SenderExternalID: "owner_old",
		Text:             "sneaky late message",
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound when binding rotated before tx lock, got %v", err)
	}
	if len(fc.messages) != 0 {
		t.Fatalf("TOCTOU race must not persist message, got %v", fc.messages)
	}
	fc.beforeTxGuard = nil

	// Re-claim as owner_new, then simulate TOCTOU remote_user_id swap during DecideCard.
	refreshed, err := svc.RefreshPairingCode(context.Background(), "ten_1", "acc_1", "act_1", "telegram")
	if err != nil {
		t.Fatalf("refresh: %v", err)
	}
	if _, err := svc.ClaimPairingCode(context.Background(), refreshed.Binding.ID, ClaimInput{
		SenderExternalID: "owner_new", Code: refreshed.PairingCode,
	}); err != nil {
		t.Fatalf("claim owner_new: %v", err)
	}

	fd.beforeTxGuard = func() {
		// Simulate binding owner changed in DB right before DecideDecision acquires FOR UPDATE.
		row := fs.bindings[refreshed.Binding.ID]
		row.ConfigJson = []byte(`{"bot_id":"333444","remote_user_id":"owner_other"}`)
		fs.bindings[refreshed.Binding.ID] = row
	}
	if err := svc.DecideCard(context.Background(), refreshed.Binding.ID, "dec_1", "owner_new", typedcard.DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "approve",
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden when remote_user_id swapped before decision tx lock, got %v", err)
	}
	if fd.lastID != "" {
		t.Fatalf("TOCTOU race must not apply decision, got lastID=%q", fd.lastID)
	}
}

func TestDecideCardRejectsEmptySenderForAllProviders(t *testing.T) {
	fs := newFakeStore()
	fs.channelRooms["ten_1:act_1:telegram"] = store.GetChannelRoomForActorRow{
		RoomID:       "room_channel_telegram",
		AgentActorID: pgtype.Text{String: "act_am", Valid: true},
	}
	fs.channelRooms["ten_1:act_1:wechat"] = store.GetChannelRoomForActorRow{
		RoomID:       "room_channel_wechat",
		AgentActorID: pgtype.Text{String: "act_am", Valid: true},
	}
	fs.decisions["dec_tg"] = store.GetIMChannelDecisionStateRow{
		RoomID: "room_channel_telegram",
		Status: "pending",
		Open:   true,
	}
	fs.decisions["dec_wx"] = store.GetIMChannelDecisionStateRow{
		RoomID: "room_channel_wechat",
		Status: "pending",
		Open:   true,
	}
	fs.bindings["imc_tg_bound"] = store.ImChannelBinding{
		ID:           "imc_tg_bound",
		TenantID:     "ten_1",
		AccountID:    "acc_1",
		HumanActorID: "act_1",
		Provider:     "telegram",
		Enabled:      true,
		ConfigJson:   []byte(`{"bot_id":"123","remote_user_id":"777001"}`),
	}
	fs.bindings["imc_wx_bound"] = store.ImChannelBinding{
		ID:           "imc_wx_bound",
		TenantID:     "ten_1",
		AccountID:    "acc_1",
		HumanActorID: "act_1",
		Provider:     "wechat",
		Enabled:      true,
		ConfigJson:   []byte(`{"remote_user_id":"owner@im.wechat"}`),
	}
	fs.bindings["imc_wx_unbound"] = store.ImChannelBinding{
		ID:           "imc_wx_unbound",
		TenantID:     "ten_1",
		AccountID:    "acc_1",
		HumanActorID: "act_1",
		Provider:     "wechat",
		Enabled:      true,
		ConfigJson:   []byte(`{}`),
	}

	fd := &fakeDecisions{txStore: fs}
	svc := New(fs, &fakeCollab{txStore: fs}, fd, testSecretBox(t), &fakeNode{}, nil)

	for _, tc := range []struct {
		name       string
		bindingID  string
		decisionID string
		sender     string
	}{
		{name: "telegram_empty_sender", bindingID: "imc_tg_bound", decisionID: "dec_tg", sender: ""},
		{name: "telegram_whitespace_sender", bindingID: "imc_tg_bound", decisionID: "dec_tg", sender: "   "},
		{name: "wechat_empty_sender", bindingID: "imc_wx_bound", decisionID: "dec_wx", sender: ""},
		{name: "wechat_unbound_binding", bindingID: "imc_wx_unbound", decisionID: "dec_wx", sender: "owner@im.wechat"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := svc.DecideCard(context.Background(), tc.bindingID, tc.decisionID, tc.sender, typedcard.DecisionAnswerCommand{
				ExpectedVersion: 1,
				Decision:        "approve",
			})
			if !errors.Is(err, ErrForbidden) {
				t.Fatalf("%s: DecideCard error = %v, want ErrForbidden", tc.name, err)
			}
		})
	}
	if fd.lastID != "" {
		t.Fatalf("empty/unbound DecideCard must never invoke decision engine, got lastID=%q", fd.lastID)
	}
}

func TestSyncRevokeOnDisconnectDisableRebindAndCheckBindingActive(t *testing.T) {
	now := time.Date(2026, 12, 15, 15, 0, 0, 0, time.UTC)
	fs := newFakeStore()
	fs.channelRooms["ten_1:act_1:telegram"] = store.GetChannelRoomForActorRow{
		RoomID:       "room_channel_telegram",
		AgentActorID: pgtype.Text{String: "act_am", Valid: true},
	}
	var revokeCompletedBeforeReturn atomic.Bool
	fn := &fakeNode{
		testResult: NodeTestResult{OK: true, BotID: "555666", BotUsername: "sync_revoke_bot"},
		revokeHook: func(_ context.Context, _ string, _ string) error {
			time.Sleep(15 * time.Millisecond)
			revokeCompletedBeforeReturn.Store(true)
			return nil
		},
	}
	svc := New(fs, &fakeCollab{latest: 3}, &fakeDecisions{}, testSecretBox(t), fn, nil)
	svc.now = func() time.Time { return now }

	// 1. Initial configure creates binding1.
	cfg1, err := svc.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "555666:AAH_sync_revoke_secret_1"}, nil)
	if err != nil {
		t.Fatalf("ConfigureProvider 1: %v", err)
	}
	epoch1, err := svc.CheckBindingActive(context.Background(), cfg1.Binding.ID)
	if err != nil || epoch1 < 1 {
		t.Fatalf("CheckBindingActive(cfg1) = %d, %v", epoch1, err)
	}

	// 2. RefreshPairingCode synchronously revokes cfg1 before returning.
	revokeCompletedBeforeReturn.Store(false)
	refreshed, err := svc.RefreshPairingCode(context.Background(), "ten_1", "acc_1", "act_1", "telegram")
	if err != nil {
		t.Fatalf("RefreshPairingCode: %v", err)
	}
	if !revokeCompletedBeforeReturn.Load() {
		t.Fatal("RefreshPairingCode returned before synchronous RevokeBinding completed")
	}
	if _, err := svc.CheckBindingActive(context.Background(), cfg1.Binding.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("CheckBindingActive(old cfg1) = %v, want ErrNotFound", err)
	}
	epoch2, err := svc.CheckBindingActive(context.Background(), refreshed.Binding.ID)
	if err != nil || epoch2 <= epoch1 {
		t.Fatalf("expected strictly advancing epoch after refresh: epoch1=%d epoch2=%d err=%v", epoch1, epoch2, err)
	}

	// 3. Reconfigure synchronously revokes refreshed binding ID.
	revokeCompletedBeforeReturn.Store(false)
	cfg2, err := svc.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "555666:AAH_sync_revoke_secret_2"}, nil)
	if err != nil {
		t.Fatalf("ConfigureProvider 2: %v", err)
	}
	if !revokeCompletedBeforeReturn.Load() {
		t.Fatal("ConfigureProvider returned before synchronous RevokeBinding completed")
	}
	if _, err := svc.CheckBindingActive(context.Background(), refreshed.Binding.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("CheckBindingActive(old refreshed) = %v, want ErrNotFound", err)
	}

	// 4. SetEnabled(false) must NOT return fake success when Node revoke fails:
	// it returns ErrRevokeSyncPending (wrapping ErrNodeServicesError) while DB is
	// irreversibly disabled and TeamHub locally fences the old binding ID.
	revokeCompletedBeforeReturn.Store(false)
	var asyncRevokeCalls atomic.Int32
	fn.mu.Lock()
	fn.revokeHook = func(_ context.Context, _ string, _ string) error {
		n := asyncRevokeCalls.Add(1)
		revokeCompletedBeforeReturn.Store(true)
		if n == 1 {
			return errors.New("node temporarily unreachable")
		}
		return nil
	}
	fn.mu.Unlock()
	pausedBinding, err := svc.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "telegram", false)
	if !errors.Is(err, ErrRevokeSyncPending) || !errors.Is(err, ErrNodeServicesError) {
		t.Fatalf("SetEnabled(false) error = %v, want ErrRevokeSyncPending/ErrNodeServicesError", err)
	}
	if pausedBinding.Enabled {
		t.Fatal("SetEnabled(false) must still persist disabled state irreversibly in DB")
	}
	if !revokeCompletedBeforeReturn.Load() {
		t.Fatal("SetEnabled(false) returned before attempting synchronous RevokeBinding")
	}
	if _, err := svc.CheckBindingActive(context.Background(), cfg2.Binding.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("CheckBindingActive(disabled cfg2) = %v, want ErrNotFound", err)
	}
	if err := svc.ReportStatus(context.Background(), cfg2.Binding.ID, StatusUpdate{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("ReportStatus(revoked cfg2) = %v, want ErrNotFound", err)
	}

	// 5. Re-enable creates cfg3, then Disconnect fails loudly with ErrRevokeSyncPending
	// when Node revoke fails while irreversibly deleting the DB binding row.
	fn.mu.Lock()
	fn.revokeHook = func(_ context.Context, _ string, _ string) error {
		revokeCompletedBeforeReturn.Store(true)
		return nil
	}
	fn.mu.Unlock()
	resumed, err := svc.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "telegram", true)
	if err != nil {
		t.Fatalf("SetEnabled(true): %v", err)
	}
	revokeCompletedBeforeReturn.Store(false)
	fn.mu.Lock()
	fn.revokeHook = func(_ context.Context, _ string, _ string) error {
		revokeCompletedBeforeReturn.Store(true)
		return errors.New("node unreachable on disconnect")
	}
	fn.mu.Unlock()
	if err := svc.Disconnect(context.Background(), "ten_1", "act_1", "telegram"); !errors.Is(err, ErrRevokeSyncPending) {
		t.Fatalf("Disconnect error = %v, want ErrRevokeSyncPending", err)
	}
	if !revokeCompletedBeforeReturn.Load() {
		t.Fatal("Disconnect returned before attempting synchronous RevokeBinding")
	}
	if _, err := svc.CheckBindingActive(context.Background(), resumed.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("CheckBindingActive(disconnected resumed) = %v, want ErrNotFound", err)
	}
	if _, exists := fs.bindings[resumed.ID]; exists {
		t.Fatalf("Disconnect must irreversibly remove DB row %q even when Node revoke is pending", resumed.ID)
	}

	// Each Service boot generates a distinct non-empty InstanceID for restart epoch resync.
	svc2 := New(fs, &fakeCollab{latest: 3}, &fakeDecisions{}, testSecretBox(t), fn, nil)
	if svc.InstanceID() == "" || svc2.InstanceID() == "" || svc.InstanceID() == svc2.InstanceID() {
		t.Fatalf("expected distinct non-empty service InstanceIDs, got %q vs %q", svc.InstanceID(), svc2.InstanceID())
	}

	revokes := fn.revokeSnapshot()
	wantIDs := []string{cfg1.Binding.ID, refreshed.Binding.ID, cfg2.Binding.ID, resumed.ID}
	for _, wantID := range wantIDs {
		found := false
		for _, call := range revokes {
			if call.BindingID == wantID {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("expected synchronous RevokeBinding call for %q, got %+v", wantID, revokes)
		}
	}
}

func TestLegacyFirstInboundOwnerBindStrictlyNarrowedToWeChat(t *testing.T) {
	if !allowsLegacyFirstInboundOwnerBind("wechat") {
		t.Fatal("expected upstream wechat compatibility exception to allow legacy first-inbound owner bind")
	}
	for _, provider := range []string{"telegram", "discord", "slack", "whatsapp", ""} {
		if allowsLegacyFirstInboundOwnerBind(provider) {
			t.Fatalf("provider %q MUST NOT allow ownerless first-inbound auto-bind", provider)
		}
	}

	fs := newFakeStore()
	fs.channelRooms["ten_1:act_1:telegram"] = store.GetChannelRoomForActorRow{
		RoomID:       "room_tg",
		AgentActorID: pgtype.Text{String: "act_am", Valid: true},
	}
	fs.channelRooms["ten_1:act_1:discord"] = store.GetChannelRoomForActorRow{
		RoomID:       "room_discord",
		AgentActorID: pgtype.Text{String: "act_am", Valid: true},
	}
	fs.channelRooms["ten_1:act_1:wechat"] = store.GetChannelRoomForActorRow{
		RoomID:       "room_wx",
		AgentActorID: pgtype.Text{String: "act_am", Valid: true},
	}
	fs.bindings["imc_tg_unbound"] = store.ImChannelBinding{
		ID:           "imc_tg_unbound",
		TenantID:     "ten_1",
		AccountID:    "acc_1",
		HumanActorID: "act_1",
		Provider:     "telegram",
		Enabled:      true,
		ConfigJson:   []byte(`{"bot_id":"111"}`),
	}
	fs.bindings["imc_discord_unbound"] = store.ImChannelBinding{
		ID:           "imc_discord_unbound",
		TenantID:     "ten_1",
		AccountID:    "acc_1",
		HumanActorID: "act_1",
		Provider:     "discord",
		Enabled:      true,
		ConfigJson:   []byte(`{}`),
	}
	fs.bindings["imc_wx_unbound"] = store.ImChannelBinding{
		ID:           "imc_wx_unbound",
		TenantID:     "ten_1",
		AccountID:    "acc_1",
		HumanActorID: "act_1",
		Provider:     "wechat",
		Enabled:      true,
		ConfigJson:   []byte(`{}`),
	}

	fc := &fakeCollab{txStore: fs}
	svc := New(fs, fc, &fakeDecisions{}, testSecretBox(t), &fakeNode{}, nil)

	// Unbound telegram and future multi-channel providers (e.g. discord) MUST be rejected with ErrForbidden.
	for _, bindingID := range []string{"imc_tg_unbound", "imc_discord_unbound"} {
		if _, err := svc.IngestInbound(context.Background(), bindingID, InboundInput{
			ExternalID:        "ext_1",
			SenderExternalID:  "attacker_1",
			Text:              "hi",
			AdapterStatePatch: map[string]any{"remote_user_id": "attacker_1"},
		}); !errors.Is(err, ErrForbidden) {
			t.Fatalf("IngestInbound(%s) = %v, want ErrForbidden", bindingID, err)
		}
		if err := svc.verifyAndMergeInboundInTx(
			context.Background(),
			fs,
			bindingID,
			"acc_1",
			"attacker_1",
			map[string]any{"remote_user_id": "attacker_1"},
		); !errors.Is(err, ErrForbidden) {
			t.Fatalf("verifyAndMergeInboundInTx(%s) = %v, want ErrForbidden", bindingID, err)
		}
	}
	if len(fc.messages) != 0 {
		t.Fatalf("rejected unbound providers must write 0 messages, got %v", fc.messages)
	}

	// buildInboundAdapterStatePatch MUST strip remote_user_id for telegram/future providers even if expected == "".
	for _, provider := range []string{"telegram", "discord"} {
		patchBytes, err := buildInboundAdapterStatePatch(provider, map[string]any{
			"remote_user_id": "attacker_1",
			"update_offset":  42,
		}, "", "attacker_1")
		if err != nil {
			t.Fatalf("buildInboundAdapterStatePatch(%s): %v", provider, err)
		}
		if strings.Contains(string(patchBytes), "remote_user_id") {
			t.Fatalf("provider %s patch must never auto-bind remote_user_id: %s", provider, string(patchBytes))
		}
	}

	// Upstream wechat compatibility exception still pins first inbound sender.
	if _, err := svc.IngestInbound(context.Background(), "imc_wx_unbound", InboundInput{
		ExternalID:       "wx_ext_1",
		SenderExternalID: "owner@im.wechat",
		Text:             "hello",
	}); err != nil {
		t.Fatalf("wechat legacy first-inbound bind failed: %v", err)
	}
	if got := expectedRemoteUserID(fs.bindings["imc_wx_unbound"]); got != "owner@im.wechat" {
		t.Fatalf("wechat remote_user_id = %q, want owner@im.wechat", got)
	}
}

func TestRepeatDisableAndDisconnectReconfirmUnconfirmedRevokeBeforeReturningSuccess(t *testing.T) {
	now := time.Date(2026, 12, 15, 16, 0, 0, 0, time.UTC)
	fs := newFakeStore()
	fs.channelRooms["ten_1:act_1:telegram"] = store.GetChannelRoomForActorRow{
		RoomID:       "room_channel_telegram",
		AgentActorID: pgtype.Text{String: "act_am", Valid: true},
	}

	var failRevoke atomic.Bool
	var revokeCalls atomic.Int32
	fn := &fakeNode{
		testResult: NodeTestResult{OK: true, BotID: "777888", BotUsername: "repeat_revoke_bot"},
		revokeHook: func(_ context.Context, _ string, _ string) error {
			revokeCalls.Add(1)
			if failRevoke.Load() {
				return errors.New("node services temporarily unreachable")
			}
			return nil
		},
	}
	box := testSecretBox(t)
	svc := New(fs, &fakeCollab{latest: 1}, &fakeDecisions{}, box, fn, nil)
	svc.now = func() time.Time { return now }

	cfg, err := svc.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "777888:AAH_repeat_revoke_secret"}, nil)
	if err != nil {
		t.Fatalf("ConfigureProvider: %v", err)
	}

	// 1. First SetEnabled(false) fails synchronous Node revoke -> 503 ErrRevokeSyncPending while DB is disabled.
	failRevoke.Store(true)
	firstDisable, err := svc.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "telegram", false)
	if !errors.Is(err, ErrRevokeSyncPending) {
		t.Fatalf("first SetEnabled(false) error = %v, want ErrRevokeSyncPending", err)
	}
	if firstDisable.Enabled {
		t.Fatal("first SetEnabled(false) must persist enabled=false in DB")
	}

	// 2. Repeated SetEnabled(false) on the same Service while Node revoke still fails MUST NOT early-return fake 200.
	callsBeforeSecond := revokeCalls.Load()
	if _, err := svc.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "telegram", false); !errors.Is(err, ErrRevokeSyncPending) {
		t.Fatalf("second SetEnabled(false) error = %v, want ErrRevokeSyncPending", err)
	}
	if revokeCalls.Load() <= callsBeforeSecond {
		t.Fatal("second SetEnabled(false) must re-attempt synchronous RevokeBinding")
	}

	// 3. Even a fresh Service instance (TeamHub restart / second replica) retrying SetEnabled(false) on
	// an already-disabled row MUST still confirm Node revocation and return 503 while failing!
	svcReplica := New(fs, &fakeCollab{latest: 1}, &fakeDecisions{}, box, fn, nil)
	svcReplica.now = func() time.Time { return now }
	callsBeforeReplica := revokeCalls.Load()
	if _, err := svcReplica.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "telegram", false); !errors.Is(err, ErrRevokeSyncPending) {
		t.Fatalf("replica SetEnabled(false) error = %v, want ErrRevokeSyncPending", err)
	}
	if revokeCalls.Load() <= callsBeforeReplica {
		t.Fatal("replica SetEnabled(false) must re-attempt synchronous RevokeBinding")
	}

	// 4. Once Node Services recovers, repeating SetEnabled(false) confirms revocation and returns 200!
	failRevoke.Store(false)
	confirmedDisable, err := svc.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "telegram", false)
	if err != nil {
		t.Fatalf("confirmed SetEnabled(false) error = %v, want nil", err)
	}
	if confirmedDisable.Enabled || confirmedDisable.ID != cfg.Binding.ID {
		t.Fatalf("unexpected confirmed disable binding: %+v", confirmedDisable)
	}

	// 5. Re-enable -> Disconnect fails revoke (503) -> retry Disconnect still returns 503 while failing ->
	// succeeds only once revoke is confirmed -> third Disconnect returns ErrNotFound.
	resumed, err := svc.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "telegram", true)
	if err != nil {
		t.Fatalf("SetEnabled(true): %v", err)
	}
	failRevoke.Store(true)
	if err := svc.Disconnect(context.Background(), "ten_1", "act_1", "telegram"); !errors.Is(err, ErrRevokeSyncPending) {
		t.Fatalf("first Disconnect error = %v, want ErrRevokeSyncPending", err)
	}
	if err := svc.Disconnect(context.Background(), "ten_1", "act_1", "telegram"); !errors.Is(err, ErrRevokeSyncPending) {
		t.Fatalf("retry Disconnect while failing error = %v, want ErrRevokeSyncPending", err)
	}
	failRevoke.Store(false)
	if err := svc.Disconnect(context.Background(), "ten_1", "act_1", "telegram"); err != nil {
		t.Fatalf("confirmed retry Disconnect error = %v, want nil", err)
	}
	if err := svc.Disconnect(context.Background(), "ten_1", "act_1", "telegram"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("post-confirmed Disconnect error = %v, want ErrNotFound", err)
	}

	// Verify both original and rotated binding IDs were explicitly revoked.
	revokes := fn.revokeSnapshot()
	for _, wantID := range []string{cfg.Binding.ID, resumed.ID} {
		found := false
		for _, call := range revokes {
			if call.BindingID == wantID {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("expected RevokeBinding call for %q, got %+v", wantID, revokes)
		}
	}
}

func TestDisconnectPersistsPendingRevokeAcrossServiceRestartAndReconfigure(t *testing.T) {
	now := time.Date(2026, 12, 15, 11, 30, 0, 0, time.UTC)
	fs := newFakeStore()
	fs.channelRooms["ten_1:act_1:telegram"] = store.GetChannelRoomForActorRow{
		RoomID:       "room_channel_telegram",
		AgentActorID: pgtype.Text{String: "act_am", Valid: true},
	}
	box := testSecretBox(t)

	// Instance 1 configures binding and attempts Disconnect while Node Services fails revoke.
	node1 := &fakeNode{
		testResult: NodeTestResult{OK: true, BotID: "888999", BotUsername: "durable_revoke_bot"},
		revokeHook: func(_ context.Context, _ string, _ string) error {
			return errors.New("node services unreachable")
		},
	}
	svc1 := New(fs, &fakeCollab{latest: 1}, &fakeDecisions{}, box, node1, nil)
	svc1.now = func() time.Time { return now }

	cfg, err := svc1.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "888999:AAH_durable_revoke_secret"}, nil)
	if err != nil {
		t.Fatalf("ConfigureProvider: %v", err)
	}
	oldBindingID := cfg.Binding.ID

	if err := svc1.Disconnect(context.Background(), "ten_1", "act_1", "telegram"); !errors.Is(err, ErrRevokeSyncPending) {
		t.Fatalf("first Disconnect error = %v, want ErrRevokeSyncPending", err)
	}
	// Binding row was atomically deleted and pending revoke persisted in the same transaction.
	fs.mu.Lock()
	_, bindingStillExists := fs.bindings[oldBindingID]
	pendingRow, pendingExists := fs.pendingRevokes[oldBindingID]
	fs.mu.Unlock()
	if bindingStillExists {
		t.Fatal("expected binding row to be deleted on Disconnect")
	}
	if !pendingExists || pendingRow.BindingID != oldBindingID || pendingRow.Provider != "telegram" {
		t.Fatalf("expected persisted pending revoke for %q, got exists=%v row=%+v", oldBindingID, pendingExists, pendingRow)
	}

	// Simulate TeamHub restart / second replica: brand-new Service instance with empty in-memory maps!
	var node2Fail atomic.Bool
	node2Fail.Store(true)
	node2 := &fakeNode{
		testResult: NodeTestResult{OK: true, BotID: "888999", BotUsername: "durable_revoke_bot"},
		revokeHook: func(_ context.Context, _ string, _ string) error {
			if node2Fail.Load() {
				return errors.New("node services still unreachable")
			}
			return nil
		},
	}
	svcRestarted := New(fs, &fakeCollab{latest: 1}, &fakeDecisions{}, box, node2, nil)
	svcRestarted.now = func() time.Time { return now.Add(time.Minute) }

	// Retry Disconnect on brand-new Service while Node still fails -> MUST return 503 ErrRevokeSyncPending (NEVER 404!).
	if err := svcRestarted.Disconnect(context.Background(), "ten_1", "act_1", "telegram"); !errors.Is(err, ErrRevokeSyncPending) {
		t.Fatalf("restarted Disconnect while failing error = %v, want ErrRevokeSyncPending", err)
	}
	if got := node2.revokeSnapshot(); len(got) == 0 || got[0].BindingID != oldBindingID {
		t.Fatalf("expected restarted Service to revoke %q, got %+v", oldBindingID, got)
	}

	// Reconfiguring while oldBindingID revoke still fails must also refuse to silently drop the residual revoke.
	if _, err := svcRestarted.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "888999:AAH_durable_revoke_secret"}, nil); !errors.Is(err, ErrRevokeSyncPending) {
		t.Fatalf("ConfigureProvider with failing residual revoke error = %v, want ErrRevokeSyncPending", err)
	}

	// Once Node recovers, retrying Disconnect on another brand-new Service confirms oldBindingID,
	// deletes the durable pending-revoke row, and returns nil (2xx).
	node3 := &fakeNode{
		testResult: NodeTestResult{OK: true, BotID: "888999", BotUsername: "durable_revoke_bot"},
	}
	svcReplica3 := New(fs, &fakeCollab{latest: 1}, &fakeDecisions{}, box, node3, nil)
	svcReplica3.now = func() time.Time { return now.Add(2 * time.Minute) }

	if err := svcReplica3.Disconnect(context.Background(), "ten_1", "act_1", "telegram"); err != nil {
		t.Fatalf("confirmed restarted Disconnect error = %v, want nil", err)
	}
	if got := node3.revokeSnapshot(); len(got) != 1 || got[0].BindingID != oldBindingID {
		t.Fatalf("expected replica3 to confirm revoke for %q, got %+v", oldBindingID, got)
	}
	fs.mu.Lock()
	remainingPending := len(fs.pendingRevokes)
	fs.mu.Unlock()
	if remainingPending != 0 {
		t.Fatalf("expected pending revokes to be empty after confirmation, got %d", remainingPending)
	}

	// Only after both binding row and durable pending revoke are gone does Disconnect return ErrNotFound (404).
	if err := svcReplica3.Disconnect(context.Background(), "ten_1", "act_1", "telegram"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Disconnect after full confirmation error = %v, want ErrNotFound", err)
	}

	// Verify reconfiguring cleans up a residual pending revoke once Node succeeds and isolates the new binding_id.
	cfg2, err := svcReplica3.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "888999:AAH_durable_revoke_secret"}, nil)
	if err != nil {
		t.Fatalf("reconfigure after clean disconnect: %v", err)
	}
	if cfg2.Binding.ID == oldBindingID {
		t.Fatalf("expected fresh rotated binding ID, got same %q", oldBindingID)
	}
}

func TestReportStatusCASRejectsStaleQ1RegressionAndProtectsQ2AndRef(t *testing.T) {
	now := time.Date(2026, 12, 15, 11, 35, 0, 0, time.UTC)
	fs := newFakeStore()
	fs.channelRooms["ten_1:act_1:telegram"] = store.GetChannelRoomForActorRow{
		RoomID:       "room_channel_telegram",
		AgentActorID: pgtype.Text{String: "act_am", Valid: true},
	}
	fn := &fakeNode{
		testResult: NodeTestResult{OK: true, BotID: "555666", BotUsername: "cas_guard_bot"},
	}
	box := testSecretBox(t)
	svc := New(fs, &fakeCollab{latest: 0}, &fakeDecisions{}, box, fn, nil)
	svc.now = func() time.Time { return now }

	cfg, err := svc.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "555666:AAH_cas_guard_secret"}, nil)
	if err != nil {
		t.Fatalf("ConfigureProvider: %v", err)
	}
	bindingID := cfg.Binding.ID
	roomID := "room_channel_telegram"
	seq1 := int64(1)

	// 1. Q2 commits first (currentIndex=1, stepIndex=1, messageId=701).
	q2Card := map[string]any{
		"kind":             "question",
		"decisionId":       "dec_cas_wizard",
		"version":          1,
		"currentIndex":     1,
		"cardStateVersion": 2,
		"title":            "Release Config",
		"questions":        []any{},
		"answers":          map[string]any{"q1": "staging"},
	}
	q2Ref := map[string]any{
		"tag":                "tag_cas",
		"decisionId":         "dec_cas_wizard",
		"kind":               "question",
		"version":            1,
		"stepIndex":          1,
		"cardStateVersion":   2,
		"messageId":          701,
		"selectedCheckboxes": []any{},
	}
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		PendingCard:       q2Card,
		AdapterStatePatch: map[string]any{"active_card_ref": q2Ref},
		TouchInbound:      true,
	}); err != nil {
		t.Fatalf("commit Q2: %v", err)
	}

	// 2. Delayed in-flight Q1 DB update arrives AFTER Q2 committed -> MUST be rejected with ErrStaleCardState / ErrConflict!
	q1Card := map[string]any{
		"kind":             "question",
		"decisionId":       "dec_cas_wizard",
		"version":          1,
		"currentIndex":     0,
		"cardStateVersion": 1,
		"title":            "Release Config",
		"questions":        []any{},
		"answers":          map[string]any{},
	}
	q1Ref := map[string]any{
		"tag":                "tag_cas",
		"decisionId":         "dec_cas_wizard",
		"kind":               "question",
		"version":            1,
		"stepIndex":          0,
		"cardStateVersion":   1,
		"messageId":          700,
		"selectedCheckboxes": []any{},
	}
	err = svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:    &roomID,
		OutboundRoomSeq:   &seq1,
		PendingCard:       q1Card,
		AdapterStatePatch: map[string]any{"active_card_ref": q1Ref},
		TouchOutbound:     true,
	})
	if !errors.Is(err, ErrStaleCardState) || !errors.Is(err, ErrConflict) {
		t.Fatalf("delayed Q1 write error = %v, want ErrStaleCardState / ErrConflict", err)
	}

	// 3. Delayed Q1 active_card_ref-only update (without pending_card) must also be rejected with ErrConflict.
	err = svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		AdapterStatePatch: map[string]any{"active_card_ref": q1Ref},
	})
	if !errors.Is(err, ErrStaleCardState) || !errors.Is(err, ErrConflict) {
		t.Fatalf("delayed Q1 ref-only write error = %v, want ErrStaleCardState / ErrConflict", err)
	}

	// 4. Same-step regressive cardStateVersion (1 < 2) must also be rejected with ErrConflict.
	q2StaleVersion := map[string]any{
		"kind":             "question",
		"decisionId":       "dec_cas_wizard",
		"version":          1,
		"currentIndex":     1,
		"cardStateVersion": 1,
		"title":            "Release Config",
		"questions":        []any{},
		"answers":          map[string]any{"q1": "staging"},
	}
	err = svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		PendingCard: q2StaleVersion,
	})
	if !errors.Is(err, ErrStaleCardState) || !errors.Is(err, ErrConflict) {
		t.Fatalf("regressive cardStateVersion write error = %v, want ErrStaleCardState / ErrConflict", err)
	}

	// Verify DB still preserves Q2 (currentIndex=1) and Q2's active_card_ref (stepIndex=1, messageId=701).
	row, getErr := fs.GetIMChannelBindingByID(context.Background(), bindingID)
	if getErr != nil {
		t.Fatalf("GetIMChannelBindingByID: %v", getErr)
	}
	persistedCard := decodeObjectJSON(row.PendingCardJson)
	if gotIdx, ok := parseJSONNonNegInt(persistedCard, "currentIndex"); !ok || gotIdx != 1 {
		t.Fatalf("persisted pending_card currentIndex = %v (ok=%v), want 1; card=%+v", gotIdx, ok, persistedCard)
	}
	persistedState := decodeObjectJSON(row.AdapterStateJson)
	persistedRef, _ := persistedState["active_card_ref"].(map[string]any)
	if gotStep, ok := parseJSONNonNegInt(persistedRef, "stepIndex"); !ok || gotStep != 1 {
		t.Fatalf("persisted active_card_ref stepIndex = %v (ok=%v), want 1; ref=%+v", gotStep, ok, persistedRef)
	}
	if gotMsg, ok := parseJSONNonNegInt(persistedRef, "messageId"); !ok || gotMsg != 701 {
		t.Fatalf("persisted active_card_ref messageId = %v (ok=%v), want 701; ref=%+v", gotMsg, ok, persistedRef)
	}

	// 5. Once decision is closed in TeamHub, delayed Q1 write must NEVER resurrect it.
	fs.decisions["dec_cas_wizard"] = store.GetIMChannelDecisionStateRow{
		RoomID: roomID,
		Status: "approved",
		Open:   false,
	}
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		ClearPendingCard: true,
		AdapterStatePatch: map[string]any{
			"active_card_ref": nil,
		},
	}); err != nil {
		t.Fatalf("clear closed card: %v", err)
	}
	err = svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		PendingCard:       q1Card,
		AdapterStatePatch: map[string]any{"active_card_ref": q1Ref},
	})
	if !errors.Is(err, ErrStaleCardState) || !errors.Is(err, ErrConflict) {
		t.Fatalf("resurrect closed decision error = %v, want ErrStaleCardState / ErrConflict", err)
	}
	rowAfterClose, _ := fs.GetIMChannelBindingByID(context.Background(), bindingID)
	if len(rowAfterClose.PendingCardJson) != 0 {
		t.Fatalf("expected closed decision pending_card_json to remain empty, got %s", string(rowAfterClose.PendingCardJson))
	}
}
