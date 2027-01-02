package integration_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// TestMeetingLifecycleSlice1AHTTPAndPostgres verifies Anarlog Wave 2 B1 Slice 1A
// end-to-end over real HTTP + PostgreSQL 17:
//   - preferences auto_prepare_meeting_briefs default (true) and toggle
//   - recurring series defaults with default_folder_id + PUT /meetings/{id}/series
//   - F6: GET /meetings/series/{seriesId} has_audio_retained parity across
//     Markdown-only, deleted, missing-object, and real retained audio captures
//   - P2-01: zero private memo_markdown or memo-fused quick_notes leakage to
//     BOTH creator and peer room members over HTTP
//   - #3194 departed, rejoined-after-meeting, personally hidden, and
//     room-deleting visibility denials on series history and series linkage
func TestMeetingLifecycleSlice1AHTTPAndPostgres(t *testing.T) {
	allowParallelIntegrationTest(t)

	const (
		privateMemo      = "HTTP-PRIVATE-MEMO-NEVER-LEAK-7744"
		fusedTitleMarker = "HTTP-FUSED-TITLE-NEVER-EXPOSE-5511"
		fusedBodyMarker  = "HTTP-FUSED-BULLET-NEVER-EXPOSE-5512"
	)

	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()

	var aliceActorID string
	if err := env.pool.QueryRow(ctx, `
		SELECT id FROM actors WHERE tenant_id = $1 AND account_id = 'account_alice' AND kind = 'human'
	`, acmeTenant).Scan(&aliceActorID); err != nil {
		t.Fatal(err)
	}
	const bobActorID = "actor_acme_bob"

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	// 1. Verify auto_prepare_meeting_briefs defaults to true and toggles cleanly.
	status, _, body := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/meetings/preferences", nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET preferences status=%d body=%s", status, body)
	}
	var prefs httpapi.MeetingWorkspacePreferences
	if err := json.Unmarshal(body, &prefs); err != nil || prefs.AutoPrepareMeetingBriefs == nil || !*prefs.AutoPrepareMeetingBriefs {
		t.Fatalf("expected default auto_prepare_meeting_briefs=true, got %+v err=%v", prefs, err)
	}

	status, _, body = env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/me/meetings/preferences", map[string]any{
		"auto_prepare_meeting_briefs": false,
	}, "")
	if status != http.StatusOK || json.Unmarshal(body, &prefs) != nil || prefs.AutoPrepareMeetingBriefs == nil || *prefs.AutoPrepareMeetingBriefs {
		t.Fatalf("PUT preferences auto_prepare=false failed: status=%d prefs=%+v body=%s", status, prefs, body)
	}
	status, _, body = env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/me/meetings/preferences", map[string]any{
		"auto_prepare_meeting_briefs": true,
	}, "")
	if status != http.StatusOK || json.Unmarshal(body, &prefs) != nil || prefs.AutoPrepareMeetingBriefs == nil || !*prefs.AutoPrepareMeetingBriefs {
		t.Fatalf("PUT preferences auto_prepare=true failed: status=%d prefs=%+v body=%s", status, prefs, body)
	}

	// 2. Seed shared room + Library folder + 5 series captures for F6 & P2-01 parity.
	const (
		sharedRoomID = "rm_s1a_http_shared"
		seriesID     = "cal_s1a_http_weekly"
		folderID     = "fld_s1a_http_weekly"

		capMDOnly  = "cap_s1a_http_md_only"
		capDeleted = "cap_s1a_http_deleted"
		capMissing = "cap_s1a_http_missing"
		capReal    = "cap_s1a_http_real"
		capFused   = "cap_s1a_http_fused"

		mdObjKey      = "object_aaaa1111aaaa1111aaaa1111aaaa1111"
		deletedObjKey = "object_bbbb2222bbbb2222bbbb2222bbbb2222"
		missingObjKey = "object_cccc3333cccc3333cccc3333cccc3333"
	)

	// Write ONLY the real audio object into env.artifactRoot; leave missingObjKey absent from disk.
	objects, err := artifactstore.NewLocalStore(env.artifactRoot, 16<<20)
	if err != nil {
		t.Fatalf("open artifact store: %v", err)
	}
	storedReal, err := objects.Put(ctx, bytes.NewReader([]byte("RIFF\x24\x00\x00\x00WAVEfmt ")))
	if err != nil {
		t.Fatalf("put real audio object: %v", err)
	}
	realObjKey := storedReal.Key

	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Wave 2 Weekly', $3)`, sharedRoomID, acmeTenant, aliceActorID)
	mustExec(`
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, now() - interval '6 hours', 'ep_alice_s1a'),
		       ($1, $2, $4, 'member', $3, now() - interval '6 hours', 'ep_bob_s1a_orig')
	`, sharedRoomID, acmeTenant, aliceActorID, bobActorID)
	mustExec(`
		INSERT INTO document_placements(id, tenant_id, scope_kind, owner_human_actor_id, node_kind, name, sort_key)
		VALUES ($1, $2, 'personal', $3, 'folder', 'Weekly Folder', '0001')
	`, folderID, acmeTenant, aliceActorID)

	seedCap := func(roomID, creatorID, capID, vsID, qnJSON string, createdAt time.Time) {
		mustExec(`
			INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
			VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', 'pr-' || $1, 'pi-' || $1, $5)
		`, vsID, acmeTenant, roomID, creatorID, createdAt)
		var qnState any
		var qnArg any
		if qnJSON != "" {
			qnState = "ready"
			qnArg = []byte(qnJSON)
		}
		mustExec(`
			INSERT INTO capture_sessions(
				id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
				requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
				quick_notes_state, quick_notes, quick_notes_memo_fused, created_at, updated_at
			) VALUES ($1, $2, $3, $4, 'finalized', $5, 0, 0, 45000, $6, $7, false, $8, $8)
		`, capID, acmeTenant, roomID, creatorID, vsID, qnState, qnArg, createdAt)
	}

	baseAt := time.Now().UTC().Add(-3 * time.Hour)
	seedCap(sharedRoomID, aliceActorID, capMDOnly, "vs_s1a_md", "", baseAt)
	seedCap(sharedRoomID, aliceActorID, capDeleted, "vs_s1a_del", "", baseAt.Add(time.Minute))
	seedCap(sharedRoomID, aliceActorID, capMissing, "vs_s1a_miss", "", baseAt.Add(2*time.Minute))
	seedCap(sharedRoomID, aliceActorID, capReal, "vs_s1a_real",
		`{"title":"Weekly Sync Source","sections":[{"heading":"Decisions","bullets":["Shipped Slice 1A"]}]}`,
		baseAt.Add(3*time.Minute))
	seedCap(sharedRoomID, aliceActorID, capFused, "vs_s1a_fused",
		fmt.Sprintf(`{"title":%q,"sections":[{"heading":"Private","bullets":[%q]}]}`, fusedTitleMarker, fusedBodyMarker),
		baseAt.Add(4*time.Minute))
	mustExec(`UPDATE capture_sessions SET quick_notes_memo_fused = true WHERE id = $1`, capFused)

	// (a) Markdown-only doc + duration_ms > 0.
	mustExec(`
		INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES ('doc_s1a_md', $1, 'notes.md', 'file', $2, 'human', $2, 'human', 'active')
	`, acmeTenant, aliceActorID)
	mustExec(`
		INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id)
		VALUES ('dver_s1a_md', $1, 'doc_s1a_md', 1, 'notes.md', 'file', 'text/markdown', 512, repeat('a', 64), $2, 'ordinary_upload', $3)
	`, acmeTenant, mdObjKey, aliceActorID)
	mustExec(`UPDATE capture_sessions SET document_id='doc_s1a_md', document_version_id='dver_s1a_md', base_timeline_duration_ms=45000 WHERE id=$1`, capMDOnly)

	// (b) Audio deleted capture.
	mustExec(`
		INSERT INTO capture_media_outputs(id, capture_session_id, purpose, range_digest, object_key, filename, media_type, size_bytes, sha256, duration_ms)
		VALUES ('cmo_s1a_del', $1, 'final', repeat('1', 64), $2, 'del.m4a', 'audio/mp4', 1024, repeat('b', 64), 30000)
	`, capDeleted, deletedObjKey)
	mustExec(`UPDATE capture_sessions SET audio_deleted_at = now() WHERE id = $1`, capDeleted)

	// (c) Missing storage object capture.
	mustExec(`
		INSERT INTO capture_media_outputs(id, capture_session_id, purpose, range_digest, object_key, filename, media_type, size_bytes, sha256, duration_ms)
		VALUES ('cmo_s1a_miss', $1, 'final', repeat('2', 64), $2, 'miss.m4a', 'audio/mp4', 1024, repeat('c', 64), 30000)
	`, capMissing, missingObjKey)

	// (d) Real retained audio capture (backed by realObjKey on disk).
	mustExec(`
		INSERT INTO capture_media_outputs(id, capture_session_id, purpose, range_digest, object_key, filename, media_type, size_bytes, sha256, duration_ms)
		VALUES ('cmo_s1a_real', $1, 'final', repeat('3', 64), $2, 'real.m4a', 'audio/mp4', 1024, repeat('d', 64), 45000)
	`, capReal, realObjKey)

	// Save Alice's private memo on capReal to verify zero memo leak over HTTP.
	status, _, body = env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/me/meetings/"+capReal+"/memo", map[string]any{
		"memo_markdown":    privateMemo,
		"expected_version": 0,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("PUT memo status=%d body=%s", status, body)
	}

	// 3. Configure series defaults (with default_folder_id) and bind all 5 captures via HTTP.
	status, _, body = env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/me/meetings/series-defaults/"+seriesID, map[string]any{
		"template_id":       "decisions_actions",
		"length_mode":       "detailed",
		"default_folder_id": folderID,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("PUT series-defaults status=%d body=%s", status, body)
	}
	for _, cid := range []string{capMDOnly, capDeleted, capMissing, capReal, capFused} {
		status, _, body = env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/meetings/"+cid+"/series", map[string]any{
			"calendar_series_id": seriesID,
		}, "")
		if status != http.StatusOK {
			t.Fatalf("PUT series(%s) status=%d body=%s", cid, status, body)
		}
		var linkResp httpapi.MeetingSeriesLinkResult
		if err := json.Unmarshal(body, &linkResp); err != nil || linkResp.SeriesDefaultFolderId == nil || *linkResp.SeriesDefaultFolderId != folderID {
			t.Fatalf("unexpected series link response for %s: %+v err=%v", cid, linkResp, err)
		}
	}

	// 4. F6 + P2-01 HTTP verification: GET /v0/tenants/{tenantId}/meetings/series/{seriesId}
	// Neither creator (Alice) nor member (Bob) may see memo-fused quick notes title/excerpt.
	for _, viewer := range []struct {
		name   string
		client *http.Client
	}{
		{"creator_alice", alice},
		{"member_bob", bob},
	} {
		status, _, body = env.request(viewer.client, http.MethodGet, "/v0/tenants/"+acmeTenant+"/meetings/series/"+seriesID+"?limit=10", nil, "")
		if status != http.StatusOK {
			t.Fatalf("GET series history (%s) status=%d body=%s", viewer.name, status, body)
		}
		if strings.Contains(string(body), privateMemo) || strings.Contains(string(body), fusedTitleMarker) || strings.Contains(string(body), fusedBodyMarker) {
			t.Fatalf("P2-01 PRIVACY VIOLATION (%s): series history exposed private memo or memo-fused quick notes: %s", viewer.name, body)
		}
		var hist httpapi.MeetingSeriesHistoryResponse
		if err := json.Unmarshal(body, &hist); err != nil || len(hist.Items) != 5 {
			t.Fatalf("unexpected series history (%s): len=%d err=%v body=%s", viewer.name, len(hist.Items), err, body)
		}
		retainedByID := make(map[string]bool, len(hist.Items))
		for _, it := range hist.Items {
			retainedByID[it.MeetingId] = it.HasAudioRetained
			if it.MeetingId == capFused && (it.SummaryAvailable || it.SummaryExcerpt != nil) {
				t.Fatalf("P2-01 VIOLATION (%s): fused item exposed summary flags: %+v", viewer.name, it)
			}
		}
		if retainedByID[capMDOnly] || retainedByID[capDeleted] || retainedByID[capMissing] || retainedByID[capFused] || !retainedByID[capReal] {
			t.Fatalf("F6 HTTP HasAudioRetained parity mismatch (%s): got %+v", viewer.name, retainedByID)
		}
	}

	// 5. #3194 visibility denials on GET /meetings/series/{seriesId} and PUT /meetings/{id}/series:
	// (a) Bob departs sharedRoomID -> series history empty, series link 404.
	mustExec(`
		INSERT INTO room_member_states(room_id, actor_id, left_at, left_room_seq, participation_epoch_id)
		VALUES ($1, $2, now() - interval '30 minutes', 5, 'ep_bob_s1a_orig')
	`, sharedRoomID, bobActorID)
	status, _, body = env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/meetings/series/"+seriesID, nil, "")
	var bobDepHist httpapi.MeetingSeriesHistoryResponse
	if status != http.StatusOK || json.Unmarshal(body, &bobDepHist) != nil || len(bobDepHist.Items) != 0 {
		t.Fatalf("#3194 departed Bob should see 0 series items: status=%d body=%s", status, body)
	}
	if status, _, _ = env.request(bob, http.MethodPut, "/v0/tenants/"+acmeTenant+"/meetings/"+capReal+"/series", map[string]any{"calendar_series_id": seriesID}, ""); status != http.StatusNotFound {
		t.Fatalf("#3194 departed Bob PUT series expected 404, got %d", status)
	}

	// (b) Bob rejoins sharedRoomID AFTER all meetings with a post-meeting event floor -> STILL 0 items and 404!
	mustExec(`DELETE FROM room_membership_event_floors WHERE membership_epoch_id = 'ep_bob_s1a_orig'`)
	mustExec(`
		UPDATE room_members
		SET membership_epoch_id = 'ep_bob_s1a_rejoin', joined_at = now() - interval '5 minutes'
		WHERE room_id = $1 AND actor_id = $2
	`, sharedRoomID, bobActorID)
	mustExec(`
		INSERT INTO room_membership_event_floors(membership_epoch_id, room_id, floor_room_seq)
		VALUES ('ep_bob_s1a_rejoin', $1, 10)
		ON CONFLICT (membership_epoch_id, room_id) DO UPDATE SET floor_room_seq = EXCLUDED.floor_room_seq
	`, sharedRoomID)
	status, _, body = env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/meetings/series/"+seriesID, nil, "")
	var bobRejoinHist httpapi.MeetingSeriesHistoryResponse
	if status != http.StatusOK || json.Unmarshal(body, &bobRejoinHist) != nil || len(bobRejoinHist.Items) != 0 {
		t.Fatalf("#3194 rejoined-after-meeting Bob should see 0 series items: status=%d body=%s", status, body)
	}
	if status, _, _ = env.request(bob, http.MethodPut, "/v0/tenants/"+acmeTenant+"/meetings/"+capReal+"/series", map[string]any{"calendar_series_id": seriesID}, ""); status != http.StatusNotFound {
		t.Fatalf("#3194 rejoined-after-meeting Bob PUT series expected 404, got %d", status)
	}

	// (c) Alice personally hides capReal via HTTP DELETE -> excluded from history and 409 MEETING_ARCHIVED on PUT series.
	status, _, body = env.request(alice, http.MethodDelete, "/v0/tenants/"+acmeTenant+"/me/meetings/"+capReal, nil, "")
	if status != http.StatusNoContent && status != http.StatusOK {
		t.Fatalf("Alice hide capReal status=%d body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/meetings/series/"+seriesID+"?limit=10", nil, "")
	var aliceHiddenHist httpapi.MeetingSeriesHistoryResponse
	if status != http.StatusOK || json.Unmarshal(body, &aliceHiddenHist) != nil || len(aliceHiddenHist.Items) != 4 {
		t.Fatalf("hidden meeting should be excluded from Alice series history: status=%d len=%d body=%s", status, len(aliceHiddenHist.Items), body)
	}
	for _, it := range aliceHiddenHist.Items {
		if it.MeetingId == capReal {
			t.Fatalf("hidden capReal leaked into Alice series history: %+v", it)
		}
	}
	status, _, body = env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/meetings/"+capReal+"/series", map[string]any{"calendar_series_id": "cal_other"}, "")
	if status != http.StatusConflict || !strings.Contains(string(body), `"MEETING_ARCHIVED"`) {
		t.Fatalf("hidden capReal PUT series expected 409 MEETING_ARCHIVED, got status=%d body=%s", status, body)
	}

	// (d) Restore Alice hide and mark sharedRoomID deleting -> 0 series items and 404 on PUT series.
	mustExec(`DELETE FROM hidden_meetings WHERE tenant_id = $1 AND owner_actor_id = $2 AND capture_session_id = $3`, acmeTenant, aliceActorID, capReal)
	mustExec(`UPDATE rooms SET deletion_started_at = now(), deletion_started_by_actor_id = $2 WHERE id = $1`, sharedRoomID, aliceActorID)
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/meetings/series/"+seriesID, nil, "")
	var aliceDeletingHist httpapi.MeetingSeriesHistoryResponse
	if status != http.StatusOK || json.Unmarshal(body, &aliceDeletingHist) != nil || len(aliceDeletingHist.Items) != 0 {
		t.Fatalf("#3194 deleting room should yield 0 series items: status=%d body=%s", status, body)
	}
	if status, _, _ = env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/meetings/"+capReal+"/series", map[string]any{"calendar_series_id": seriesID}, ""); status != http.StatusNotFound {
		t.Fatalf("#3194 deleting room PUT series expected 404, got %d", status)
	}
}

// TestMeetingLifecycleSlice1BPreBriefHTTPAndPostgres verifies Anarlog Wave 2
// B1 Slice 1B (0-SQL pre-brief module) end-to-end over real HTTP + PG17:
//   - P3-02: malformed, mismatched, blank/whitespace, and multi-header
//     Idempotency-Key combinations reject with 400 INVALID_IDEMPOTENCY_KEY
//     while true omission succeeds cleanly
//   - F1: POST /meetings/pre-brief idempotency replay re-authorization across
//     all 4 visibility revocations (WITH and WITHOUT target_meeting_id),
//     asserting 403/404 rejection, 0 additional LLM calls, and 0 leaked prose
//   - zero private memo leakage across pre-brief synthesis
//   - scheduled skip caching (auto_prepare_meeting_briefs=false) + no-history
//     responses serialize all required arrays as [] (never null)
//   - P3-03: forced local loopback failure under local_only=true falls back
//     deterministically with offline_enforced=true
func TestMeetingLifecycleSlice1BPreBriefHTTPAndPostgres(t *testing.T) {
	allowParallelIntegrationTest(t)

	const (
		uniqueAction = "HTTP-S1B-F1-SECRET-ACTION-4201"
		uniqueProse  = "HTTP-S1B-F1-CONFIDENTIAL-SYNTH-8831"
		privateMemo  = "HTTP-S1B-PRIVATE-MEMO-NEVER-LEAK-7744"
	)

	var llmCalls atomic.Int32
	var forceLocalFail atomic.Bool
	loopbackLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		llmCalls.Add(1)
		if forceLocalFail.Load() {
			http.Error(w, "local model offline", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		resp := map[string]any{
			"choices": []map[string]any{
				{
					"message": map[string]any{
						"content": fmt.Sprintf(
							`{"headline":"Pre-Brief: %s","sections":[{"heading":"Carryover","bullets":[%q]}],"suggested_agenda":["Review %s"]}`,
							uniqueProse, uniqueAction, uniqueAction,
						),
					},
				},
			},
		}
		_ = json.NewEncoder(w).Encode(resp)
	}))
	t.Cleanup(loopbackLLM.Close)

	env := newRoomMembershipEnv(t, withConfig(func(cfg *config.Config) {
		cfg.LocalInferenceURL = loopbackLLM.URL
	}))
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()

	var aliceActorID string
	if err := env.pool.QueryRow(ctx, `
		SELECT id FROM actors WHERE tenant_id = $1 AND account_id = 'account_alice' AND kind = 'human'
	`, acmeTenant).Scan(&aliceActorID); err != nil {
		t.Fatal(err)
	}
	const bobActorID = "actor_acme_bob"

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	const (
		sharedRoomID = "rm_s1b_http_shared"
		bobRoomID    = "rm_s1b_http_bob_target"
		seriesID     = "cal_s1b_http_weekly"
		capReal      = "cap_s1b_http_real"
		capTarget    = "cap_s1b_http_target"
	)

	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Wave 2 Weekly', $3)`, sharedRoomID, acmeTenant, aliceActorID)
	mustExec(`
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, now() - interval '6 hours', 'ep_alice_s1b'),
		       ($1, $2, $4, 'member', $3, now() - interval '6 hours', 'ep_bob_s1b_orig')
	`, sharedRoomID, acmeTenant, aliceActorID, bobActorID)
	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Bob Target Room', $3)`, bobRoomID, acmeTenant, bobActorID)
	mustExec(`
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, now() - interval '6 hours', 'ep_bob_s1b_tgt')
	`, bobRoomID, acmeTenant, bobActorID)

	seedCap := func(roomID, creatorID, capID, vsID, series, qnJSON string, createdAt time.Time) {
		mustExec(`
			INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
			VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', 'pr-' || $1, 'pi-' || $1, $5)
		`, vsID, acmeTenant, roomID, creatorID, createdAt)
		var qnState any
		var qnArg any
		if qnJSON != "" {
			qnState = "ready"
			qnArg = []byte(qnJSON)
		}
		var seriesArg any
		if series != "" {
			seriesArg = series
		}
		mustExec(`
			INSERT INTO capture_sessions(
				id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
				calendar_series_id, requested_transcript_start_offset_ms,
				transcript_start_offset_ms, transcript_end_offset_ms,
				quick_notes_state, quick_notes, quick_notes_memo_fused, created_at, updated_at
			) VALUES ($1, $2, $3, $4, 'finalized', $5, $6, 0, 0, 45000, $7, $8, false, $9, $9)
		`, capID, acmeTenant, roomID, creatorID, vsID, seriesArg, qnState, qnArg, createdAt)
	}

	seedCap(sharedRoomID, aliceActorID, capReal, "vs_s1b_real", seriesID,
		fmt.Sprintf(`{"title":"Weekly Sync Source","action_items":[{"id":"a1","status":"open","content":%q}],"sections":[{"heading":"Decisions","bullets":[%q]}]}`, uniqueAction, uniqueProse),
		time.Now().UTC().Add(-3*time.Hour))
	seedCap(bobRoomID, bobActorID, capTarget, "vs_s1b_tgt", "", "", time.Now().UTC().Add(-15*time.Minute))

	status, _, body := env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/me/meetings/"+capReal+"/memo", map[string]any{
		"memo_markdown":    privateMemo,
		"expected_version": 0,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("PUT memo status=%d body=%s", status, body)
	}

	// 1. P3-02 HTTP verification: invalid/blank/whitespace/multi-header/mismatch Idempotency-Key -> 400.
	postRawPreBrief := func(client *http.Client, rawJSON string, headerVals []string) (int, []byte) {
		t.Helper()
		req, err := http.NewRequest(http.MethodPost, env.server.URL+"/v0/tenants/"+acmeTenant+"/meetings/pre-brief", strings.NewReader(rawJSON))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		for _, v := range headerVals {
			req.Header.Add("Idempotency-Key", v)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, b
	}
	for _, tc := range []struct {
		name       string
		rawJSON    string
		headerVals []string
	}{
		{"malformed_body", fmt.Sprintf(`{"calendar_series_id":%q,"idempotency_key":"bad"}`, seriesID), nil},
		{"mismatched_header_and_body", fmt.Sprintf(`{"calendar_series_id":%q,"idempotency_key":"http-mismatch-body-001"}`, seriesID), []string{"http-mismatch-hdr-001"}},
		{"blank_header", fmt.Sprintf(`{"calendar_series_id":%q}`, seriesID), []string{""}},
		{"whitespace_header", fmt.Sprintf(`{"calendar_series_id":%q}`, seriesID), []string{"   "}},
		{"multiple_headers", fmt.Sprintf(`{"calendar_series_id":%q}`, seriesID), []string{"http-multi-hdr-001", "http-multi-hdr-002"}},
		{"blank_body", fmt.Sprintf(`{"calendar_series_id":%q,"idempotency_key":""}`, seriesID), nil},
		{"whitespace_body", fmt.Sprintf(`{"calendar_series_id":%q,"idempotency_key":"   "}`, seriesID), nil},
		{"valid_header_and_blank_body", fmt.Sprintf(`{"calendar_series_id":%q,"idempotency_key":""}`, seriesID), []string{"http-valid-hdr-001"}},
		{"blank_header_and_valid_body", fmt.Sprintf(`{"calendar_series_id":%q,"idempotency_key":"http-valid-body-001"}`, seriesID), []string{""}},
	} {
		st, respBody := postRawPreBrief(alice, tc.rawJSON, tc.headerVals)
		if st != http.StatusBadRequest || !strings.Contains(string(respBody), `"INVALID_IDEMPOTENCY_KEY"`) {
			t.Fatalf("P3-02 (%s) expected 400 INVALID_IDEMPOTENCY_KEY, got status=%d body=%s", tc.name, st, respBody)
		}
	}
	omittedCallsBefore := llmCalls.Load()
	stOmit, bodyOmit := postRawPreBrief(alice, `{"calendar_series_id":"cal_s1b_http_omit_ok","local_only":true}`, nil)
	if stOmit != http.StatusOK || llmCalls.Load() != omittedCallsBefore {
		t.Fatalf("P3-02 true omission expected 200 OK (no-history), got status=%d body=%s", stOmit, bodyOmit)
	}

	// 2. F1 HTTP verification: Bob generates pre-brief WITH and WITHOUT target_meeting_id.
	reqNoTargetBody := map[string]any{
		"calendar_series_id": seriesID,
		"meeting_title":      "Next Weekly",
		"local_only":         true,
	}
	reqWithTargetBody := map[string]any{
		"calendar_series_id": seriesID,
		"target_meeting_id":  capTarget,
		"meeting_title":      "Next Weekly Target",
		"local_only":         true,
	}
	const (
		keyBobNoTarget   = "http-s1b-bob-no-target-001"
		keyBobWithTarget = "http-s1b-bob-with-target-001"
		keyAliceNoTarget = "http-s1b-alice-no-target-001"
	)

	status, _, body = env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/pre-brief", reqNoTargetBody, keyBobNoTarget)
	if status != http.StatusOK || !strings.Contains(string(body), uniqueAction) || strings.Contains(string(body), privateMemo) {
		t.Fatalf("Bob initial pre-brief (no target) status=%d body=%s", status, body)
	}
	status, _, body = env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/pre-brief", reqWithTargetBody, keyBobWithTarget)
	if status != http.StatusOK || !strings.Contains(string(body), uniqueAction) {
		t.Fatalf("Bob initial pre-brief (with target) status=%d body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/pre-brief", reqNoTargetBody, keyAliceNoTarget)
	if status != http.StatusOK || !strings.Contains(string(body), uniqueAction) || strings.Contains(string(body), privateMemo) {
		t.Fatalf("Alice initial pre-brief status=%d body=%s", status, body)
	}
	if llmCalls.Load() != 3 {
		t.Fatalf("expected 3 initial loopback LLM calls, got %d", llmCalls.Load())
	}

	// Authorized replay succeeds with 0 additional LLM calls.
	status, _, body = env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/pre-brief", reqNoTargetBody, keyBobNoTarget)
	if status != http.StatusOK || llmCalls.Load() != 3 {
		t.Fatalf("authorized replay status=%d calls=%d body=%s", status, llmCalls.Load(), body)
	}

	assertReplayRejected := func(label string, client *http.Client, payload map[string]any, idemKey string) {
		t.Helper()
		beforeCalls := llmCalls.Load()
		st, _, respBody := env.request(client, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/pre-brief", payload, idemKey)
		if st != http.StatusForbidden && st != http.StatusNotFound {
			t.Fatalf("F1 HTTP VIOLATION (%s): expected 403/404, got status=%d body=%s", label, st, respBody)
		}
		if llmCalls.Load() != beforeCalls {
			t.Fatalf("F1 HTTP VIOLATION (%s): replay invoked LLM (%d -> %d)", label, beforeCalls, llmCalls.Load())
		}
		if strings.Contains(string(respBody), uniqueAction) || strings.Contains(string(respBody), uniqueProse) {
			t.Fatalf("F1 HTTP VIOLATION (%s): leaked cached summary/action item in body: %s", label, respBody)
		}
	}

	// (a) Bob departs sharedRoomID -> BOTH replays rejected.
	mustExec(`
		INSERT INTO room_member_states(room_id, actor_id, left_at, left_room_seq, participation_epoch_id)
		VALUES ($1, $2, now() - interval '30 minutes', 5, 'ep_bob_s1b_orig')
	`, sharedRoomID, bobActorID)
	assertReplayRejected("bob_departed_no_target", bob, reqNoTargetBody, keyBobNoTarget)
	assertReplayRejected("bob_departed_with_target", bob, reqWithTargetBody, keyBobWithTarget)

	// (b) Bob rejoins sharedRoomID AFTER capReal -> BOTH replays stay rejected.
	mustExec(`DELETE FROM room_membership_event_floors WHERE membership_epoch_id = 'ep_bob_s1b_orig'`)
	mustExec(`
		UPDATE room_members
		SET membership_epoch_id = 'ep_bob_s1b_rejoin', joined_at = now() - interval '5 minutes'
		WHERE room_id = $1 AND actor_id = $2
	`, sharedRoomID, bobActorID)
	mustExec(`
		INSERT INTO room_membership_event_floors(membership_epoch_id, room_id, floor_room_seq)
		VALUES ('ep_bob_s1b_rejoin', $1, 10)
		ON CONFLICT (membership_epoch_id, room_id) DO UPDATE SET floor_room_seq = EXCLUDED.floor_room_seq
	`, sharedRoomID)
	assertReplayRejected("bob_rejoined_no_target", bob, reqNoTargetBody, keyBobNoTarget)
	assertReplayRejected("bob_rejoined_with_target", bob, reqWithTargetBody, keyBobWithTarget)

	// (c) Alice personally hides capReal -> Alice's replay rejected.
	status, _, body = env.request(alice, http.MethodDelete, "/v0/tenants/"+acmeTenant+"/me/meetings/"+capReal, nil, "")
	if status != http.StatusNoContent && status != http.StatusOK {
		t.Fatalf("Alice hide capReal status=%d body=%s", status, body)
	}
	assertReplayRejected("alice_hidden_source", alice, reqNoTargetBody, keyAliceNoTarget)

	// (d) Restore Alice hide and mark sharedRoomID deleting -> Alice's replay rejected.
	mustExec(`DELETE FROM hidden_meetings WHERE tenant_id = $1 AND owner_actor_id = $2 AND capture_session_id = $3`, acmeTenant, aliceActorID, capReal)
	mustExec(`UPDATE rooms SET deletion_started_at = now(), deletion_started_by_actor_id = $2 WHERE id = $1`, sharedRoomID, aliceActorID)
	assertReplayRejected("alice_room_deleting", alice, reqNoTargetBody, keyAliceNoTarget)

	// 3. Scheduled skip caching + non-null empty arrays.
	status, _, body = env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/me/meetings/preferences", map[string]any{
		"auto_prepare_meeting_briefs": false,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("PUT preferences auto_prepare=false status=%d body=%s", status, body)
	}
	beforeSkipCalls := llmCalls.Load()
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/pre-brief", map[string]any{
		"calendar_series_id": seriesID,
		"trigger_kind":       "scheduled",
		"local_only":         true,
	}, "http-s1b-sched-skip-001")
	var skipResp httpapi.MeetingPreBriefResult
	if status != http.StatusOK || json.Unmarshal(body, &skipResp) != nil || !skipResp.Skipped || skipResp.SkipReason == nil || *skipResp.SkipReason != "auto_prepare_disabled" {
		t.Fatalf("expected skipped auto_prepare_disabled response, got status=%d body=%s", status, body)
	}
	if llmCalls.Load() != beforeSkipCalls {
		t.Fatalf("scheduled skip should not call LLM: %d -> %d", beforeSkipCalls, llmCalls.Load())
	}
	for _, snippet := range []string{`"source_meeting_ids":[]`, `"suggested_agenda":[]`, `"sections":[]`, `"open_action_items":[]`, `"attendee_context":[]`} {
		if !strings.Contains(string(body), snippet) {
			t.Fatalf("HTTP skipped response missing %s: %s", snippet, body)
		}
	}
	if strings.Contains(string(body), ":null") {
		t.Fatalf("HTTP skipped response contains null array: %s", body)
	}

	// 4. No-history + replayed HTTP responses also serialize required empty arrays as [] (never null).
	for attempt := range 2 {
		status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/pre-brief", map[string]any{
			"calendar_series_id": "cal_s1b_http_empty_series",
			"local_only":         true,
		}, "http-s1b-nohist-replay-001")
		if status != http.StatusOK {
			t.Fatalf("no-history attempt %d status=%d body=%s", attempt, status, body)
		}
		if !strings.Contains(string(body), `"source_meeting_ids":[]`) || strings.Contains(string(body), ":null") {
			t.Fatalf("HTTP no-history attempt %d serialized null or missing empty array: %s", attempt, body)
		}
	}

	// 5. P3-03 HTTP forced local loopback failure under local_only=true -> deterministic offline fallback.
	mustExec(`UPDATE rooms SET deletion_started_at = NULL, deletion_started_by_actor_id = NULL WHERE id = $1`, sharedRoomID)
	forceLocalFail.Store(true)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/pre-brief", map[string]any{
		"calendar_series_id": seriesID,
		"meeting_title":      "Forced Local Failure Fallback",
		"local_only":         true,
		"force_regenerate":   true,
	}, "http-s1b-local-fail-fallback-001")
	var fallbackResp httpapi.MeetingPreBriefResult
	if status != http.StatusOK || json.Unmarshal(body, &fallbackResp) != nil || !fallbackResp.OfflineEnforced || fallbackResp.GenerationMode != httpapi.MeetingPreBriefGenerationModeDeterministic {
		t.Fatalf("P3-03 forced local failure expected deterministic offline fallback, got status=%d resp=%+v body=%s", status, fallbackResp, body)
	}
}

// TestMeetingLifecycleSlice2HTTPAndPostgres verifies Anarlog Wave 2 B1 Slice 2
// end-to-end over real HTTP + PostgreSQL 17:
//   - voice_settings 6-tier audio_retention_policy (default forever, PATCH, invalid 400)
//   - Resume Listening start/complete + F3 revoked two-step completion 403 rejection
//   - F4 unauthorized continuation source metadata redaction on GET /transcript and POST /resume-capture
//   - Real #1937 POST /audio-export cross-segment [50s, 75s) exact 25,000 ms WAV + WebVTT
//   - Internal Memory effective transcript GET with verified X-Content-SHA256
//   - Confirmed POST /retranscribe preserving private memo_markdown + 400 CONFIRMATION_REQUIRED
//   - Audio retention sweep via SweepMeetingAudioRetentionAtForTest + 409 AUDIO_NOT_RETAINED
func newSlice2LifecycleEnv(t *testing.T, appOptions ...appOption) (*testEnv, *app.App) {
	t.Helper()
	databaseURL := newIntegrationDatabase(t)
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	artifactRoot := copyTemplateSkillObjects(t, pool)
	appConfig := config.ForTest(func(c *config.Config) {
		c.DatabaseURL = databaseURL
		c.SessionTTL = time.Hour
		c.CookieName = "teamhub_session"
		c.SSEHeartbeatInterval = 50 * time.Millisecond
		c.TeamHubInternalToken = teamHubInternalToken
		c.NodeServicesInternalToken = nodeServicesInternalToken
		c.AgentRunTokenSecret = agentRunTokenSecret
		c.ArtifactStorageRoot = artifactRoot
		c.ArtifactMaxBytes = 50 << 20
	})
	appOptions = append([]appOption{skipping(app.SkillInstall)}, appOptions...)
	application, err := newTestApp(ctx, appConfig, appOptions...)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(application.Close)
	server := httptest.NewServer(application.Handler())
	registerIntegrationServerCleanup(t, server)
	return &testEnv{t: t, databaseURL: databaseURL, pool: pool, server: server, artifactRoot: artifactRoot}, application
}

func TestMeetingLifecycleSlice2HTTPAndPostgres(t *testing.T) {
	allowParallelIntegrationTest(t)

	var sttCalls atomic.Int32
	var lastVocabCount atomic.Int32
	var lastSpokenCount atomic.Int32

	env, application := newSlice2LifecycleEnv(t)
	application.SetMeetingLifecycleTestHooksForTest(app.MeetingLifecycleTestHooks{
		RetranscribeAudio: func(_ context.Context, req meetingworkspace.RetranscribeAudioRequest) (meetingworkspace.RetranscribeAudioResult, error) {
			sttCalls.Add(1)
			lastVocabCount.Store(int32(len(req.CustomVocabulary)))
			lastSpokenCount.Store(int32(len(req.SpokenLanguages)))
			return meetingworkspace.RetranscribeAudioResult{
				STTProvider: "local",
				STTModelID:  "sensevoice-small",
				Utterances: []meetingworkspace.RetranscribedUtterance{
					{StartOffsetMS: 1000, EndOffsetMS: 5000, SpeakerID: "spk_1", Text: "Retranscribed with LingerX custom vocabulary.", CaptureSegmentIndex: 0},
				},
			}, nil
		},
	})

	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()

	var aliceActorID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM actors WHERE tenant_id=$1 AND account_id='account_alice' AND kind='human'`, acmeTenant).Scan(&aliceActorID); err != nil {
		t.Fatal(err)
	}
	const bobActorID = "actor_acme_bob"

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	// 1. Default voice_settings audio_retention_policy MUST be "forever".
	status, _, body := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/voice-settings", nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET voice-settings status=%d body=%s", status, body)
	}
	var vs httpapi.VoiceSettings
	if err := json.Unmarshal(body, &vs); err != nil || vs.AudioRetentionPolicy == nil || *vs.AudioRetentionPolicy != httpapi.VoiceAudioRetentionPolicyForever {
		t.Fatalf("expected default audio_retention_policy=forever, got %+v err=%v", vs, err)
	}

	// Update voice_settings with custom_vocabulary, spoken_languages, and 7d retention.
	status, _, body = env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/voice-settings", map[string]any{
		"custom_vocabulary":      []string{"LingerX", "Anarlog"},
		"spoken_languages":       []string{"zh", "en"},
		"audio_retention_policy": "7d",
	}, "")
	if status != http.StatusOK || json.Unmarshal(body, &vs) != nil || vs.AudioRetentionPolicy == nil || *vs.AudioRetentionPolicy != httpapi.VoiceAudioRetentionPolicy7d {
		t.Fatalf("PATCH voice-settings 7d failed: status=%d vs=%+v body=%s", status, vs, body)
	}

	// Invalid retention tier fails closed with 400.
	if status, _, _ := env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/voice-settings", map[string]any{
		"audio_retention_policy": "99d",
	}, ""); status != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid audio_retention_policy, got %d", status)
	}

	// 2. Seed shared room + real 60s and 45s WAV artifacts with distinct PCM markers (0x11 vs 0x22).
	const (
		roomID      = "rm_s2_http_shared"
		meetingID   = "cap_s2_http_60_45"
		meetingF3   = "cap_s2_http_f3"
		seg0Key     = "object_11112222333344445555666677778888"
		seg1Key     = "object_88887777666655554444333322221111"
		f3Seg0Key   = "object_12121212121212121212121212121212"
		f3DocObjKey = "object_34343434343434343434343434343434"
		secretFile  = "alice-private-board-audio.wav"
	)

	seg0PCM := bytes.Repeat([]byte{0x11, 0x00}, 60*meetingworkspace.ExportAudioSampleRate)
	seg1PCM := bytes.Repeat([]byte{0x22, 0x00}, 45*meetingworkspace.ExportAudioSampleRate)
	seg0WAV := meetingworkspace.EncodePCM16WAV(seg0PCM, meetingworkspace.ExportAudioSampleRate, 1)
	seg1WAV := meetingworkspace.EncodePCM16WAV(seg1PCM, meetingworkspace.ExportAudioSampleRate, 1)
	f3WAV := meetingworkspace.EncodePCM16WAV(bytes.Repeat([]byte{0x33, 0x00}, 5*meetingworkspace.ExportAudioSampleRate), meetingworkspace.ExportAudioSampleRate, 1)

	objects, err := artifactstore.NewLocalStore(env.artifactRoot, 16<<20)
	if err != nil {
		t.Fatalf("open artifact store: %v", err)
	}
	putObj := func(key string, data []byte) string {
		t.Helper()
		sum := sha256.Sum256(data)
		if _, _, err := objects.PutIfAbsent(ctx, key, bytes.NewReader(data), int64(len(data)), sum); err != nil {
			t.Fatalf("put artifact %s: %v", key, err)
		}
		return hex.EncodeToString(sum[:])
	}
	seg0Hex := putObj(seg0Key, seg0WAV)
	seg1Hex := putObj(seg1Key, seg1WAV)
	f3Seg0Hex := putObj(f3Seg0Key, f3WAV)
	f3DocHex := putObj(f3DocObjKey, f3WAV)

	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Slice 2 Shared Room', $3)`, roomID, acmeTenant, aliceActorID)
	mustExec(`
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, now() - interval '20 days', 'ep_alice_s2'),
		       ($1, $2, $4, 'member', $3, now() - interval '20 days', 'ep_bob_s2')
	`, roomID, acmeTenant, aliceActorID, bobActorID)
	mustExec(`
		INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
		VALUES ('vs_s2_main', $1, $2, $3, 'closed', 'hardware_control', 's2-main', 's2-pub', now() - interval '10 days'),
		       ('vs_s2_f3', $1, $2, $4, 'closed', 'hardware_control', 's2-f3', 's2-f3-pub', now() - interval '2 hours')
	`, acmeTenant, roomID, aliceActorID, bobActorID)
	mustExec(`
		INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES
			('doc_s2_tr', $1, 'Transcript', 'markdown', $2, 'human', $2, 'human', 'active'),
			('doc_s2_seg0', $1, 'Seg 0 WAV', 'file', $2, 'human', $2, 'human', 'active'),
			('doc_s2_seg1_priv', $1, $3, 'file', $2, 'human', $2, 'human', 'active'),
			('doc_s2_f3_tr', $1, 'F3 Transcript', 'markdown', $2, 'human', $2, 'human', 'active'),
			('doc_s2_f3_room', $1, 'F3 Room Audio', 'file', $2, 'human', $2, 'human', 'active')
	`, acmeTenant, aliceActorID, secretFile)
	mustExec(`
		INSERT INTO document_versions(
			id, tenant_id, document_id, version_number, filename, representation_format,
			media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id
		) VALUES
			('dver_s2_tr', $1, 'doc_s2_tr', 1, 'transcript.md', 'markdown', 'text/markdown', 64, repeat('a', 64), 'object_77777777777777777777777777777777', 'ordinary_upload', $2),
			('dver_s2_seg0', $1, 'doc_s2_seg0', 1, 'segment-0-60s.wav', 'file', 'audio/wav', $3, $4, $5, 'ordinary_upload', $2),
			('dver_s2_seg1_priv', $1, 'doc_s2_seg1_priv', 1, $6, 'file', 'audio/wav', $7, $8, $9, 'ordinary_upload', $2),
			('dver_s2_f3_tr', $1, 'doc_s2_f3_tr', 1, 'f3.md', 'markdown', 'text/markdown', 64, repeat('b', 64), 'object_66666666666666666666666666666666', 'ordinary_upload', $2),
			('dver_s2_f3_room', $1, 'doc_s2_f3_room', 1, 'f3-room.wav', 'file', 'audio/wav', $10, $11, $12, 'ordinary_upload', $2)
	`, acmeTenant, aliceActorID,
		int64(len(seg0WAV)), seg0Hex, seg0Key,
		secretFile, int64(len(seg1WAV)), seg1Hex, seg1Key,
		int64(len(f3WAV)), f3DocHex, f3DocObjKey)
	mustExec(`
		INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, status)
		VALUES ('dcb_s2_f3_room', $1, 'doc_s2_f3_room', 'room', $2, 'active')
	`, acmeTenant, roomID)

	oldAt := time.Now().UTC().Add(-10 * 24 * time.Hour)
	mustExec(`
		INSERT INTO capture_sessions(
			id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
			requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
			source_audio_document_id, source_audio_document_version_id,
			transcript_document_id, transcript_document_version_id, created_at, updated_at
		) VALUES (
			$1, $2, $3, $4, 'finalized', 'vs_s2_main',
			0, 0, 60000,
			'doc_s2_seg0', 'dver_s2_seg0',
			'doc_s2_tr', 'dver_s2_tr', $5, $5
		)
	`, meetingID, acmeTenant, roomID, aliceActorID, oldAt)
	mustExec(`
		INSERT INTO capture_sessions(
			id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
			requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
			transcript_document_id, transcript_document_version_id, created_at, updated_at
		) VALUES (
			$1, $2, $3, $4, 'finalized', 'vs_s2_f3',
			0, 0, 15000,
			'doc_s2_f3_tr', 'dver_s2_f3_tr', now() - interval '2 hours', now() - interval '2 hours'
		)
	`, meetingF3, acmeTenant, roomID, bobActorID)
	mustExec(`
		INSERT INTO capture_media_outputs(
			id, capture_session_id, purpose, range_digest, object_key,
			filename, media_type, duration_ms, size_bytes, sha256
		) VALUES ('cmo_s2_f3_0', $1, 'final', $2, $3, 'f3.m4a', 'audio/mp4', 15000, $4, $2)
	`, meetingF3, f3Seg0Hex, f3Seg0Key, int64(len(f3WAV)))
	mustExec(`
		INSERT INTO voice_transcript_segments(
			id, event_id, voice_session_id, capture_session_id, media_epoch, lane,
			start_offset_ms, end_offset_ms, text, normalized_text, kind, speaker_id, seq
		) VALUES (
			'vseg_s2_0', 'ev_s2_0', 'vs_s2_main', $1, 0, 'live',
			50000, 59000, 'Tail of original sixty second recording.', 'tail of original sixty second recording.', 'speech', 'spk_1',
			nextval('public.voice_transcript_segment_seq')
		)
	`, meetingID)

	const privateMemo = "SLICE2_PRIVATE_MEMO_MUST_SURVIVE_9911"
	status, _, body = env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/me/meetings/"+meetingID+"/memo", map[string]any{
		"memo_markdown":    privateMemo,
		"expected_version": 0,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("PUT memo status=%d body=%s", status, body)
	}

	// 3. Alice resumes & completes 45s continuation segment using Alice's private audio doc.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/resume-capture", map[string]any{
		"complete":                  true,
		"duration_ms":               45000,
		"audio_document_version_id": "dver_s2_seg1_priv",
		"transcript_segments": []map[string]any{
			{"start_offset_ms": 1000, "end_offset_ms": 14000, "speaker_id": "spk_2", "text": "Opening of forty-five second continuation."},
		},
	}, "s2-http-resume-60-45")
	if status != http.StatusOK {
		t.Fatalf("POST resume-capture 45s status=%d body=%s", status, body)
	}
	var resumeRes httpapi.ResumeMeetingCaptureResult
	if err := json.Unmarshal(body, &resumeRes); err != nil || len(resumeRes.CaptureSegments) != 2 || resumeRes.MeetingTimelineDurationMs != 105_000 {
		t.Fatalf("unexpected resume response: %+v err=%v", resumeRes, err)
	}

	// 4. F4 HTTP verification: Bob can read GET /transcript and start a resume on meetingID,
	// but MUST NEVER see Alice's private continuation filename or doc/version IDs!
	status, _, bobTrBody := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/meetings/"+meetingID+"/transcript", nil, "")
	if status != http.StatusOK {
		t.Fatalf("Bob GET transcript status=%d body=%s", status, bobTrBody)
	}
	if strings.Contains(string(bobTrBody), secretFile) || strings.Contains(string(bobTrBody), "doc_s2_seg1_priv") || strings.Contains(string(bobTrBody), "dver_s2_seg1_priv") {
		t.Fatalf("F4 HTTP METADATA LEAK on GET /transcript for Bob: %s", bobTrBody)
	}

	// 5. F3 HTTP verification: Bob binds room audio doc in step 1 -> room binding revoked -> step 2 omitting audio -> 403 FORBIDDEN!
	status, _, f3StartBody := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingF3+"/resume-capture", map[string]any{
		"audio_document_version_id": "dver_s2_f3_room",
		"duration_ms":               5000,
	}, "s2-http-f3-step1")
	if status != http.StatusOK {
		t.Fatalf("F3 step 1 status=%d body=%s", status, f3StartBody)
	}
	var f3StartRes httpapi.ResumeMeetingCaptureResult
	if err := json.Unmarshal(f3StartBody, &f3StartRes); err != nil {
		t.Fatal(err)
	}
	mustExec(`UPDATE document_context_bindings SET status='suspended', access_epoch = access_epoch + 1 WHERE id='dcb_s2_f3_room'`)
	status, _, f3CompBody := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingF3+"/resume-capture/"+f3StartRes.Segment.SegmentId+"/complete", map[string]any{
		"transcript_segments": []map[string]any{
			{"start_offset_ms": 1000, "end_offset_ms": 3000, "speaker_id": "spk_1", "text": "F3_SHOULD_REJECT"},
		},
	}, "s2-http-f3-step2")
	if status != http.StatusForbidden {
		t.Fatalf("F3 HTTP expected 403 Forbidden after room binding revoked, got status=%d body=%s", status, f3CompBody)
	}

	// 6. Real #1937 POST /audio-export trimming [50s, 75s) across seg 0 (60s) + seg 1 (45s) -> exact 25,000 ms WAV + WebVTT!
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/audio-export", map[string]any{
		"ranges": []map[string]any{{"start_offset_ms": 50000, "end_offset_ms": 75000}},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("POST audio-export status=%d body=%s", status, body)
	}
	var exportRes httpapi.ExportMeetingAudioClipResult
	if err := json.Unmarshal(body, &exportRes); err != nil || exportRes.DurationMs != 25_000 || len(exportRes.Slices) != 2 {
		t.Fatalf("unexpected audio-export response: %+v err=%v", exportRes, err)
	}
	wavBytes, err := base64.StdEncoding.DecodeString(exportRes.WavBase64)
	if err != nil {
		t.Fatalf("decode wav_base64: %v", err)
	}
	wantPCMBytes := 25 * meetingworkspace.ExportAudioSampleRate * 2
	if len(wavBytes) != 44+wantPCMBytes || int(binary.LittleEndian.Uint32(wavBytes[40:44])) != wantPCMBytes {
		t.Fatalf("unexpected exported WAV size: len=%d want=%d", len(wavBytes), 44+wantPCMBytes)
	}
	pcmOut := wavBytes[44:]
	boundary := 10 * meetingworkspace.ExportAudioSampleRate * 2
	if pcmOut[0] != 0x11 || pcmOut[boundary-2] != 0x11 || pcmOut[boundary] != 0x22 || pcmOut[len(pcmOut)-2] != 0x22 {
		t.Fatalf("cross-segment PCM boundary mismatch at byte %d", boundary)
	}
	if !strings.Contains(exportRes.Webvtt, "WEBVTT") || !strings.Contains(exportRes.Webvtt, "00:00.000 --> 00:25.000") {
		t.Fatalf("unexpected aligned WebVTT:\n%s", exportRes.Webvtt)
	}

	// 7. Internal Memory effective transcript endpoint returns merged transcript + verified X-Content-SHA256.
	effReq, err := http.NewRequestWithContext(ctx, http.MethodGet,
		env.server.URL+"/v0/memory/fetch_session/tenants/"+acmeTenant+"/captures/"+meetingID+"/transcript?owner_actor_id="+aliceActorID, nil)
	if err != nil {
		t.Fatal(err)
	}
	effReq.Header.Set("Authorization", "Bearer "+teamHubInternalToken)
	effResp, err := env.server.Client().Do(effReq)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = effResp.Body.Close() }()
	if effResp.StatusCode != http.StatusOK {
		t.Fatalf("GET effective transcript status=%d", effResp.StatusCode)
	}
	effBytes, _ := io.ReadAll(effResp.Body)
	effSum := sha256.Sum256(effBytes)
	if gotSha := effResp.Header.Get("X-Content-SHA256"); gotSha != hex.EncodeToString(effSum[:]) {
		t.Fatalf("X-Content-SHA256 mismatch: got=%q want=%q", gotSha, hex.EncodeToString(effSum[:]))
	}
	if !strings.Contains(string(effBytes), "--- Resumed Capture Segment 1 ---") {
		t.Fatalf("effective transcript missing continuation divider:\n%s", string(effBytes))
	}

	// 8. Retranscribe: unconfirmed -> 400 CONFIRMATION_REQUIRED; confirmed -> 200 preserving private memo!
	if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/retranscribe", map[string]any{
		"confirm_replace_transcript": false,
	}, "s2-http-retranscribe-01"); status != http.StatusBadRequest || !strings.Contains(string(body), "CONFIRMATION_REQUIRED") {
		t.Fatalf("expected 400 CONFIRMATION_REQUIRED, got status=%d body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/retranscribe", map[string]any{
		"confirm_replace_transcript": true,
	}, "s2-http-retranscribe-01")
	if status != http.StatusOK {
		t.Fatalf("POST retranscribe status=%d body=%s", status, body)
	}
	var retResp httpapi.RetranscribeMeetingResult
	if err := json.Unmarshal(body, &retResp); err != nil || !retResp.MemoPreserved || retResp.RetranscribeCount != 1 || sttCalls.Load() != 1 || lastVocabCount.Load() != 2 || lastSpokenCount.Load() != 2 {
		t.Fatalf("unexpected retranscribe response: %+v stt=%d vocab=%d spoken=%d err=%v", retResp, sttCalls.Load(), lastVocabCount.Load(), lastSpokenCount.Load(), err)
	}
	status, _, memoBody := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/meetings/"+meetingID+"/memo", nil, "")
	if status != http.StatusOK || !strings.Contains(string(memoBody), privateMemo) {
		t.Fatalf("private memo corrupted after retranscribe: status=%d body=%s", status, memoBody)
	}

	// 9. Run real audio retention sweep after backdating segment 1 past 7d -> deletes audio & triggers 409 AUDIO_NOT_RETAINED!
	mustExec(`UPDATE meeting_capture_segments SET ended_at=$2, updated_at=$2 WHERE meeting_capture_session_id=$1`, meetingID, oldAt.Add(time.Hour))
	sweepRep, sweepErr := application.SweepMeetingAudioRetentionAtForTest(ctx, time.Now().UTC())
	if sweepErr != nil || sweepRep.Deleted < 1 {
		t.Fatalf("SweepMeetingAudioRetentionAtForTest failed: report=%+v err=%v", sweepRep, sweepErr)
	}
	status, _, retStatusBody := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/audio-retention", nil, "")
	var arStatus httpapi.MeetingAudioRetentionStatus
	if status != http.StatusOK || json.Unmarshal(retStatusBody, &arStatus) != nil || arStatus.AudioRetained || arStatus.AudioDeletedAt == nil {
		t.Fatalf("expected audio deleted after sweep: status=%d body=%s", status, retStatusBody)
	}
	if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/retranscribe", map[string]any{
		"confirm_replace_transcript": true,
	}, "s2-http-retranscribe-after-del"); status != http.StatusConflict || !strings.Contains(string(body), "AUDIO_NOT_RETAINED") {
		t.Fatalf("expected 409 AUDIO_NOT_RETAINED after sweep, got status=%d body=%s", status, body)
	}
	if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/resume-capture", map[string]any{}, "s2-http-resume-after-del"); status != http.StatusConflict || !strings.Contains(string(body), "AUDIO_NOT_RETAINED") {
		t.Fatalf("expected 409 AUDIO_NOT_RETAINED on resume after sweep, got status=%d body=%s", status, body)
	}
}
