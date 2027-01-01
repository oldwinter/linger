package meetingworkspace

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
)

func TestMeetingWorkspaceStateVersionTokens(t *testing.T) {
	t.Parallel()

	ts := time.Date(2026, 12, 29, 5, 0, 0, 123456789, time.UTC)

	// Memo state version tokens.
	emptyTok := MemoStateVersion(Memo{CaptureSessionID: "cap_1", Version: 0})
	if emptyTok != "mmemo1:0:0" {
		t.Fatalf("empty memo token = %q, want mmemo1:0:0", emptyTok)
	}
	if v, parsedTS, ok := ParseMemoStateVersion(emptyTok); !ok || v != 0 || parsedTS != nil {
		t.Fatalf("ParseMemoStateVersion(empty) = (%d, %v, %v)", v, parsedTS, ok)
	}
	v1Tok := MemoStateVersion(Memo{CaptureSessionID: "cap_1", Version: 3, UpdatedAt: &ts})
	if v, parsedTS, ok := ParseMemoStateVersion(v1Tok); !ok || v != 3 || parsedTS == nil || !parsedTS.Equal(ts) {
		t.Fatalf("ParseMemoStateVersion(v3) = (%d, %v, %v)", v, parsedTS, ok)
	}
	for _, bad := range []string{"", "mmemo1:0:123", "mmemo1:-1:0", "mtrans1:1:0", "mmemo1:01:0", "mmemo1:1:abc"} {
		if _, _, ok := ParseMemoStateVersion(bad); ok {
			t.Errorf("expected ParseMemoStateVersion(%q) to fail", bad)
		}
	}

	// Transcript state version tokens.
	t0 := TranscriptStateVersion(TranscriptWorkspace{CaptureSessionID: "cap_1", RevisionVersion: 0})
	if t0 != "mtrans1:0:0" {
		t.Fatalf("empty transcript token = %q", t0)
	}
	t2 := TranscriptStateVersion(TranscriptWorkspace{CaptureSessionID: "cap_1", RevisionVersion: 2, UpdatedAt: &ts})
	if v, parsedTS, ok := ParseTranscriptStateVersion(t2); !ok || v != 2 || parsedTS == nil || !parsedTS.Equal(ts) {
		t.Fatalf("ParseTranscriptStateVersion(v2) = (%d, %v, %v)", v, parsedTS, ok)
	}
	for _, bad := range []string{"", "mtrans1:0:1", "mmemo1:2:0", "mtrans1:-1:0"} {
		if _, _, ok := ParseTranscriptStateVersion(bad); ok {
			t.Errorf("expected ParseTranscriptStateVersion(%q) to fail", bad)
		}
	}

	// Speaker state version tokens.
	absentSpk := SpeakerStateVersion("speaker_0", nil)
	if absentSpk != "mspk1:speaker_0:absent" || !ValidSpeakerStateVersion("speaker_0", absentSpk) {
		t.Fatalf("unexpected absent speaker token: %q", absentSpk)
	}
	boundSpk := SpeakerStateVersion("speaker_0", &SpeakerBinding{
		SpeakerID:   "speaker_0",
		DisplayName: "Alice",
		IsSelf:      true,
		UpdatedAt:   &ts,
	})
	if !ValidSpeakerStateVersion("speaker_0", boundSpk) {
		t.Fatalf("expected valid bound speaker token: %q", boundSpk)
	}
	if ValidSpeakerStateVersion("speaker_1", boundSpk) {
		t.Fatalf("speaker token must not validate for a different speaker_id")
	}
	for _, bad := range []string{"", "mspk1:speaker_0:short", "mspk1:speaker_0:ZZZZZZZZZZZZZZZZ", "mmemo1:0:0"} {
		if ValidSpeakerStateVersion("speaker_0", bad) {
			t.Errorf("expected ValidSpeakerStateVersion(%q) to fail", bad)
		}
	}

	// Hide state version tokens.
	hideTok := HideStateVersion("cap_1", false, 2, 5)
	if hideTok != "mhide1:cap_1:0:2:5" || !ValidHideStateVersion("cap_1", hideTok) {
		t.Fatalf("unexpected hide token: %q", hideTok)
	}
	if ValidHideStateVersion("cap_2", hideTok) {
		t.Fatalf("hide token must not validate for a different capture_id")
	}
	for _, bad := range []string{"", "mhide1:cap_1:2:0:0", "mhide1:cap_1:0:-1:0", "mhide1:cap_1:0:01:0"} {
		if ValidHideStateVersion("cap_1", bad) {
			t.Errorf("expected ValidHideStateVersion(%q) to fail", bad)
		}
	}
}

func TestEncodeTranscriptRevisionSegmentsHTMLCap(t *testing.T) {
	t.Parallel()

	// 700,000 '<' runes stays below MaxTranscriptTotalRunes (1,000,000),
	// yet Go's json.Marshal HTML-escapes each '<' to "\u003c" (6 bytes),
	// expanding the JSON payload past the 4 MiB MaxTranscriptRevisionBytes cap.
	chunk := strings.Repeat("<", 20_000)
	segs := make([]StoredSegment, 35)
	for i := range segs {
		segs[i] = StoredSegment{
			ID:               fmt.Sprintf("seg_%d", i),
			SourceSegmentIDs: []string{fmt.Sprintf("seg_%d", i)},
			StartOffsetMS:    int64(i * 1000),
			EndOffsetMS:      int64((i + 1) * 1000),
			Text:             chunk,
		}
	}
	if _, err := EncodeTranscriptRevisionSegments(segs); !errors.Is(err, ErrInvalidTranscriptEdit) {
		t.Fatalf("EncodeTranscriptRevisionSegments HTML-escaped >4MiB err = %v, want ErrInvalidTranscriptEdit", err)
	}
}

type fakeAgentOpsRow struct {
	values []any
	err    error
}

func (r fakeAgentOpsRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	if len(dest) != len(r.values) {
		return fmt.Errorf("fakeAgentOpsRow: got %d destinations for %d values", len(dest), len(r.values))
	}
	for i, val := range r.values {
		if val != nil {
			reflect.ValueOf(dest[i]).Elem().Set(reflect.ValueOf(val))
		}
	}
	return nil
}

type fakeAgentOpsRows struct {
	pgx.Rows
	rows  [][]any
	index int
}

func (r *fakeAgentOpsRows) Close()     {}
func (r *fakeAgentOpsRows) Err() error { return nil }
func (r *fakeAgentOpsRows) Next() bool { return r.index < len(r.rows) }
func (r *fakeAgentOpsRows) Scan(dest ...any) error {
	row := r.rows[r.index]
	if len(dest) != len(row) {
		return fmt.Errorf("fakeAgentOpsRows: got %d destinations for %d values", len(dest), len(row))
	}
	for i, val := range row {
		if val != nil {
			reflect.ValueOf(dest[i]).Elem().Set(reflect.ValueOf(val))
		}
	}
	r.index++
	return nil
}

type fakeMeetingWorkspaceTx struct {
	pgx.Tx
	locks              []string
	events             []string
	isHidden           bool
	memoVersion        int32
	memoMarkdown       string
	revVersion         int32
	revHasEdits        bool
	revSegments        []StoredSegment
	origSpeakerIDs     []string
	autoSummarize      bool
	defaultTemplateID  string
	defaultLengthMode  string
	selfDisplayName    string
	selfDefaultSpeaker string
	selfWikiContact    string
	hideCalls          int
	memoInsertCalls    int
	memoUpdateCalls    int
	revInsertCalls     int
	revUpdateCalls     int
	now                time.Time
}

func (tx *fakeMeetingWorkspaceTx) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	switch {
	case strings.Contains(sql, "-- name: AcquireAdvisoryTransactionLock "):
		key := args[0].(string)
		tx.locks = append(tx.locks, key)
		tx.events = append(tx.events, "lock:"+key)
		return pgconn.NewCommandTag("SELECT 1"), nil
	case strings.Contains(sql, "-- name: ClearMeetingSelfSpeaker "),
		strings.Contains(sql, "-- name: MarkMeetingSummaryMemoFused "):
		return pgconn.NewCommandTag("UPDATE 1"), nil
	default:
		return pgconn.NewCommandTag(""), fmt.Errorf("unexpected Exec SQL: %s", sql)
	}
}

func (tx *fakeMeetingWorkspaceTx) Query(_ context.Context, sql string, _ ...any) (pgx.Rows, error) {
	ts := pgtype.Timestamptz{Time: tx.now, Valid: true}
	switch {
	case strings.Contains(sql, "-- name: ListMeetingOriginalTranscriptSegments "):
		rows := make([][]any, 0, len(tx.origSpeakerIDs))
		for i, spk := range tx.origSpeakerIDs {
			rows = append(rows, []any{
				fmt.Sprintf("orig_%d", i),
				fmt.Sprintf("evt_%d", i),
				"vs_1",
				pgtype.Text{String: "cap_1", Valid: true},
				int32(1),
				"mic",
				int64(i * 1000),
				int64((i + 1) * 1000),
				fmt.Sprintf("Line %d", i),
				fmt.Sprintf("line %d", i),
				"final",
				ts,
				pgtype.Text{String: spk, Valid: spk != ""},
				int64(i + 1),
				pgtype.Timestamptz{},
				pgtype.Text{},
			})
		}
		return &fakeAgentOpsRows{rows: rows}, nil
	case strings.Contains(sql, "-- name: ListMeetingSpeakerBindings "):
		return &fakeAgentOpsRows{}, nil
	default:
		return nil, fmt.Errorf("unexpected Query SQL: %s", sql)
	}
}

func (tx *fakeMeetingWorkspaceTx) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	ts := pgtype.Timestamptz{Time: tx.now, Valid: true}
	switch {
	case strings.Contains(sql, "-- name: AuthorizeMeetingWorkspaceCapture "):
		tx.events = append(tx.events, "authorize_capture")
		return fakeAgentOpsRow{values: []any{
			"cap_1", "tenant_1", "room_1", "Weekly Sync", "actor_1", "finalized",
			pgtype.Int8{}, pgtype.Int8{}, int64(0), pgtype.Text{String: "none", Valid: true}, []byte(nil), false,
			pgtype.Text{}, int64(0), pgtype.Timestamptz{}, pgtype.Timestamptz{},
			ts, ts, tx.isHidden,
		}}
	case strings.Contains(sql, "-- name: GetMeetingMemo "):
		if tx.memoVersion == 0 {
			return fakeAgentOpsRow{err: pgx.ErrNoRows}
		}
		return fakeAgentOpsRow{values: []any{
			"tenant_1", "actor_1", "cap_1", tx.memoMarkdown, tx.memoVersion, ts, ts,
		}}
	case strings.Contains(sql, "-- name: InsertMeetingMemoInitial "):
		tx.memoInsertCalls++
		tx.memoVersion = 1
		tx.memoMarkdown = args[3].(string)
		return fakeAgentOpsRow{values: []any{
			"tenant_1", "actor_1", "cap_1", tx.memoMarkdown, tx.memoVersion, ts, ts,
		}}
	case strings.Contains(sql, "-- name: UpdateMeetingMemoCAS "):
		tx.memoUpdateCalls++
		tx.memoVersion++
		tx.memoMarkdown = args[0].(string)
		return fakeAgentOpsRow{values: []any{
			"tenant_1", "actor_1", "cap_1", tx.memoMarkdown, tx.memoVersion, ts, ts,
		}}
	case strings.Contains(sql, "-- name: GetMeetingTranscriptRevision "):
		if tx.revVersion == 0 {
			return fakeAgentOpsRow{err: pgx.ErrNoRows}
		}
		raw, _ := json.Marshal(tx.revSegments)
		return fakeAgentOpsRow{values: []any{
			"tenant_1", "actor_1", "cap_1", raw, tx.revHasEdits, tx.revVersion, ts, ts,
		}}
	case strings.Contains(sql, "-- name: InsertMeetingTranscriptRevisionInitial "):
		tx.revInsertCalls++
		tx.revVersion = 1
		tx.revHasEdits = args[4].(bool)
		_ = json.Unmarshal(args[3].([]byte), &tx.revSegments)
		return fakeAgentOpsRow{values: []any{
			"tenant_1", "actor_1", "cap_1", args[3].([]byte), tx.revHasEdits, tx.revVersion, ts, ts,
		}}
	case strings.Contains(sql, "-- name: UpdateMeetingTranscriptRevisionCAS "):
		tx.revUpdateCalls++
		tx.revVersion++
		tx.revHasEdits = args[1].(bool)
		_ = json.Unmarshal(args[0].([]byte), &tx.revSegments)
		return fakeAgentOpsRow{values: []any{
			"tenant_1", "actor_1", "cap_1", args[0].([]byte), tx.revHasEdits, tx.revVersion, ts, ts,
		}}
	case strings.Contains(sql, "-- name: HideMeeting "):
		tx.hideCalls++
		tx.events = append(tx.events, "hide_meeting")
		tx.isHidden = true
		return fakeAgentOpsRow{values: []any{true}}
	case strings.Contains(sql, "-- name: UpsertMeetingSpeakerBinding "):
		return fakeAgentOpsRow{values: []any{
			"tenant_1", "actor_1", "cap_1", args[3].(string), args[4].(string),
			args[5].(pgtype.Text), args[6].(pgtype.Text), args[7].(bool), ts,
		}}
	case strings.Contains(sql, "-- name: GetMeetingWorkspacePreferences "):
		tx.events = append(tx.events, "read_prefs")
		return fakeAgentOpsRow{values: []any{
			"tenant_1", "actor_1", tx.autoSummarize, tx.defaultTemplateID, tx.defaultLengthMode,
			"", []byte("[]"), []byte("[]"),
			pgtype.Text{String: tx.selfDisplayName, Valid: tx.selfDisplayName != ""},
			pgtype.Text{String: tx.selfDefaultSpeaker, Valid: tx.selfDefaultSpeaker != ""},
			pgtype.Text{String: tx.selfWikiContact, Valid: tx.selfWikiContact != ""},
			ts, true,
		}}
	case strings.Contains(sql, "-- name: UpsertMeetingWorkspacePreferences "):
		tx.events = append(tx.events, "save_prefs")
		tx.autoSummarize = args[2].(bool)
		autoPrepare := args[3].(bool)
		tx.defaultTemplateID = args[4].(string)
		tx.defaultLengthMode = args[5].(string)
		tx.selfDisplayName = args[9].(pgtype.Text).String
		tx.selfDefaultSpeaker = args[10].(pgtype.Text).String
		tx.selfWikiContact = args[11].(pgtype.Text).String
		return fakeAgentOpsRow{values: []any{
			"tenant_1", "actor_1", tx.autoSummarize, tx.defaultTemplateID, tx.defaultLengthMode,
			"", []byte("[]"), []byte("[]"),
			args[9].(pgtype.Text), args[10].(pgtype.Text), args[11].(pgtype.Text), ts, autoPrepare,
		}}
	default:
		return fakeAgentOpsRow{err: fmt.Errorf("unexpected QueryRow SQL: %s", sql)}
	}
}

func TestHideMeetingAgentAtomicLockAndTOCTOU(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 29, 6, 0, 0, 0, time.UTC)
	tx := &fakeMeetingWorkspaceTx{
		memoVersion: 2,
		revVersion:  1,
		now:         now,
	}
	svc := &Service{
		beginTx: func(_ context.Context, fn func(pgx.Tx) error) error {
			return fn(tx)
		},
	}

	// 1. Concurrent memo drift inside the locked tx fails with ErrVersionConflict and NEVER hides.
	staleTok := HideStateVersion("cap_1", false, 1, 1)
	if err := svc.HideMeetingAgent(context.Background(), "tenant_1", "actor_1", "cap_1", staleTok); !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("HideMeetingAgent drift err = %v, want ErrVersionConflict", err)
	}
	if tx.hideCalls != 0 {
		t.Fatalf("HideMeetingAgent must not call HideMeeting on version drift (hideCalls=%d)", tx.hideCalls)
	}
	wantLock := MutationLockKey("tenant_1", "actor_1", "cap_1")
	if len(tx.events) < 2 || tx.events[0] != "lock:"+wantLock || tx.events[1] != "authorize_capture" {
		t.Fatalf("expected MutationLockKey before authorize_capture, events=%v", tx.events)
	}

	// 2. Matching state version succeeds atomically in the same locked tx.
	tx.events = nil
	liveTok := HideStateVersion("cap_1", false, 2, 1)
	if err := svc.HideMeetingAgent(context.Background(), "tenant_1", "actor_1", "cap_1", liveTok); err != nil {
		t.Fatalf("HideMeetingAgent live err = %v", err)
	}
	if tx.hideCalls != 1 || !tx.isHidden {
		t.Fatalf("expected 1 atomic hide call and isHidden=true, got calls=%d hidden=%v", tx.hideCalls, tx.isHidden)
	}
	if !slices.Equal(tx.events, []string{"lock:" + wantLock, "authorize_capture", "hide_meeting"}) {
		t.Fatalf("unexpected hide event order: %v", tx.events)
	}

	// 3. Already-hidden meeting fails closed with ErrVersionConflict and NEVER re-invokes HideMeeting.
	if err := svc.HideMeetingAgent(context.Background(), "tenant_1", "actor_1", "cap_1", liveTok); !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("HideMeetingAgent already-hidden err = %v, want ErrVersionConflict", err)
	}
	if tx.hideCalls != 1 {
		t.Fatalf("HideMeetingAgent must not re-hide already-hidden capture (hideCalls=%d)", tx.hideCalls)
	}
}

func TestPutMemoAgentAndResetNoOpConsistency(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 29, 6, 0, 0, 0, time.UTC)
	tx := &fakeMeetingWorkspaceTx{
		origSpeakerIDs:    []string{"speaker_0"},
		autoSummarize:     true,
		defaultTemplateID: "auto",
		defaultLengthMode: "standard",
		now:               now,
	}
	svc := &Service{
		beginTx: func(_ context.Context, fn func(pgx.Tx) error) error {
			return fn(tx)
		},
	}

	// Initial empty memo (v0 -> v1) inserts row.
	m1, err := svc.PutMemoAgent(context.Background(), PutMemoAgentInput{
		OwnerAccountID: "acct_1",
		TenantID:       "tenant_1",
		OwnerActorID:   "actor_1",
		CaptureID:      "cap_1",
		MemoMarkdown:   "",
	})
	if err != nil || m1.Version != 1 || tx.memoInsertCalls != 1 {
		t.Fatalf("initial empty memo = (%+v, %v), insertCalls=%d", m1, err, tx.memoInsertCalls)
	}

	// Identical memo content on v1 is a true no-op (no CAS update, version remains 1).
	m2, err := svc.PutMemoAgent(context.Background(), PutMemoAgentInput{
		OwnerAccountID: "acct_1",
		TenantID:       "tenant_1",
		OwnerActorID:   "actor_1",
		CaptureID:      "cap_1",
		MemoMarkdown:   "",
	})
	if err != nil || m2.Version != 1 || tx.memoUpdateCalls != 0 {
		t.Fatalf("identical memo no-op = (%+v, %v), updateCalls=%d", m2, err, tx.memoUpdateCalls)
	}

	// Changed memo content on v1 updates to v2.
	m3, err := svc.PutMemoAgent(context.Background(), PutMemoAgentInput{
		OwnerAccountID: "acct_1",
		TenantID:       "tenant_1",
		OwnerActorID:   "actor_1",
		CaptureID:      "cap_1",
		MemoMarkdown:   "Updated",
	})
	if err != nil || m3.Version != 2 || tx.memoUpdateCalls != 1 {
		t.Fatalf("changed memo = (%+v, %v), updateCalls=%d", m3, err, tx.memoUpdateCalls)
	}

	// reset_to_original when revVersion==0 is a true no-op (zero inserts/updates).
	wsClean, err := svc.ApplyTranscriptEditAgent(context.Background(), ApplyTranscriptEditAgentInput{
		OwnerAccountID: "acct_1",
		TenantID:       "tenant_1",
		OwnerActorID:   "actor_1",
		CaptureID:      "cap_1",
		Edit:           TranscriptEditInput{Operation: "reset_to_original"},
	})
	if err != nil || wsClean.RevisionVersion != 0 || tx.revInsertCalls != 0 || tx.revUpdateCalls != 0 {
		t.Fatalf("clean reset_to_original = (v%d, %v), inserts=%d updates=%d", wsClean.RevisionVersion, err, tx.revInsertCalls, tx.revUpdateCalls)
	}

	// reset_to_original when hasEdits==true performs CAS reset and bumps revision.
	tx.revVersion = 1
	tx.revHasEdits = true
	tx.revSegments = []StoredSegment{{
		ID: "orig_0", SourceSegmentIDs: []string{"orig_0"}, StartOffsetMS: 0, EndOffsetMS: 1000, SpeakerID: "speaker_0", Text: "Edited", Edited: true,
	}}
	wsReset, err := svc.ApplyTranscriptEditAgent(context.Background(), ApplyTranscriptEditAgentInput{
		OwnerAccountID: "acct_1",
		TenantID:       "tenant_1",
		OwnerActorID:   "actor_1",
		CaptureID:      "cap_1",
		Edit:           TranscriptEditInput{Operation: "reset_to_original"},
	})
	if err != nil || wsReset.RevisionVersion != 2 || wsReset.HasEdits || tx.revUpdateCalls != 1 {
		t.Fatalf("edited reset_to_original = (v%d, hasEdits=%v, %v), updates=%d", wsReset.RevisionVersion, wsReset.HasEdits, err, tx.revUpdateCalls)
	}
	// R2-P2-1: Persisted clean revision (revVersion>0, hasEdits=false) that lags behind
	// live original ASR (e.g., appended speech or ASR recovery) MUST refresh via CAS, not no-op.
	tx.origSpeakerIDs = []string{"speaker_0", "speaker_1"}
	tx.revVersion = 2
	tx.revHasEdits = false
	tx.revSegments = []StoredSegment{{
		ID: "orig_0", SourceSegmentIDs: []string{"orig_0"}, StartOffsetMS: 0, EndOffsetMS: 1000, SpeakerID: "speaker_0", Text: "Line 0", Edited: false,
	}}
	wsRefreshed, err := svc.ApplyTranscriptEditAgent(context.Background(), ApplyTranscriptEditAgentInput{
		OwnerAccountID: "acct_1",
		TenantID:       "tenant_1",
		OwnerActorID:   "actor_1",
		CaptureID:      "cap_1",
		Edit:           TranscriptEditInput{Operation: "reset_to_original"},
	})
	if err != nil || wsRefreshed.RevisionVersion != 3 || len(wsRefreshed.Segments) != 2 || tx.revUpdateCalls != 2 {
		t.Fatalf("stale clean revision reset = (v%d, segs=%d, %v), updates=%d", wsRefreshed.RevisionVersion, len(wsRefreshed.Segments), err, tx.revUpdateCalls)
	}

	// R2-P2-2: True no-op reset_to_original at v0 with 2001 original segments succeeds without mutating DB.
	txMany := &fakeMeetingWorkspaceTx{
		origSpeakerIDs:    make([]string, MaxTranscriptSegments+1),
		autoSummarize:     true,
		defaultTemplateID: "auto",
		defaultLengthMode: "standard",
		now:               now,
	}
	for i := range txMany.origSpeakerIDs {
		txMany.origSpeakerIDs[i] = "speaker_0"
	}
	svcMany := &Service{
		beginTx: func(_ context.Context, fn func(pgx.Tx) error) error {
			return fn(txMany)
		},
	}
	wsMany, err := svcMany.ApplyTranscriptEditAgent(context.Background(), ApplyTranscriptEditAgentInput{
		OwnerAccountID: "acct_1",
		TenantID:       "tenant_1",
		OwnerActorID:   "actor_1",
		CaptureID:      "cap_1",
		Edit:           TranscriptEditInput{Operation: "reset_to_original"},
	})
	if err != nil || wsMany.RevisionVersion != 0 || txMany.revInsertCalls != 0 || txMany.revUpdateCalls != 0 {
		t.Fatalf("v0 2001-seg reset no-op = (v%d, %v), inserts=%d updates=%d", wsMany.RevisionVersion, err, txMany.revInsertCalls, txMany.revUpdateCalls)
	}
}

func TestUpsertSpeakerAgentLockOrderPreferencesAndSegmentCount(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 29, 6, 0, 0, 0, time.UTC)
	tx := &fakeMeetingWorkspaceTx{
		origSpeakerIDs:    []string{"speaker_0", "speaker_1", "speaker_0"},
		autoSummarize:     false,
		defaultTemplateID: "auto",
		defaultLengthMode: "brief",
		now:               now,
	}
	svc := &Service{
		beginTx: func(_ context.Context, fn func(pgx.Tx) error) error {
			return fn(tx)
		},
	}

	// UpsertSpeakerAgent with IsSelf=true must acquire MutationLockKey strictly
	// BEFORE PreferencesLockKey, preserve existing preference fields, and return
	// exact effective SegmentCount (2 for speaker_0).
	res, err := svc.UpsertSpeakerAgent(context.Background(), UpsertSpeakerAgentInput{
		OwnerAccountID: "acct_1",
		TenantID:       "tenant_1",
		OwnerActorID:   "actor_1",
		CaptureID:      "cap_1",
		Speaker: UpsertSpeakerInput{
			SpeakerID:   "speaker_0",
			DisplayName: "Owner Name",
			IsSelf:      true,
		},
	})
	if err != nil {
		t.Fatalf("UpsertSpeakerAgent err = %v", err)
	}
	wantLocks := []string{
		MutationLockKey("tenant_1", "actor_1", "cap_1"),
		PreferencesLockKey("tenant_1", "actor_1"),
	}
	if !slices.Equal(tx.locks, wantLocks) {
		t.Fatalf("lock order = %v, want %v", tx.locks, wantLocks)
	}
	if res.Speaker.SegmentCount != 2 {
		t.Fatalf("UpsertSpeakerAgent SegmentCount = %d, want 2", res.Speaker.SegmentCount)
	}
	if tx.autoSummarize != false || tx.defaultLengthMode != "brief" || tx.selfDisplayName != "Owner Name" {
		t.Fatalf("preferences state unexpectedly clobbered: auto=%v len=%q self=%q", tx.autoSummarize, tx.defaultLengthMode, tx.selfDisplayName)
	}

	// UpdatePreferences shares the exact same PreferencesLockKey before reading/saving.
	tx.locks = nil
	tx.events = nil
	autoTrue := true
	updatedPrefs, err := svc.UpdatePreferences(context.Background(), "tenant_1", "actor_1", UpdatePreferencesInput{
		AutoSummarizeMeetings: &autoTrue,
	})
	if err != nil {
		t.Fatalf("UpdatePreferences err = %v", err)
	}
	if !slices.Equal(tx.locks, []string{PreferencesLockKey("tenant_1", "actor_1")}) {
		t.Fatalf("UpdatePreferences locks = %v, want [%s]", tx.locks, PreferencesLockKey("tenant_1", "actor_1"))
	}
	if !updatedPrefs.AutoSummarizeMeetings || updatedPrefs.SelfSpeakerProfile == nil || updatedPrefs.SelfSpeakerProfile.DisplayName != "Owner Name" {
		t.Fatalf("UpdatePreferences lost self speaker profile: %+v", updatedPrefs)
	}
}

// TestPreferencesSetIdempotencyHashPreservesPreUpgradePayloadWhenAutoPrepareOmitted
// proves P2-07: when AutoPrepareMeetingBriefs is nil (pre-upgrade Agent
// preferences_set retry), the serialized UpdatePreferencesInput JSON and
// SHA-256 idempotency hash remain byte-identical to the pre-upgrade struct.
func TestPreferencesSetIdempotencyHashPreservesPreUpgradePayloadWhenAutoPrepareOmitted(t *testing.T) {
	t.Parallel()

	type preUpgradeUpdatePreferencesInput struct {
		AutoSummarizeMeetings *bool
		DefaultTemplateID     *string
		DefaultLengthMode     *string
		AutoFormatSet         bool
		AutoFormatInstruction string
		AutoFormatVariables   []string
		SelfSpeakerProfileSet bool
		SelfSpeakerProfile    *SelfSpeakerProfile
	}

	autoSum := true
	tplID := "decisions_actions"
	mode := "detailed"

	const validStateVersion = "mpref1:0123456789abcdef"
	if !ValidPreferencesStateVersion(validStateVersion) {
		t.Fatalf("test fixture version %q must pass ValidPreferencesStateVersion", validStateVersion)
	}

	preUpgradePayload := struct {
		Action               string                           `json:"action"`
		TenantID             string                           `json:"tenant_id"`
		OwnerActorID         string                           `json:"owner_actor_id"`
		Update               preUpgradeUpdatePreferencesInput `json:"update"`
		ExpectedStateVersion string                           `json:"expected_state_version,omitempty"`
	}{
		Action:       "preferences_set",
		TenantID:     "ten_1",
		OwnerActorID: "act_1",
		Update: preUpgradeUpdatePreferencesInput{
			AutoSummarizeMeetings: &autoSum,
			DefaultTemplateID:     &tplID,
			DefaultLengthMode:     &mode,
			AutoFormatSet:         true,
			AutoFormatInstruction: "Use {{meeting_title}}",
			AutoFormatVariables:   []string{"meeting_title"},
		},
		ExpectedStateVersion: validStateVersion,
	}

	postUpgradeNilPayload := struct {
		Action               string                 `json:"action"`
		TenantID             string                 `json:"tenant_id"`
		OwnerActorID         string                 `json:"owner_actor_id"`
		Update               UpdatePreferencesInput `json:"update"`
		ExpectedStateVersion string                 `json:"expected_state_version,omitempty"`
	}{
		Action:       "preferences_set",
		TenantID:     "ten_1",
		OwnerActorID: "act_1",
		Update: UpdatePreferencesInput{
			AutoSummarizeMeetings: &autoSum,
			DefaultTemplateID:     &tplID,
			DefaultLengthMode:     &mode,
			AutoFormatSet:         true,
			AutoFormatInstruction: "Use {{meeting_title}}",
			AutoFormatVariables:   []string{"meeting_title"},
		},
		ExpectedStateVersion: validStateVersion,
	}

	preJSON, err := json.Marshal(preUpgradePayload)
	if err != nil {
		t.Fatalf("marshal pre-upgrade payload: %v", err)
	}
	postNilJSON, err := json.Marshal(postUpgradeNilPayload)
	if err != nil {
		t.Fatalf("marshal post-upgrade nil payload: %v", err)
	}
	if !bytes.Equal(preJSON, postNilJSON) {
		t.Fatalf("P2-07 JSON drift when AutoPrepareMeetingBriefs is nil:\npre:  %s\npost: %s", preJSON, postNilJSON)
	}
	preHash := idempotency.HashRequest(preUpgradePayload)
	postNilHash := idempotency.HashRequest(postUpgradeNilPayload)
	if !bytes.Equal(preHash, postNilHash) {
		t.Fatalf("P2-07 idempotency hash mismatch: pre=%x postNil=%x", preHash, postNilHash)
	}

	autoPrepTrue := true
	autoPrepFalse := false
	postTruePayload := postUpgradeNilPayload
	postTruePayload.Update.AutoPrepareMeetingBriefs = &autoPrepTrue
	postFalsePayload := postUpgradeNilPayload
	postFalsePayload.Update.AutoPrepareMeetingBriefs = &autoPrepFalse

	postTrueHash := idempotency.HashRequest(postTruePayload)
	postFalseHash := idempotency.HashRequest(postFalsePayload)
	if bytes.Equal(preHash, postTrueHash) || bytes.Equal(preHash, postFalseHash) || bytes.Equal(postTrueHash, postFalseHash) {
		t.Fatalf("explicit AutoPrepareMeetingBriefs true/false must produce distinct hashes")
	}
}

// TestUpdatePreferencesAgentPreUpgradeStoredReceiptReplayPostgres proves P3-04:
// seeding a real completed pre-upgrade command_replays receipt (computed from
// the 8-field pre-upgrade preferences_set envelope without AutoPrepareMeetingBriefs)
// and invoking production UpdatePreferencesAgent replays the stored response
// cleanly with 0 extra DB writes (for both valid 16-hex and omitted versions),
// while setting AutoPrepareMeetingBriefs on the same operation_id triggers
// ErrIdempotencyConflict.
func TestUpdatePreferencesAgentPreUpgradeStoredReceiptReplayPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID = "ten_r3_p304"
		accID    = "acc_r3_p304"
		actID    = "act_r3_p304"
		roomID   = "rm_r3_p304"
	)
	seedSlice1ActorRoom(t, pool, tenantID, accID, actID, "Alice", roomID)

	initialUpdatedAt := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	if _, err := pool.Exec(ctx, `
		INSERT INTO meeting_workspace_preferences(
			tenant_id, owner_actor_id, auto_summarize_meetings,
			auto_prepare_meeting_briefs, default_template_id, default_length_mode,
			auto_format_instructions, auto_format_variables, favorite_template_ids, updated_at
		) VALUES (
			$1, $2, false, false, 'auto', 'standard', 'live-db-unchanged', '[]'::jsonb, '[]'::jsonb, $3
		)
	`, tenantID, actID, initialUpdatedAt); err != nil {
		t.Fatalf("seed initial preferences: %v", err)
	}

	type preUpgradeUpdatePreferencesInput struct {
		AutoSummarizeMeetings *bool
		DefaultTemplateID     *string
		DefaultLengthMode     *string
		AutoFormatSet         bool
		AutoFormatInstruction string
		AutoFormatVariables   []string
		SelfSpeakerProfileSet bool
		SelfSpeakerProfile    *SelfSpeakerProfile
	}

	svc := New(Config{Pool: pool})
	autoSum := true
	tplID := "decisions_actions"
	mode := "detailed"
	receiptTS := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)

	for _, tc := range []struct {
		name                 string
		operationID          string
		expectedStateVersion string
		markerInstruction    string
	}{
		{
			name:                 "valid_16hex_expected_state_version",
			operationID:          "op_r3_p304_preupgrade_ver",
			expectedStateVersion: "mpref1:0123456789abcdef",
			markerInstruction:    "STORED-PRE-UPGRADE-RECEIPT-WITH-VERSION",
		},
		{
			name:                 "omitted_expected_state_version",
			operationID:          "op_r3_p304_preupgrade_nov",
			expectedStateVersion: "",
			markerInstruction:    "STORED-PRE-UPGRADE-RECEIPT-NO-VERSION",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.expectedStateVersion != "" && !ValidPreferencesStateVersion(tc.expectedStateVersion) {
				t.Fatalf("invalid expected_state_version fixture %q", tc.expectedStateVersion)
			}
			preEnvelope := struct {
				Action               string                           `json:"action"`
				TenantID             string                           `json:"tenant_id"`
				OwnerActorID         string                           `json:"owner_actor_id"`
				Update               preUpgradeUpdatePreferencesInput `json:"update"`
				ExpectedStateVersion string                           `json:"expected_state_version,omitempty"`
			}{
				Action:       "preferences_set",
				TenantID:     tenantID,
				OwnerActorID: actID,
				Update: preUpgradeUpdatePreferencesInput{
					AutoSummarizeMeetings: &autoSum,
					DefaultTemplateID:     &tplID,
					DefaultLengthMode:     &mode,
					AutoFormatSet:         true,
					AutoFormatInstruction: "Use {{meeting_title}}",
					AutoFormatVariables:   []string{"meeting_title"},
				},
				ExpectedStateVersion: tc.expectedStateVersion,
			}
			preHash := idempotency.HashRequest(preEnvelope)

			// Seed a genuine pre-upgrade 8-field WorkspacePreferences JSON literal
			// WITHOUT AutoPrepareMeetingBriefs (matching receipts stored before 01064).
			storedBody := []byte(fmt.Sprintf(
				`{"AutoSummarizeMeetings":true,"DefaultTemplateID":%q,"DefaultLengthMode":%q,"AutoFormatInstructions":%q,"AutoFormatVariables":["meeting_title"],"FavoriteTemplateIDs":[],"SelfSpeakerProfile":null,"UpdatedAt":%q}`,
				tplID, LengthModeDetailed, tc.markerInstruction, receiptTS.Format(time.RFC3339Nano),
			))
			if bytes.Contains(storedBody, []byte("AutoPrepareMeetingBriefs")) {
				t.Fatalf("P3-04 fixture error: pre-upgrade response JSON must not contain AutoPrepareMeetingBriefs: %s", storedBody)
			}
			var rawStoredFields map[string]any
			if err := json.Unmarshal(storedBody, &rawStoredFields); err != nil {
				t.Fatalf("unmarshal pre-upgrade response literal: %v", err)
			}
			if _, hasAutoPrepare := rawStoredFields["AutoPrepareMeetingBriefs"]; hasAutoPrepare || len(rawStoredFields) != 8 {
				t.Fatalf("P3-04 fixture error: expected 8-field pre-upgrade JSON without AutoPrepareMeetingBriefs, got %d fields: %s", len(rawStoredFields), storedBody)
			}
			idemKey := idempotency.AccountKey(accID, MeetingWorkspaceAgentIdempotencyOperation(tenantID), tc.operationID)
			if _, err := pool.Exec(ctx, `
				INSERT INTO command_replays(scope, operation, key, request_hash, state, resource_id, response_status, response_body)
				VALUES ($1, $2, $3, $4, 'completed', $5, 200, $6)
			`, idemKey.Scope, idemKey.Operation, idemKey.Key, preHash, tenantID+":"+actID, storedBody); err != nil {
				t.Fatalf("seed pre-upgrade command_replays receipt: %v", err)
			}

			got, err := svc.UpdatePreferencesAgent(ctx, UpdatePreferencesAgentInput{
				OwnerAccountID:       accID,
				TenantID:             tenantID,
				OwnerActorID:         actID,
				OperationID:          tc.operationID,
				ExpectedStateVersion: tc.expectedStateVersion,
				Update: UpdatePreferencesInput{
					AutoSummarizeMeetings: &autoSum,
					DefaultTemplateID:     &tplID,
					DefaultLengthMode:     &mode,
					AutoFormatSet:         true,
					AutoFormatInstruction: "Use {{meeting_title}}",
					AutoFormatVariables:   []string{"meeting_title"},
				},
			})
			if err != nil {
				t.Fatalf("P3-04 VIOLATION: production UpdatePreferencesAgent failed to replay pre-upgrade receipt: %v", err)
			}
			if !got.AutoSummarizeMeetings || got.AutoFormatInstructions != tc.markerInstruction || got.DefaultTemplateID != tplID || got.DefaultLengthMode != LengthModeDetailed {
				t.Fatalf("P3-04 VIOLATION: replayed preferences mismatch: got=%+v wantInstruction=%q", got, tc.markerInstruction)
			}
			if got.AutoPrepareMeetingBriefs {
				t.Fatalf("P3-04 VIOLATION: pre-upgrade 8-field response without AutoPrepareMeetingBriefs must decode AutoPrepareMeetingBriefs=false, got true")
			}
			if got.UpdatedAt == nil || !got.UpdatedAt.UTC().Equal(receiptTS) {
				t.Fatalf("P3-04 VIOLATION: replayed UpdatedAt=%v want %v", got.UpdatedAt, receiptTS)
			}

			// Verify 0 extra DB writes occurred on meeting_workspace_preferences.
			var dbAutoSum, dbAutoPrep bool
			var dbTpl, dbInstr string
			var dbUpdatedAt time.Time
			if err := pool.QueryRow(ctx, `
				SELECT auto_summarize_meetings, auto_prepare_meeting_briefs, default_template_id, auto_format_instructions, updated_at
				FROM meeting_workspace_preferences
				WHERE tenant_id = $1 AND owner_actor_id = $2
			`, tenantID, actID).Scan(&dbAutoSum, &dbAutoPrep, &dbTpl, &dbInstr, &dbUpdatedAt); err != nil {
				t.Fatalf("verify preferences row unchanged: %v", err)
			}
			if dbAutoSum || dbAutoPrep || dbTpl != "auto" || dbInstr != "live-db-unchanged" || !dbUpdatedAt.UTC().Equal(initialUpdatedAt) {
				t.Fatalf("P3-04 VIOLATION: replay mutated meeting_workspace_preferences: sum=%v prep=%v tpl=%q instr=%q updated=%v",
					dbAutoSum, dbAutoPrep, dbTpl, dbInstr, dbUpdatedAt)
			}

			// Explicitly setting AutoPrepareMeetingBriefs on the same OperationID MUST conflict.
			autoPrepTrue := true
			if _, err := svc.UpdatePreferencesAgent(ctx, UpdatePreferencesAgentInput{
				OwnerAccountID:       accID,
				TenantID:             tenantID,
				OwnerActorID:         actID,
				OperationID:          tc.operationID,
				ExpectedStateVersion: tc.expectedStateVersion,
				Update: UpdatePreferencesInput{
					AutoSummarizeMeetings:    &autoSum,
					AutoPrepareMeetingBriefs: &autoPrepTrue,
					DefaultTemplateID:        &tplID,
					DefaultLengthMode:        &mode,
					AutoFormatSet:            true,
					AutoFormatInstruction:    "Use {{meeting_title}}",
					AutoFormatVariables:      []string{"meeting_title"},
				},
			}); !errors.Is(err, ErrIdempotencyConflict) {
				t.Fatalf("expected ErrIdempotencyConflict when AutoPrepareMeetingBriefs is explicitly set, got %v", err)
			}
		})
	}
}
