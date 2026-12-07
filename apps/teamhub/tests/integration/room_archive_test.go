package integration_test

import (
	"net/http"
	"net/url"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestRoomArchivePermissionsSubtypesIdempotencyAndEvents(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemAgentEnv(t)
	bob := seedPeerHuman(t, env)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID := createPrivateRoom(t, env, alice, "Archive Permissions "+suffix, "archive-perm-room-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob status=%d body=%s", status, body)
	}
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add agent status=%d body=%s", status, body)
	}

	// Missing boolean body is rejected with 400 INVALID_REQUEST.
	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/archive", map[string]any{}, ""); status != http.StatusBadRequest || !containsJSONText(body, "INVALID_REQUEST") {
		t.Fatalf("empty body status=%d body=%s", status, body)
	}

	// Non-owner member is rejected with 403 ROOM_OWNER_REQUIRED.
	if status, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+roomID+"/archive", map[string]any{"archived": true}, ""); status != http.StatusForbidden || !containsJSONText(body, "ROOM_OWNER_REQUIRED") {
		t.Fatalf("non-owner archive status=%d body=%s", status, body)
	}

	// Thread cannot be archived independently (409 THREAD_ROOM_IMMUTABLE).
	rootMsgID := createArchiveTestMessage(t, env, alice, roomID, "Root for thread "+suffix, "archive-thread-root-"+suffix)
	threadStatus, _, threadBody := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages/"+rootMsgID+"/thread", nil, "")
	if threadStatus != http.StatusCreated {
		t.Fatalf("create thread status=%d body=%s", threadStatus, threadBody)
	}
	var threadResp struct {
		Room httpapi.Room `json:"room"`
	}
	decode(t, threadBody, &threadResp)
	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+threadResp.Room.Id+"/archive", map[string]any{"archived": true}, ""); status != http.StatusConflict || !containsJSONText(body, "THREAD_ROOM_IMMUTABLE") {
		t.Fatalf("thread archive status=%d body=%s", status, body)
	}

	// Work Room cannot be archived independently (409 ROOM_IS_MANAGED).
	item := createLinkedWorkItem(t, env, alice, "archive-managed-"+suffix, "")
	workRoomID := createWorkRoomFixture(t, env, alice, item.ID, "Managed Archive Room "+suffix)
	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+workRoomID+"/archive", map[string]any{"archived": true}, ""); status != http.StatusConflict || !containsJSONText(body, "ROOM_IS_MANAGED") {
		t.Fatalf("work room archive status=%d body=%s", status, body)
	}

	// Active Direct Room cannot be archived (409 DIRECT_ROOM_IMMUTABLE).
	directStatus, _, directBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/direct-rooms", map[string]any{
		"peer_actor_id": "actor_acme_official",
	}, "")
	if directStatus != http.StatusOK && directStatus != http.StatusCreated {
		t.Fatalf("open direct room status=%d body=%s", directStatus, directBody)
	}
	var directRoom httpapi.Room
	decode(t, directBody, &directRoom)
	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+directRoom.Id+"/archive", map[string]any{"archived": true}, ""); status != http.StatusConflict || !containsJSONText(body, "DIRECT_ROOM_IMMUTABLE") {
		t.Fatalf("active direct room archive status=%d body=%s", status, body)
	}

	// Owner archives the Room: sets archived_at, emits room.updated, preserves memberships and history.
	updatedBefore := countRows(t, env, "select count(*) from room_events where room_id=$1 and event_type='room.updated'", roomID)
	status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/archive", map[string]any{"archived": true}, "")
	if status != http.StatusOK {
		t.Fatalf("archive status=%d body=%s", status, body)
	}
	var archivedRoom httpapi.Room
	decode(t, body, &archivedRoom)
	if archivedRoom.ArchivedAt == nil {
		t.Fatalf("expected archived_at to be set: %s", body)
	}
	if got := countRows(t, env, "select count(*) from room_events where room_id=$1 and event_type='room.updated'", roomID); got != updatedBefore+1 {
		t.Fatalf("room.updated events after archive=%d want=%d", got, updatedBefore+1)
	}
	if got := countRows(t, env, "select count(*) from room_members where room_id=$1", roomID); got != 3 {
		t.Fatalf("memberships after archive=%d want=3", got)
	}

	// Repeat archive is idempotent: preserves original archived_at and emits no extra event.
	time.Sleep(15 * time.Millisecond)
	status, _, body = env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/archive", map[string]any{"archived": true}, "")
	if status != http.StatusOK {
		t.Fatalf("repeat archive status=%d body=%s", status, body)
	}
	var repeatArchived httpapi.Room
	decode(t, body, &repeatArchived)
	if repeatArchived.ArchivedAt == nil || !repeatArchived.ArchivedAt.Equal(*archivedRoom.ArchivedAt) {
		t.Fatalf("repeat archive changed archived_at: first=%v repeat=%v", archivedRoom.ArchivedAt, repeatArchived.ArchivedAt)
	}
	if got := countRows(t, env, "select count(*) from room_events where room_id=$1 and event_type='room.updated'", roomID); got != updatedBefore+1 {
		t.Fatalf("repeat archive emitted extra room.updated: got=%d want=%d", got, updatedBefore+1)
	}

	// Non-owner member cannot restore either (403 ROOM_OWNER_REQUIRED).
	if status, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+roomID+"/archive", map[string]any{"archived": false}, ""); status != http.StatusForbidden || !containsJSONText(body, "ROOM_OWNER_REQUIRED") {
		t.Fatalf("non-owner restore status=%d body=%s", status, body)
	}

	// Owner restores the Room: clears archived_at and emits room.updated.
	status, _, body = env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/archive", map[string]any{"archived": false}, "")
	if status != http.StatusOK {
		t.Fatalf("restore status=%d body=%s", status, body)
	}
	var restoredRoom httpapi.Room
	decode(t, body, &restoredRoom)
	if restoredRoom.ArchivedAt != nil {
		t.Fatalf("expected archived_at cleared after restore: %s", body)
	}
	if got := countRows(t, env, "select count(*) from room_events where room_id=$1 and event_type='room.updated'", roomID); got != updatedBefore+2 {
		t.Fatalf("room.updated events after restore=%d want=%d", got, updatedBefore+2)
	}

	// Repeat restore is idempotent and emits no extra event.
	status, _, body = env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/archive", map[string]any{"archived": false}, "")
	if status != http.StatusOK {
		t.Fatalf("repeat restore status=%d body=%s", status, body)
	}
	if got := countRows(t, env, "select count(*) from room_events where room_id=$1 and event_type='room.updated'", roomID); got != updatedBefore+2 {
		t.Fatalf("repeat restore emitted extra room.updated: got=%d want=%d", got, updatedBefore+2)
	}

	// An archived Room can still be permanently deleted by its owner.
	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/archive", map[string]any{"archived": true}, ""); status != http.StatusOK {
		t.Fatalf("re-archive status=%d body=%s", status, body)
	}
	if status, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+roomID, nil, ""); status != http.StatusNoContent {
		t.Fatalf("delete archived room status=%d body=%s", status, body)
	}
}

func TestRoomArchiveReadOnlyGuardsUnreadSuppressionAndSearchVisibility(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID := createPrivateRoom(t, env, alice, "Archive Search "+suffix, "archive-search-room-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob status=%d body=%s", status, body)
	}
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add agent status=%d body=%s", status, body)
	}

	// Alice posts a conversation message mentioning Bob and opens an existing Thread.
	token := "archive_findable_" + suffix
	status, _, msgBody := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": "@bob " + token,
		"segments": []map[string]any{
			{"type": "reference", "content": "@bob", "target": "actor_acme_bob", "target_type": "user"},
			{"type": "text", "content": " " + token},
		},
	}, "archive-mention-msg-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create mention msg status=%d body=%s", status, msgBody)
	}
	var rootMsg httpapi.Message
	decode(t, msgBody, &rootMsg)

	// Open an existing Thread and post a reply before archiving.
	threadStatus, _, threadBody := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages/"+rootMsg.Id+"/thread", nil, "")
	if threadStatus != http.StatusCreated {
		t.Fatalf("create thread status=%d body=%s", threadStatus, threadBody)
	}
	var threadResp struct {
		Room httpapi.Room `json:"room"`
	}
	decode(t, threadBody, &threadResp)
	threadToken := "archive_thread_findable_" + suffix
	env.createMessage(alice, threadResp.Room.Id, threadToken, "archive-thread-reply-"+suffix)

	// Create a second message with no Thread yet so we can test new-thread blocking while archived.
	noThreadMsgID := createArchiveTestMessage(t, env, alice, roomID, "No thread yet "+suffix, "archive-no-thread-"+suffix)

	// Confirm Bob has unread count > 0 before archiving.
	listStatus, _, listBody := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/rooms", nil, "")
	if listStatus != http.StatusOK {
		t.Fatalf("bob list rooms status=%d body=%s", listStatus, listBody)
	}
	var beforePage httpapi.RoomPage
	decode(t, listBody, &beforePage)
	var bobBefore *httpapi.RoomListItem
	for i := range beforePage.Items {
		if beforePage.Items[i].Id == roomID {
			bobBefore = &beforePage.Items[i]
			break
		}
	}
	if bobBefore == nil || bobBefore.UnreadMessageCount == 0 || bobBefore.UnreadMentionCount == 0 {
		t.Fatalf("expected Bob unread counts before archive, got=%+v", bobBefore)
	}

	// Archive the Room.
	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/archive", map[string]any{"archived": true}, ""); status != http.StatusOK {
		t.Fatalf("archive status=%d body=%s", status, body)
	}

	// Bob's Room list now reports archived_at set and zero unread/mention counts.
	listStatus, _, listBody = env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/rooms", nil, "")
	if listStatus != http.StatusOK {
		t.Fatalf("bob list rooms after archive status=%d body=%s", listStatus, listBody)
	}
	var afterPage httpapi.RoomPage
	decode(t, listBody, &afterPage)
	var bobAfter *httpapi.RoomListItem
	for i := range afterPage.Items {
		if afterPage.Items[i].Id == roomID {
			bobAfter = &afterPage.Items[i]
			break
		}
	}
	if bobAfter == nil || bobAfter.ArchivedAt == nil {
		t.Fatalf("expected archived_at in Bob's room list, got=%+v", bobAfter)
	}
	if bobAfter.UnreadMessageCount != 0 || bobAfter.UnreadMentionCount != 0 {
		t.Fatalf("archived room leaked unread counts: msg=%d mention=%d", bobAfter.UnreadMessageCount, bobAfter.UnreadMentionCount)
	}

	// Sending a new message to the archived Room or its existing Thread returns 409 ROOM_ARCHIVED.
	if status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": "Blocked while archived",
		"segments":    []map[string]any{{"type": "text", "content": "Blocked while archived"}},
	}, "archive-blocked-msg-"+suffix); status != http.StatusConflict || !containsJSONText(body, "ROOM_ARCHIVED") {
		t.Fatalf("send in archived room status=%d body=%s", status, body)
	}
	if status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+threadResp.Room.Id+"/messages", map[string]any{
		"raw_message": "Blocked in archived thread",
		"segments":    []map[string]any{{"type": "text", "content": "Blocked in archived thread"}},
	}, "archive-blocked-thread-msg-"+suffix); status != http.StatusConflict || !containsJSONText(body, "ROOM_ARCHIVED") {
		t.Fatalf("send in archived thread status=%d body=%s", status, body)
	}

	// Creating a new Thread in an archived Room returns 409 ROOM_ARCHIVED, while opening an existing Thread succeeds.
	if status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages/"+noThreadMsgID+"/thread", nil, ""); status != http.StatusConflict || !containsJSONText(body, "ROOM_ARCHIVED") {
		t.Fatalf("create new thread in archived room status=%d body=%s", status, body)
	}
	if status, _, body := env.request(bob, http.MethodPost, "/v0/rooms/"+roomID+"/messages/"+rootMsg.Id+"/thread", nil, ""); status != http.StatusOK {
		t.Fatalf("open existing thread in archived room status=%d body=%s", status, body)
	} else {
		var opened struct {
			Room httpapi.Room `json:"room"`
		}
		decode(t, body, &opened)
		if opened.Room.ArchivedAt == nil {
			t.Fatalf("existing thread of archived room missing archived_at: %s", body)
		}
	}

	// Reading messages, members, and routines still succeeds for all members.
	if status, _, body := env.request(bob, http.MethodGet, "/v0/rooms/"+roomID+"/messages", nil, ""); status != http.StatusOK || !containsJSONText(body, token) {
		t.Fatalf("read archived room messages status=%d body=%s", status, body)
	}
	if status, _, body := env.request(bob, http.MethodGet, "/v0/rooms/"+roomID+"/routines", nil, ""); status != http.StatusOK {
		t.Fatalf("list archived room routines status=%d body=%s", status, body)
	}

	// Global message search still finds messages in both the archived Room and its Thread, exposing room.archived_at.
	searchStatus, _, searchBody := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/messages/search?"+url.Values{"q": {token}}.Encode(), nil, "")
	if searchStatus != http.StatusOK {
		t.Fatalf("search archived room message status=%d body=%s", searchStatus, searchBody)
	}
	var searchPage httpapi.MessageSearchPage
	decode(t, searchBody, &searchPage)
	if len(searchPage.Items) != 1 || searchPage.Items[0].Room.Id != roomID || searchPage.Items[0].Room.ArchivedAt == nil {
		t.Fatalf("expected archived room message hit with archived_at, got=%s", searchBody)
	}

	threadSearchStatus, _, threadSearchBody := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/messages/search?"+url.Values{"q": {threadToken}}.Encode(), nil, "")
	if threadSearchStatus != http.StatusOK {
		t.Fatalf("search archived thread message status=%d body=%s", threadSearchStatus, threadSearchBody)
	}
	var threadSearchPage httpapi.MessageSearchPage
	decode(t, threadSearchBody, &threadSearchPage)
	if len(threadSearchPage.Items) != 1 || threadSearchPage.Items[0].Room.ArchivedAt == nil {
		t.Fatalf("expected archived thread message hit with archived_at, got=%s", threadSearchBody)
	}

	// Knowledge/memory source views remain visible for archived Rooms and never classify them as deleted.
	if got := countRows(t, env, "select count(*) from memory_source.conversation_messages where room_id=$1 and id=$2", roomID, rootMsg.Id); got != 1 {
		t.Fatalf("archived room message missing from memory_source.conversation_messages: count=%d", got)
	}
	if got := countRows(t, env, "select count(*) from memory_source.deleted_rooms where room_id=$1", roomID); got != 0 {
		t.Fatalf("archived room appeared in memory_source.deleted_rooms: count=%d", got)
	}

	// Pending decisions in an archived Room are excluded from Needs You inbox counts.
	decisionMsgID := "msg_archive_dec_" + suffix
	decisionID := "dec_archive_" + suffix
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ($1, $2, $3, 'actor_acme_official', 'Approve archived?', '[{"type":"text","content":"Approve archived?"}]')
	`, decisionMsgID, acmeTenant, roomID); err != nil {
		t.Fatalf("seed decision message: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO message_cards (message_id, tenant_id, room_id, decision_owner_actor_id, card_type, intent)
		VALUES ($1, $2, $3, 'actor_acme_bob', 'personal_notice', 'decision_requested')
	`, decisionMsgID, acmeTenant, roomID); err != nil {
		t.Fatalf("seed decision card: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO decisions (id, tenant_id, room_id, message_id, kind, requested_by_actor_id, decider_actor_id, request, view, expires_at)
		VALUES ($1, $2, $3, $4, 'runtime_permission', 'actor_acme_official', 'actor_acme_bob', '{}'::jsonb, '{}'::jsonb, now() + interval '1 hour')
	`, decisionID, acmeTenant, roomID, decisionMsgID); err != nil {
		t.Fatalf("seed decision: %v", err)
	}
	q := store.New(env.pool)
	nowParam := pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
	if counts, err := q.CountNeedsYouInboxForHuman(t.Context(), store.CountNeedsYouInboxForHumanParams{
		Now:           nowParam,
		TenantID:      acmeTenant,
		CallerActorID: "actor_acme_bob",
	}); err != nil || counts.ActiveDecisions != 0 {
		t.Fatalf("archived room leaked into Needs You inbox count: counts=%+v err=%v", counts, err)
	}
	// Restoring the Room makes the open decision visible again.
	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/archive", map[string]any{"archived": false}, ""); status != http.StatusOK {
		t.Fatalf("restore room for inbox check status=%d body=%s", status, body)
	}
	if counts, err := q.CountNeedsYouInboxForHuman(t.Context(), store.CountNeedsYouInboxForHumanParams{
		Now:           nowParam,
		TenantID:      acmeTenant,
		CallerActorID: "actor_acme_bob",
	}); err != nil || counts.ActiveDecisions != 1 {
		t.Fatalf("restored room decision should appear in Needs You inbox: counts=%+v err=%v", counts, err)
	}
}

func TestRoomArchiveSuppressesRoutinesAndRestorePreventsBackfillStorm(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemAgentEnv(t)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID := env.createRoom(alice, acmeTenant, "Archive Routines "+suffix, "archive-routines-room-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add agent status=%d body=%s", status, body)
	}

	// Create one recurring Routine and one one-shot Routine.
	hours := 1
	status, _, rawRecurring := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":             "Hourly check",
		"instruction":      "Check status",
		"mention_actor_id": "actor_acme_official",
		"cadence":          map[string]any{"kind": "every_n_hours", "timezone": "UTC", "interval_hours": hours},
	}, "archive-rec-routine-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create recurring routine status=%d body=%s", status, rawRecurring)
	}
	var recurring reminder.Reminder
	decode(t, rawRecurring, &recurring)

	futureOnce := time.Now().UTC().Add(30 * time.Minute).Truncate(time.Second)
	status, _, rawOnce := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":        "One-shot reminder",
		"instruction": "Ping once",
		"cadence":     map[string]any{"kind": "once", "timezone": "UTC", "run_at": futureOnce.Format(time.RFC3339)},
	}, "archive-once-routine-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create once routine status=%d body=%s", status, rawOnce)
	}
	var oneShot reminder.Reminder
	decode(t, rawOnce, &oneShot)

	// Archive the Room.
	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/archive", map[string]any{"archived": true}, ""); status != http.StatusOK {
		t.Fatalf("archive room status=%d body=%s", status, body)
	}

	// Creating, updating, or manually running a Routine while archived returns 409 ROOM_ARCHIVED.
	if status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":        "Blocked create",
		"instruction": "Should fail",
		"cadence":     map[string]any{"kind": "every_n_hours", "timezone": "UTC", "interval_hours": 1},
	}, "archive-blocked-routine-"+suffix); status != http.StatusConflict || !containsJSONText(body, "ROOM_ARCHIVED") {
		t.Fatalf("create routine in archived room status=%d body=%s", status, body)
	}
	if status, _, body := env.request(alice, http.MethodPatch, "/v0/routines/"+recurring.ID, map[string]any{
		"expected_revision": recurring.Revision,
		"name":              "Blocked edit",
	}, ""); status != http.StatusConflict || !containsJSONText(body, "ROOM_ARCHIVED") {
		t.Fatalf("patch routine in archived room status=%d body=%s", status, body)
	}
	if status, _, body := env.request(alice, http.MethodPost, "/v0/routines/"+recurring.ID+"/run", nil, ""); status != http.StatusConflict || !containsJSONText(body, "ROOM_ARCHIVED") {
		t.Fatalf("run routine in archived room status=%d body=%s", status, body)
	}

	// Move both Routines' next_run_at into the past to simulate time passing while archived.
	pastRecurring := time.Now().UTC().Add(-6 * time.Hour).Truncate(time.Microsecond)
	pastOnce := time.Now().UTC().Add(-2 * time.Hour).Truncate(time.Microsecond)
	if _, err := env.pool.Exec(t.Context(), `UPDATE room_reminders SET next_run_at=$2 WHERE id=$1`, recurring.ID, pastRecurring); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `UPDATE room_reminders SET next_run_at=$2, run_at=$2 WHERE id=$1`, oneShot.ID, pastOnce); err != nil {
		t.Fatal(err)
	}

	// Overdue sweep query excludes archived Rooms, and even an existing due job must not fire while archived.
	overdueRows, err := store.New(env.pool).ListOverdueRoomReminderOccurrences(t.Context())
	if err != nil {
		t.Fatalf("list overdue occurrences: %v", err)
	}
	for _, row := range overdueRows {
		if row.ID == recurring.ID || row.ID == oneShot.ID {
			t.Fatalf("archived Room routine leaked into overdue sweep: %+v", row)
		}
	}
	duplicateReminderOccurrenceJob(t, env, recurring.ID)
	duplicateReminderOccurrenceJob(t, env, oneShot.ID)
	for _, fired := range runReminderWorker(t, env) {
		if fired.ReminderID == recurring.ID || fired.ReminderID == oneShot.ID {
			t.Fatalf("archived Room routine fired while archived: %+v", fired)
		}
	}

	// Restore the Room: recurring Routine must advance to a future slot without firing,
	// and expired one-shot Routine must close out without firing.
	restoreTime := time.Now().UTC()
	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/archive", map[string]any{"archived": false}, ""); status != http.StatusOK {
		t.Fatalf("restore room status=%d body=%s", status, body)
	}

	var recurringEnabled bool
	var recurringNext time.Time
	if err := env.pool.QueryRow(t.Context(), `SELECT enabled, next_run_at FROM room_reminders WHERE id=$1`, recurring.ID).Scan(&recurringEnabled, &recurringNext); err != nil {
		t.Fatalf("read restored recurring routine: %v", err)
	}
	if !recurringEnabled || !recurringNext.After(restoreTime) {
		t.Fatalf("restored recurring routine should be enabled with future next_run_at: enabled=%v next=%v restoreTime=%v", recurringEnabled, recurringNext, restoreTime)
	}

	var onceEnabled bool
	var onceNext *time.Time
	var onceLastStatus *string
	if err := env.pool.QueryRow(t.Context(), `SELECT enabled, next_run_at, last_fire_status FROM room_reminders WHERE id=$1`, oneShot.ID).Scan(&onceEnabled, &onceNext, &onceLastStatus); err != nil {
		t.Fatalf("read restored one-shot routine: %v", err)
	}
	if onceEnabled || onceNext != nil || onceLastStatus == nil || *onceLastStatus != "skipped_closed" {
		t.Fatalf("expired one-shot routine should close cleanly on restore: enabled=%v next=%v status=%v", onceEnabled, onceNext, onceLastStatus)
	}

	// Running the worker right after restore must not produce a backfill storm.
	for _, fired := range runReminderWorker(t, env) {
		if fired.ReminderID == recurring.ID || fired.ReminderID == oneShot.ID {
			t.Fatalf("restored Room routine backfilled immediately: %+v", fired)
		}
	}

	// Verify sending messages works again after restore.
	env.createMessage(alice, roomID, "Back in action "+suffix, "archive-restored-msg-"+suffix)
}

func TestRoomArchiveAllowsInactiveDirectRoomAfterPeerAgentDeleted(t *testing.T) {
	allowParallelIntegrationTest(t)
	agentManagement := &recordingAgentManagement{}
	env, alice := newAgentRegistrationEnv(t, agentManagement)
	bob := seedPeerHuman(t, env)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	seedOwnedFixtureComputer(t, env.pool, "computer_fixture_alice", acmeTenant, "actor_acme_alice")

	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":             "Archivable peer " + suffix,
		"instructions":     "Answer directly.",
		"runtime":          fixtureRuntimeOn("computer_fixture_alice", "gpt-5"),
		"visibility_scope": "workspace",
	}, "archive-direct-agent-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create Agent status=%d body=%s", status, body)
	}
	var agent struct {
		Actor struct {
			ID string `json:"id"`
		} `json:"actor"`
	}
	decode(t, body, &agent)

	// Bob opens a Direct Room with Alice's workspace-visible Agent.
	status, _, body = env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/direct-rooms", map[string]any{
		"peer_actor_id": agent.Actor.ID,
	}, "")
	if status != http.StatusCreated && status != http.StatusOK {
		t.Fatalf("bob open Direct Room status=%d body=%s", status, body)
	}
	var direct httpapi.Room
	decode(t, body, &direct)

	// Active Direct Room rejects archive.
	if status, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+direct.Id+"/archive", map[string]any{"archived": true}, ""); status != http.StatusConflict || !containsJSONText(body, "DIRECT_ROOM_IMMUTABLE") {
		t.Fatalf("active direct room archive status=%d body=%s", status, body)
	}

	// Alice deletes the Agent; Bob's Direct Room stays open as an inactive Direct Room.
	if status, _, body := env.request(alice, http.MethodDelete, "/v0/tenants/"+acmeTenant+"/agents/"+agent.Actor.ID, nil, ""); status != http.StatusNoContent {
		t.Fatalf("delete Agent status=%d body=%s", status, body)
	}

	// Bob can now archive and restore the inactive Direct Room.
	status, _, body = env.request(bob, http.MethodPut, "/v0/rooms/"+direct.Id+"/archive", map[string]any{"archived": true}, "")
	if status != http.StatusOK {
		t.Fatalf("archive inactive direct room status=%d body=%s", status, body)
	}
	var archivedDirect httpapi.Room
	decode(t, body, &archivedDirect)
	if archivedDirect.ArchivedAt == nil {
		t.Fatalf("expected archived_at on archived inactive direct room: %s", body)
	}

	status, _, body = env.request(bob, http.MethodPut, "/v0/rooms/"+direct.Id+"/archive", map[string]any{"archived": false}, "")
	if status != http.StatusOK {
		t.Fatalf("restore inactive direct room status=%d body=%s", status, body)
	}
	var restoredDirect httpapi.Room
	decode(t, body, &restoredDirect)
	if restoredDirect.ArchivedAt != nil {
		t.Fatalf("expected archived_at cleared on restored inactive direct room: %s", body)
	}
}

func TestRoomArchiveSuppressesRoutineListenersAndResumesSafely(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemAgentEnv(t)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID := env.createRoom(alice, acmeTenant, "Archive Listener "+suffix, "archive-listener-room-"+suffix)
	status, _, rawRoutine := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":        "Listener routine",
		"instruction": "Handle event",
		"cadence":     map[string]any{"kind": "every_n_hours", "timezone": "UTC", "interval_hours": 1},
	}, "archive-listener-routine-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create listener routine status=%d body=%s", status, rawRoutine)
	}
	var routine reminder.Reminder
	decode(t, rawRoutine, &routine)

	listenerID := "lstr_0123456789abcdef0123456789abcdef"
	pastPoll := time.Now().UTC().Add(-2 * time.Hour)
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO room_routine_listeners (
			id, tenant_id, room_id, routine_id, ordinal, kind, connection_id,
			poll_interval_seconds, poll_next_at
		) VALUES (
			$1, $2, $3, $4, 1, 'gmail', 'conn_archive_test',
			300, $5
		)
	`, listenerID, acmeTenant, roomID, routine.ID, pastPoll); err != nil {
		t.Fatalf("seed listener: %v", err)
	}

	// Archive the Room: due listener poll query and listener lookup must skip archived Rooms.
	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/archive", map[string]any{"archived": true}, ""); status != http.StatusOK {
		t.Fatalf("archive room status=%d body=%s", status, body)
	}
	q := store.New(env.pool)
	due, err := q.ListDueListenerPolls(t.Context())
	if err != nil {
		t.Fatalf("list due listener polls: %v", err)
	}
	for _, row := range due {
		if row.ID == listenerID {
			t.Fatalf("archived room listener leaked into ListDueListenerPolls")
		}
	}
	if _, err := q.GetRoomRoutineListener(t.Context(), listenerID); err == nil {
		t.Fatalf("expected GetRoomRoutineListener to hide archived room listener")
	}

	// Restore the Room: listener becomes visible again and poll_next_at is pushed forward to avoid a stale burst.
	restoreTime := time.Now().UTC()
	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/archive", map[string]any{"archived": false}, ""); status != http.StatusOK {
		t.Fatalf("restore room status=%d body=%s", status, body)
	}
	resumed, err := q.GetRoomRoutineListener(t.Context(), listenerID)
	if err != nil {
		t.Fatalf("get restored listener: %v", err)
	}
	if !resumed.PollNextAt.Valid || !resumed.PollNextAt.Time.After(restoreTime) {
		t.Fatalf("restored listener poll_next_at should be pushed into future: next=%v restoreTime=%v", resumed.PollNextAt, restoreTime)
	}
}

func createArchiveTestMessage(t *testing.T, env *testEnv, client *http.Client, roomID, bodyText, key string) string {
	t.Helper()
	status, _, body := env.request(client, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": bodyText,
		"segments":    []map[string]any{{"type": "text", "content": bodyText}},
	}, key)
	if status != http.StatusCreated {
		t.Fatalf("create message status=%d body=%s", status, body)
	}
	var msg httpapi.Message
	decode(t, body, &msg)
	return msg.Id
}
