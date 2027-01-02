package integration_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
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
