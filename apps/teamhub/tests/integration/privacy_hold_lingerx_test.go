package integration_test

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/trustnet"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestPrivacyHoldMembershipAtCommit(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	seedPeerHumanActor(t, env.pool)
	room := createPrivateRoom(t, env, alice, "Travel", "privacy-room-0001")
	path := "/v0/rooms/" + room
	roster := func() []map[string]any {
		t.Helper()
		status, _, data := env.request(alice, http.MethodGet, path+"/members", nil, "")
		if status != http.StatusOK {
			t.Fatal(status)
		}
		var page httpapi.RoomMemberPage
		decode(t, data, &page)
		result := []map[string]any{}
		for _, member := range page.Items {
			result = append(result, map[string]any{"actor_id": member.Actor.Id, "joined_at": member.JoinedAt})
		}
		return result
	}
	request := humanTextMessage("Review my travel plans")
	request["expected_membership"] = roster()
	send := func(want int) {
		t.Helper()
		status, _, data := env.request(alice, http.MethodPost, path+"/messages", request, "review-message-0001")
		if status != want || (want == http.StatusConflict && !containsJSONText(data, "ROOM_MEMBERS_CHANGED")) {
			t.Fatalf("POST returned %d: %s", status, data)
		}
	}
	add := func() {
		t.Helper()
		if status, _ := putRoomMember(t, env, alice, room, "actor_acme_bob", "member"); status != http.StatusOK {
			t.Fatal(status)
		}
	}
	add()
	send(http.StatusConflict)
	request["expected_membership"] = roster()
	if status, _, _ := env.request(alice, http.MethodDelete, path+"/members/actor_acme_bob", nil, ""); status != http.StatusNoContent {
		t.Fatal(status)
	}
	add()
	send(http.StatusConflict)
	_, _, history := env.request(alice, http.MethodGet, path+"/messages", nil, "")
	if containsJSONText(history, "Review my travel plans") {
		t.Fatal("stale review posted a message")
	}
	request["expected_membership"] = roster()
	send(http.StatusCreated)
}

func TestPrivacyHoldOriginalRoomApproval(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	seedPeerHumanActor(t, env.pool)
	room := createPrivateRoom(t, env, alice, "Travel", "privacy-room-0002")
	ctx := t.Context()
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(key))
	if err != nil {
		t.Fatal(err)
	}
	repo := trustnet.NewPostgresRepository(env.pool)
	svc := trustnet.NewService(repo, box, trustnet.Options{})
	const owner = "account_alice"
	const peer = "account_bob"
	invite, err := svc.CreateInvite(ctx, acmeTenant, owner, trustnet.CreateInviteInput{DisplayName: "Alex"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = svc.RedeemInvite(ctx, acmeTenant, peer, trustnet.RedeemInviteInput{InviteInput: invite.QRURI, LocalDisplayName: "Sam"}); err != nil {
		t.Fatal(err)
	}
	if receipt, ok := svc.ClaimedInviteReceipt(ctx, acmeTenant, peer, invite.QRURI); !ok || receipt.Status != trustnet.PeerStatusPendingRemoteConsent {
		t.Fatal("missing claimant receipt")
	}
	if _, ok := svc.ClaimedInviteReceipt(ctx, acmeTenant, owner, invite.QRURI); ok {
		t.Fatal("returned a different claimant's receipt")
	}
	peers, err := svc.ListPeers(ctx, acmeTenant, owner)
	if err != nil || len(peers) != 1 {
		t.Fatalf("peer setup failed: %v", err)
	}
	p, err := svc.RespondPeerConsent(ctx, acmeTenant, owner, peers[0].ID, "approve", "Sam")
	if err != nil {
		t.Fatal(err)
	}
	payload := trustnet.TaskSyncPayload{CollabItemID: "travel", Title: "Check tickets", Status: "todo", OwnerSide: "shared", Revision: 1}
	propose := func() (trustnet.ExchangeRecord, error) {
		return svc.FromRoom(&room).ProposeTaskSync(ctx, acmeTenant, owner, p.ID, "", payload)
	}
	stage := func() trustnet.ExchangeRecord {
		t.Helper()
		ex, err := propose()
		if err != nil {
			t.Fatal(err)
		}
		return ex
	}
	checkPrivate := func(ex trustnet.ExchangeRecord) {
		t.Helper()
		stored, found, err := repo.GetExchange(ctx, acmeTenant, owner, ex.ID)
		if err != nil || !found || stored.OriginRoomID != room || stored.WireEnvelopeB64 != "" || stored.ApprovedAt != nil {
			t.Fatalf("unexpected disclosure: %v", err)
		}
	}
	ex := stage()
	for _, tc := range []struct {
		tenant, account, digest string
		want                    error
	}{
		{"another-tenant", owner, ex.PayloadSHA256, trustnet.ErrNotFound},
		{acmeTenant, peer, ex.PayloadSHA256, trustnet.ErrNotFound},
		{acmeTenant, owner, "", trustnet.ErrPayloadHashMismatch},
		{acmeTenant, owner, strings.Repeat("0", 64), trustnet.ErrPayloadHashMismatch},
	} {
		if _, err := svc.ApproveExchange(ctx, tc.tenant, tc.account, ex.ID, tc.digest); !errors.Is(err, tc.want) {
			t.Fatalf("approval: %v, want %v", err, tc.want)
		}
		checkPrivate(ex)
	}
	if _, err := svc.RejectExchange(ctx, acmeTenant, owner, ex.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ApproveExchange(ctx, acmeTenant, owner, ex.ID, ex.PayloadSHA256); !errors.Is(err, trustnet.ErrConflict) {
		t.Fatal(err)
	}
	checkPrivate(ex)
	allowed := stage()
	sent, err := svc.ApproveExchange(ctx, acmeTenant, owner, allowed.ID, allowed.PayloadSHA256)
	if err != nil || sent.WireEnvelopeB64 == "" {
		t.Fatalf("approval did not produce sealed envelope: %v", err)
	}
	tampered := stage()
	if _, err := env.pool.Exec(ctx, "UPDATE public.trust_a2a_exchanges SET payload_sha256=$1 WHERE id=$2", strings.Repeat("1", 64), tampered.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ApproveExchange(ctx, acmeTenant, owner, tampered.ID, strings.Repeat("1", 64)); !errors.Is(err, trustnet.ErrPayloadHashMismatch) {
		t.Fatalf("changed payload approved: %v", err)
	}
	checkPrivate(tampered)
	checkBlocked := func(pending trustnet.ExchangeRecord) {
		t.Helper()
		if proposed, err := propose(); !errors.Is(err, trustnet.ErrNotFound) || proposed.ID != "" {
			t.Fatalf("proposal in unavailable Room: %v", err)
		}
		if approved, err := svc.ApproveExchange(ctx, acmeTenant, owner, pending.ID, pending.PayloadSHA256); !errors.Is(err, trustnet.ErrNotFound) || approved.WireEnvelopeB64 != "" {
			t.Fatalf("approval in unavailable Room: %v", err)
		}
		// Also simulate losing access between the service check and the write.
		now := time.Now().UTC()
		claimed, err := repo.ClaimExchangeTransition(ctx, trustnet.ExchangeTransitionInput{
			Reviewed: &pending, ExchangeID: pending.ID, TenantID: acmeTenant, AccountID: owner,
			ExpectedStatus: pending.Status, NextStatus: trustnet.ExchangeStatusApprovedAndSent,
			SetApproved: true, WireEnvelopeB64: "forbidden", Now: now, DecidedAt: now,
		})
		if !errors.Is(err, trustnet.ErrConflict) || claimed.WireEnvelopeB64 != "" {
			t.Fatalf("claim after losing access: %v", err)
		}
		checkPrivate(pending)
	}
	left := stage()
	for _, participation := range []string{"left", "joined"} {
		status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+room+"/participation", map[string]any{"status": participation}, "")
		if status != http.StatusOK {
			t.Fatalf("participation %s: %d %s", participation, status, body)
		}
		if participation == "left" {
			checkBlocked(left)
		}
	}
	ordinary := room
	const agent = "actor_acme_official"
	direct := requestDirectRoom(alice, env.server.URL, agent)
	if direct.err != nil || direct.roomID == "" {
		t.Fatalf("open Direct Room: %v status=%d", direct.err, direct.status)
	}
	room = direct.roomID
	directPending := stage()
	tag, err := env.pool.Exec(ctx, "UPDATE agent_registrations SET status='archived', archived_at=now(), archived_by_actor_id='actor_acme_alice' WHERE actor_id=$1", agent)
	if err != nil || tag.RowsAffected() != 1 {
		t.Fatalf("archive direct peer: %v", err)
	}
	checkBlocked(directPending)
	room = ordinary

	// This context has expired on the database clock, but the reviewer's
	// clock is inside its validity window throughout the approval.
	reviewTime := time.Now().UTC().Add(-48 * time.Hour)
	clocked := trustnet.NewService(repo, box, trustnet.Options{Clock: func() time.Time { return reviewTime }})
	group, err := clocked.CreateGroupContext(ctx, acmeTenant, owner, trustnet.CreateGroupInput{
		Title: "Tickets", Purpose: "Plan travel", MemberPeerIDs: []string{p.ID}, TTLHours: 24,
	})
	if err != nil {
		t.Fatal(err)
	}
	timed, err := clocked.FromRoom(&room).ProposeTaskSync(ctx, acmeTenant, owner, p.ID, group.ID, payload)
	if err != nil {
		t.Fatal(err)
	}
	if sent, err := clocked.ApproveExchange(ctx, acmeTenant, owner, timed.ID, timed.PayloadSHA256); err != nil || sent.WireEnvelopeB64 == "" {
		t.Fatalf("claim with injected time: %v", err)
	}
	revoked := stage()
	archived := stage()
	if status, _, _ := env.request(alice, http.MethodPut, "/v0/rooms/"+room+"/archive", map[string]any{"archived": true}, ""); status != http.StatusOK {
		t.Fatal(status)
	}
	if _, err := svc.ApproveExchange(ctx, acmeTenant, owner, archived.ID, archived.PayloadSHA256); !errors.Is(err, trustnet.ErrNotFound) {
		t.Fatal(err)
	}
	checkPrivate(archived)
	if _, err := svc.RevokePeer(ctx, acmeTenant, owner, p.ID); err != nil {
		t.Fatal(err)
	}
	stored, ok, err := repo.GetExchange(ctx, acmeTenant, owner, revoked.ID)
	if err != nil || !ok || stored.Status == trustnet.ExchangeStatusPendingOwnerApproval {
		t.Fatal("revocation did not withdraw approval")
	}
	checkPrivate(revoked)
}

func TestPrivacyHoldRoomCapabilities(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	room := createPrivateRoom(t, env, alice, "Trip", "privacy-capabilities")
	path := "/v0/rooms/" + room
	for _, op := range []struct {
		method, path string
		input        map[string]any
	}{
		{http.MethodGet, path, nil},
		{http.MethodPatch, path, map[string]any{"name": "Travel"}},
		{http.MethodPut, path + "/archive", map[string]any{"archived": true}},
		{http.MethodPut, path + "/archive", map[string]any{"archived": false}},
		{http.MethodPut, path + "/archive", map[string]any{"archived": false}},
	} {
		status, _, body := env.request(alice, op.method, op.path, op.input, "")
		var detail httpapi.Room
		decode(t, body, &detail)
		if status != http.StatusOK || detail.SupportsMembershipReview == nil || !*detail.SupportsMembershipReview || detail.SupportsChatSharing == nil || !*detail.SupportsChatSharing {
			t.Fatalf("%s %s: %d %s", op.method, op.path, status, body)
		}
	}
	if got := countRows(t, env, `SELECT count(*) FROM room_events WHERE room_id=$1 AND event_type='room.updated'
	  AND payload->'room' @> '{"supports_chat_sharing":true,"supports_membership_review":true}'::jsonb`, room); got != 3 {
		t.Fatalf("updated Room events with capabilities: %d, want 3", got)
	}
}
