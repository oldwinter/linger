package integration_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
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
