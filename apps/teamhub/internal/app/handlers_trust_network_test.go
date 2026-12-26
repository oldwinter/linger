package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/trustnet"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func attachTrustNetworkToHarness(t *testing.T, h *enterpriseTestHarness, airGapped *atomic.Bool) *atomic.Int64 {
	t.Helper()
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x5A}, 32)))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}
	var outboundCount atomic.Int64
	mockCloud := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		outboundCount.Add(1)
		if r.URL.Path == "/v1/peers/hosts/challenge" {
			kp, _ := trustnet.GenerateStaticKeypair()
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"challenge_id":      "pch_test_1",
				"nonce":             base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x42}, 32)),
				"server_public_key": trustnet.EncodePublicKey(kp.Public),
				"expires_at":        time.Now().UTC().Add(2 * time.Minute).Format(time.RFC3339Nano),
			})
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"envelopes":[]}`))
	}))
	t.Cleanup(mockCloud.Close)

	repo := trustnet.NewMemoryRepository()
	h.app.trustNet = trustnet.NewService(repo, box, trustnet.Options{
		CompanionLink: func(_ context.Context, _, _ string) trustnet.CompanionLink {
			if airGapped != nil && airGapped.Load() {
				return trustnet.CompanionLink{AirGapped: true}
			}
			return trustnet.CompanionLink{
				EndpointURL: mockCloud.URL,
				RelayURL:    strings.Replace(mockCloud.URL, "http://", "ws://", 1) + "/v1/connect",
				AuthToken:   "test-peer-relay-token",
				AirGapped:   false,
			}
		},
		Ledger:                       &h.app.activity.ledger,
		Logger:                       h.app.logger,
		AllowPrivateEndpointsForTest: true,
	})
	return &outboundCount
}

func TestTrustNetworkHTTPWorkflowApprovalGateIsolationRevocationAndAirGap(t *testing.T) {
	t.Parallel()
	h := newEnterpriseTestHarness(t, true, false)
	var airGapped atomic.Bool
	outboundCalls := attachTrustNetworkToHarness(t, h, &airGapped)

	h.seedUser("owner", "owner@acme.internal", ent.RoleOwner)
	h.seedUser("alice", "alice@acme.internal", ent.RoleMember)
	h.seedUser("bob", "bob@acme.internal", ent.RoleMember)
	h.seedUser("auditor", "auditor@acme.internal", ent.RoleAuditor)

	base := "/v0/tenants/" + h.tenantID + "/trust-network"

	// 1. Auditor is hard-blocked from personal Trust Network endpoints.
	rec := h.do("auditor", http.MethodGet, base+"/status", nil)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("auditor GET trust status = %d (%s), want 403", rec.Code, rec.Body.String())
	}

	// 2. Alice reads status and generates a one-time invite + QR URI.
	rec = h.do("alice", http.MethodGet, base+"/status", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("alice GET trust status = %d (%s)", rec.Code, rec.Body.String())
	}
	var aliceStatus httpapi.TrustNetworkStatusResponse
	mustDecodeJSON(t, rec.Body.Bytes(), &aliceStatus)
	if aliceStatus.Identity.HostId == "" || !aliceStatus.Identity.RequireOwnerApproval {
		t.Fatalf("unexpected alice status: %+v", aliceStatus)
	}

	rec = h.do("alice", http.MethodPost, base+"/invites", map[string]any{
		"label":       "Project Partner",
		"ttl_minutes": 30,
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("alice POST invite = %d (%s)", rec.Code, rec.Body.String())
	}
	var invite httpapi.TrustInviteRecord
	mustDecodeJSON(t, rec.Body.Bytes(), &invite)
	if invite.InviteCode == nil || invite.QrUri == nil || !strings.HasPrefix(*invite.QrUri, "lingerx://trust-pair") {
		t.Fatalf("expected invite code and lingerx://trust-pair QR URI, got %+v", invite)
	}

	// 3. Bob redeems Alice's QR URI -> creates peer in pending_remote_consent (mutual consent required).
	rec = h.do("bob", http.MethodPost, base+"/invites/redeem", map[string]any{
		"invite_input": *invite.QrUri,
		"display_name": "Alice",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("bob POST redeem = %d (%s)", rec.Code, rec.Body.String())
	}
	var bobPeer httpapi.TrustPeerRecord
	mustDecodeJSON(t, rec.Body.Bytes(), &bobPeer)
	if bobPeer.Status != "pending_remote_consent" {
		t.Fatalf("bob peer status = %s, want pending_remote_consent", bobPeer.Status)
	}

	// Alice sees Bob awaiting explicit local consent and approves -> BOTH peers become active!
	rec = h.do("alice", http.MethodGet, base+"/peers", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("alice GET peers = %d (%s)", rec.Code, rec.Body.String())
	}
	var alicePeers httpapi.TrustPeerListResponse
	mustDecodeJSON(t, rec.Body.Bytes(), &alicePeers)
	if len(alicePeers.Items) != 1 || alicePeers.Items[0].Status != "pending_local_consent" {
		t.Fatalf("expected 1 pending_local_consent peer for alice, got %+v", alicePeers.Items)
	}
	alicePeerID := alicePeers.Items[0].Id

	rec = h.do("alice", http.MethodPost, base+"/peers/"+alicePeerID+"/consent", map[string]any{
		"decision":     "approve",
		"display_name": "Bob",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("alice POST consent = %d (%s)", rec.Code, rec.Body.String())
	}
	var approvedPeer httpapi.TrustPeerRecord
	mustDecodeJSON(t, rec.Body.Bytes(), &approvedPeer)
	if approvedPeer.Status != "active" {
		t.Fatalf("alice peer status = %s, want active", approvedPeer.Status)
	}

	// 4. Calendar schedule negotiation REJECTS any calendar title/details (422 CALENDAR_TITLE_FORBIDDEN).
	slotStart := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	slotEnd := time.Date(2026, 12, 16, 11, 0, 0, 0, time.UTC)
	rec = h.do("alice", http.MethodPost, base+"/exchanges/schedule", map[string]any{
		"peer_id":          alicePeerID,
		"timezone":         "UTC",
		"duration_minutes": 45,
		"title":            "Private doctor consultation",
		"free_slots": []map[string]any{{
			"start_at":   slotStart.Format(time.RFC3339),
			"end_at":     slotEnd.Format(time.RFC3339),
			"preference": "preferred",
		}},
	})
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("schedule with calendar title = %d (%s), want 422", rec.Code, rec.Body.String())
	}

	// 5. Valid title-free schedule stages in pending_owner_approval; wrong SHA256 fails 409; right SHA256 sends E2EE envelope!
	rec = h.do("alice", http.MethodPost, base+"/exchanges/schedule", map[string]any{
		"peer_id":          alicePeerID,
		"timezone":         "UTC",
		"duration_minutes": 45,
		"free_slots": []map[string]any{{
			"start_at":   slotStart.Format(time.RFC3339),
			"end_at":     slotEnd.Format(time.RFC3339),
			"preference": "preferred",
		}},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("valid schedule propose = %d (%s)", rec.Code, rec.Body.String())
	}
	var schedEx httpapi.TrustExchangeRecord
	mustDecodeJSON(t, rec.Body.Bytes(), &schedEx)
	if schedEx.Status != "pending_owner_approval" {
		t.Fatalf("schedule exchange status = %s, want pending_owner_approval", schedEx.Status)
	}

	rec = h.do("alice", http.MethodPost, base+"/exchanges/"+schedEx.Id+"/approve", map[string]any{
		"expected_payload_sha256": strings.Repeat("0", 64),
	})
	if rec.Code != http.StatusConflict {
		t.Fatalf("approve with mismatched hash = %d (%s), want 409", rec.Code, rec.Body.String())
	}

	rec = h.do("alice", http.MethodPost, base+"/exchanges/"+schedEx.Id+"/approve", map[string]any{
		"expected_payload_sha256": schedEx.PayloadSha256,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("approve schedule = %d (%s)", rec.Code, rec.Body.String())
	}
	var sentEx httpapi.TrustExchangeRecord
	mustDecodeJSON(t, rec.Body.Bytes(), &sentEx)
	if sentEx.Status != "approved_and_sent" || sentEx.WireEnvelopeB64 == nil || *sentEx.WireEnvelopeB64 == "" {
		t.Fatalf("expected approved_and_sent with wire envelope, got %+v", sentEx)
	}

	// 6. Bob receives Alice's E2EE ciphertext envelope and decrypts cleanly.
	rec = h.do("bob", http.MethodPost, base+"/exchanges/inbound", map[string]any{
		"sender_host_id": aliceStatus.Identity.HostId,
		"ciphertext_b64": *sentEx.WireEnvelopeB64,
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("bob POST inbound = %d (%s)", rec.Code, rec.Body.String())
	}
	var bobInbound httpapi.TrustExchangeRecord
	mustDecodeJSON(t, rec.Body.Bytes(), &bobInbound)
	if bobInbound.Status != "received_pending_accept" || bobInbound.Protocol != "schedule_availability" {
		t.Fatalf("unexpected bob inbound exchange: %+v", bobInbound)
	}

	// 7. File transfer with embedded secret is rejected (422 SECRET_SCAN_BLOCKED).
	secretFile := base64.StdEncoding.EncodeToString([]byte("token=ghp_1234567890abcdefghij1234567890"))
	rec = h.do("alice", http.MethodPost, base+"/exchanges/file", map[string]any{
		"peer_id":        alicePeerID,
		"file_name":      "env.txt",
		"media_type":     "text/plain",
		"content_base64": secretFile,
	})
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("secret file transfer = %d (%s), want 422", rec.Code, rec.Body.String())
	}

	// 8. Strictly isolated temporary multi-person group assistant context locks all personal data flags OFF.
	rec = h.do("alice", http.MethodPost, base+"/groups", map[string]any{
		"title":           "Weekend Ski Logistics",
		"purpose":         "Coordinate departure times and gear list",
		"member_peer_ids": []string{alicePeerID},
		"ttl_hours":       24,
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("alice POST group = %d (%s)", rec.Code, rec.Body.String())
	}
	var grp httpapi.TrustGroupRecord
	mustDecodeJSON(t, rec.Body.Bytes(), &grp)
	if grp.AllowPersonalMemory || grp.AllowLocalVault || grp.AllowPersonalConnectors || grp.IsolationMode != "strict_ephemeral" {
		t.Fatalf("group isolation invariants violated: %+v", grp)
	}

	rec = h.do("alice", http.MethodPost, base+"/groups/"+grp.Id+"/messages", map[string]any{
		"body": "Everyone free at 08:00 Saturday?",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("alice POST group message = %d (%s)", rec.Code, rec.Body.String())
	}
	rec = h.do("alice", http.MethodPost, base+"/groups/"+grp.Id+"/close", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("alice POST group close = %d (%s)", rec.Code, rec.Body.String())
	}
	rec = h.do("alice", http.MethodPost, base+"/groups/"+grp.Id+"/messages", map[string]any{
		"body": "After close should fail",
	})
	if rec.Code != http.StatusConflict {
		t.Fatalf("post to closed group = %d (%s), want 409", rec.Code, rec.Body.String())
	}

	// 9. Air-Gap hard disconnect blocks sync with 403 AIR_GAPPED_BLOCKED and ZERO outbound HTTP calls.
	beforeAirgap := outboundCalls.Load()
	airGapped.Store(true)
	rec = h.do("alice", http.MethodPost, base+"/sync", nil)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("air-gapped sync = %d (%s), want 403", rec.Code, rec.Body.String())
	}
	if outboundCalls.Load() != beforeAirgap {
		t.Fatalf("air-gapped sync sent outbound HTTP requests!")
	}
	events := h.app.activity.ledger.Snapshot(h.accountIDs["alice"])
	foundBlockedTrustA2A := false
	for _, ev := range events {
		if ev.Source == networkactivity.SourceTrustA2A && ev.State == "blocked" && ev.Reason == networkactivity.ReasonBlockedByAirgap {
			foundBlockedTrustA2A = true
			break
		}
	}
	if !foundBlockedTrustA2A {
		t.Fatalf("expected blocked trust_a2a event recorded in network activity monitor, got %+v", events)
	}
	airGapped.Store(false)

	// 10. One-click instant trust revocation immediately blocks further exchanges.
	rec = h.do("alice", http.MethodPost, base+"/peers/"+alicePeerID+"/revoke", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("alice POST revoke peer = %d (%s)", rec.Code, rec.Body.String())
	}
	rec = h.do("alice", http.MethodPost, base+"/exchanges/task-sync", map[string]any{
		"peer_id":        alicePeerID,
		"collab_item_id": "item_1",
		"title":          "Book cabin",
		"status":         "todo",
		"owner_side":     "local",
		"revision":       1,
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("exchange after revoke = %d (%s), want 403", rec.Code, rec.Body.String())
	}
}

func mustDecodeJSON(t *testing.T, data []byte, dst any) {
	t.Helper()
	if err := json.Unmarshal(data, dst); err != nil {
		t.Fatalf("decode JSON failed: %v\nbody=%s", err, string(data))
	}
}
