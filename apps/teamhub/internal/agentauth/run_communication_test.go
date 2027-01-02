package agentauth

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func makeRunInputRow(contextKey, relation, sourceKind, inboxID, messageID string) store.ListAgentLocalRunInputsRow {
	row := store.ListAgentLocalRunInputsRow{
		ContextKey:  contextKey,
		SourceKind:  sourceKind,
		RunRelation: relation,
	}
	if inboxID != "" {
		row.SourceInboxID = pgtype.Text{String: inboxID, Valid: true}
	}
	if messageID != "" {
		row.SourceMessageID = pgtype.Text{String: messageID, Valid: true}
	}
	return row
}

func TestResolveRunInboxInputsSameInboxSteerAndFailClosedCases(t *testing.T) {
	t.Parallel()
	const key = `["meta","agent_1","room","room_1"]`

	t.Run("accepts single initial with zero, one, or multiple same-inbox steers regardless of order", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name        string
			inputs      []store.ListAgentLocalRunInputsRow
			wantInbox   string
			wantSource  string
			wantSources []string
		}{
			{
				name: "single initial",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
				},
				wantInbox:   "room:room_1",
				wantSource:  "msg_initial",
				wantSources: []string{"msg_initial"},
			},
			{
				name: "initial plus one same-inbox steer",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
					makeRunInputRow(key, "steer", "inbox", "room:room_1", "msg_steer_1"),
				},
				wantInbox:   "room:room_1",
				wantSource:  "msg_initial",
				wantSources: []string{"msg_initial", "msg_steer_1"},
			},
			{
				name: "initial plus multiple same-inbox steers",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "thread:thread_1", "msg_initial"),
					makeRunInputRow(key, "steer", "inbox", "thread:thread_1", "msg_steer_1"),
					makeRunInputRow(key, "steer", "inbox", "thread:thread_1", "msg_steer_2"),
				},
				wantInbox:   "thread:thread_1",
				wantSource:  "msg_initial",
				wantSources: []string{"msg_initial", "msg_steer_1", "msg_steer_2"},
			},
			{
				name: "steer before initial preserves initial anchor",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "steer", "inbox", "room:room_1", "msg_steer_1"),
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
					makeRunInputRow(key, "steer", "inbox", "room:room_1", "msg_steer_2"),
				},
				wantInbox:   "room:room_1",
				wantSource:  "msg_initial",
				wantSources: []string{"msg_steer_1", "msg_initial", "msg_steer_2"},
			},
			{
				name: "duplicate source message id deduplicated",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
					makeRunInputRow(key, "steer", "inbox", "room:room_1", "msg_initial"),
				},
				wantInbox:   "room:room_1",
				wantSource:  "msg_initial",
				wantSources: []string{"msg_initial"},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				inbox, source, sources, err := resolveRunInboxInputs(key, tc.inputs)
				if err != nil {
					t.Fatalf("resolveRunInboxInputs err=%v, want nil", err)
				}
				if inbox != tc.wantInbox || source != tc.wantSource || !slices.Equal(sources, tc.wantSources) {
					t.Fatalf("got (%q, %q, %v), want (%q, %q, %v)", inbox, source, sources, tc.wantInbox, tc.wantSource, tc.wantSources)
				}
			})
		}
	})

	t.Run("fails closed with ErrForbidden on invalid provenance", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name   string
			inputs []store.ListAgentLocalRunInputsRow
		}{
			{name: "nil inputs", inputs: nil},
			{name: "empty inputs", inputs: []store.ListAgentLocalRunInputsRow{}},
			{
				name: "steer without initial",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "steer", "inbox", "room:room_1", "msg_steer_1"),
				},
			},
			{
				name: "multiple initial inputs",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial_1"),
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial_2"),
				},
			},
			{
				name: "multiple initial inputs interleaved with steer",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial_1"),
					makeRunInputRow(key, "steer", "inbox", "room:room_1", "msg_steer_1"),
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial_2"),
				},
			},
			{
				name: "unknown relation",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
					makeRunInputRow(key, "followup", "inbox", "room:room_1", "msg_steer_1"),
				},
			},
			{
				name: "empty relation",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
					makeRunInputRow(key, "", "inbox", "room:room_1", "msg_steer_1"),
				},
			},
			{
				name: "cross-inbox steer different room",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
					makeRunInputRow(key, "steer", "inbox", "room:room_2", "msg_steer_1"),
				},
			},
			{
				name: "cross-inbox steer thread on room run",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
					makeRunInputRow(key, "steer", "inbox", "thread:thread_1", "msg_steer_1"),
				},
			},
			{
				name: "cross-inbox steer parent room on thread run",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "thread:thread_1", "msg_initial"),
					makeRunInputRow(key, "steer", "inbox", "room:room_1", "msg_steer_1"),
				},
			},
			{
				name: "cross-context steer",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
					makeRunInputRow(`["meta","agent_1","room","room_2"]`, "steer", "inbox", "room:room_1", "msg_steer_1"),
				},
			},
			{
				name: "non-inbox steer",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
					makeRunInputRow(key, "steer", "internal", "room:room_1", "msg_steer_1"),
				},
			},
			{
				name: "steer missing source message id",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
					makeRunInputRow(key, "steer", "inbox", "room:room_1", ""),
				},
			},
			{
				name: "steer with non-valid source message id",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
					{
						ContextKey:      key,
						SourceKind:      "inbox",
						RunRelation:     "steer",
						SourceInboxID:   pgtype.Text{String: "room:room_1", Valid: true},
						SourceMessageID: pgtype.Text{String: "msg_steer_1", Valid: false},
					},
				},
			},
			{
				name: "steer missing source inbox id",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
					makeRunInputRow(key, "steer", "inbox", "", "msg_steer_1"),
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				if _, _, _, err := resolveRunInboxInputs(key, tc.inputs); !errors.Is(err, ErrForbidden) {
					t.Fatalf("resolveRunInboxInputs err=%v, want ErrForbidden", err)
				}
			})
		}
	})
}

type stubRunCommRows struct {
	pgx.Rows
	rows   []store.ListAgentLocalRunInputsRow
	idx    int
	closed bool
}

func (r *stubRunCommRows) Close()                                       { r.closed = true }
func (r *stubRunCommRows) Err() error                                   { return nil }
func (r *stubRunCommRows) CommandTag() pgconn.CommandTag                { return pgconn.CommandTag{} }
func (r *stubRunCommRows) FieldDescriptions() []pgconn.FieldDescription { return nil }
func (r *stubRunCommRows) RawValues() [][]byte                          { return nil }
func (r *stubRunCommRows) Conn() *pgx.Conn                              { return nil }
func (r *stubRunCommRows) Values() ([]any, error)                       { return nil, nil }
func (r *stubRunCommRows) Next() bool {
	if r.closed || r.idx >= len(r.rows) {
		return false
	}
	r.idx++
	return true
}
func (r *stubRunCommRows) Scan(dest ...any) error {
	row := r.rows[r.idx-1]
	*(dest[0].(*string)) = row.ContextKey
	*(dest[1].(*string)) = row.InputID
	*(dest[2].(*int64)) = row.InputSequence
	*(dest[3].(*[]byte)) = row.Payload
	*(dest[4].(*[]byte)) = row.PayloadHash
	*(dest[5].(*string)) = row.SourceKind
	*(dest[6].(*pgtype.Text)) = row.SourceMessageID
	*(dest[7].(*pgtype.Text)) = row.SourceInboxID
	*(dest[8].(*string)) = row.Status
	*(dest[9].(*[]byte)) = row.SelectionResult
	*(dest[10].(*pgtype.Text)) = row.SteerGroupID
	*(dest[11].(*pgtype.Text)) = row.LocalRunID
	*(dest[12].(*pgtype.Text)) = row.SteerOutcome
	*(dest[13].(*pgtype.Timestamptz)) = row.CreatedAt
	*(dest[14].(*pgtype.Timestamptz)) = row.UpdatedAt
	*(dest[15].(*string)) = row.RunRelation
	*(dest[16].(*int64)) = row.RunOrdinal
	return nil
}

type stubRunCommDB struct {
	contextKey       string
	roomID           string
	statusRoomID     string
	threadParentRoom string
	inputs           []store.ListAgentLocalRunInputsRow
	validSources     map[string]bool
	sourceCheckErr   map[string]error
	checkedSources   []string
	checkedRooms     []string
}

func (db *stubRunCommDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (db *stubRunCommDB) Query(_ context.Context, sql string, _ ...any) (pgx.Rows, error) {
	if strings.Contains(sql, "FROM agent_local_run_inputs") {
		return &stubRunCommRows{rows: db.inputs}, nil
	}
	return nil, errors.New("unexpected Query: " + sql)
}

func (db *stubRunCommDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	switch {
	case strings.Contains(sql, "SELECT context_key FROM agent_local_runs"):
		return stubRunPolicyRow{scanFn: func(dest ...any) error {
			*(dest[0].(*string)) = db.contextKey
			return nil
		}}
	case strings.Contains(sql, "FROM agent_execution_contexts"):
		return stubRunPolicyRow{scanFn: func(dest ...any) error {
			*(dest[0].(*string)) = db.contextKey
			*(dest[1].(*string)) = "tenant_1"
			*(dest[2].(*string)) = "actor_agent_1"
			*(dest[3].(*string)) = "agent_1"
			*(dest[4].(*string)) = "meta"
			*(dest[9].(*pgtype.Text)) = pgtype.Text{String: db.roomID, Valid: true}
			return nil
		}}
	case strings.Contains(sql, "FROM agent_local_runs"):
		return stubRunPolicyRow{scanFn: func(dest ...any) error {
			*(dest[0].(*string)) = "run_1"
			*(dest[1].(*string)) = db.contextKey
			*(dest[2].(*string)) = "running"
			*(dest[8].(*int32)) = 1
			*(dest[9].(*bool)) = false
			*(dest[14].(*pgtype.Text)) = pgtype.Text{String: db.statusRoomID, Valid: db.statusRoomID != ""}
			*(dest[17].(*pgtype.Text)) = pgtype.Text{String: "foreground", Valid: true}
			*(dest[22].(*string)) = agentcredential.PolicyModeDefault
			return nil
		}}
	case strings.Contains(sql, "GetAgentSendMessageThreadRoom"):
		return stubRunPolicyRow{scanFn: func(dest ...any) error {
			if db.threadParentRoom == "" {
				return pgx.ErrNoRows
			}
			*(dest[0].(*string)) = args[0].(string)
			*(dest[1].(*string)) = db.threadParentRoom
			*(dest[2].(*string)) = "tenant_1"
			*(dest[3].(*string)) = "actor_agent_1"
			return nil
		}}
	case strings.Contains(sql, "IsAgentReplySourceMessage"):
		roomID := args[1].(string)
		msgID := args[2].(string)
		db.checkedRooms = append(db.checkedRooms, roomID)
		db.checkedSources = append(db.checkedSources, msgID)
		return stubRunPolicyRow{scanFn: func(dest ...any) error {
			if err := db.sourceCheckErr[msgID]; err != nil {
				return err
			}
			*(dest[0].(*bool)) = db.validSources[msgID]
			return nil
		}}
	default:
		return stubRunPolicyRow{scanFn: func(_ ...any) error {
			return errors.New("unexpected QueryRow: " + sql)
		}}
	}
}

func TestResolveRunInboxWithSameInboxSteersAndValidation(t *testing.T) {
	t.Parallel()
	const key = `["meta","agent_1","room","room_1"]`
	ctx := messagecreation.WithRunClaim(context.Background(), "run_1")
	principal := &agentcredential.Principal{
		TenantID:     "tenant_1",
		AgentID:      "agent_1",
		AgentActorID: "actor_agent_1",
		RunToken: &agentcredential.RunTokenClaims{
			TenantID:     "tenant_1",
			AgentID:      "agent_1",
			AgentActorID: "actor_agent_1",
			RunID:        "run_1",
			ContextKind:  "room",
			ContextID:    "room_1",
			PolicyMode:   agentcredential.PolicyModeDefault,
		},
	}

	t.Run("same-inbox steers keep initial SourceID and idempotency keys stable", func(t *testing.T) {
		t.Parallel()
		baseDB := &stubRunCommDB{
			contextKey:   key,
			roomID:       "room_1",
			statusRoomID: "room_1",
			inputs: []store.ListAgentLocalRunInputsRow{
				makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
			},
			validSources: map[string]bool{"msg_initial": true},
		}
		baseline, err := ResolveRunInbox(ctx, store.New(baseDB), principal)
		if err != nil {
			t.Fatalf("baseline ResolveRunInbox err=%v", err)
		}

		steeredDB := &stubRunCommDB{
			contextKey:   key,
			roomID:       "room_1",
			statusRoomID: "room_1",
			inputs: []store.ListAgentLocalRunInputsRow{
				makeRunInputRow(key, "steer", "inbox", "room:room_1", "msg_steer_1"),
				makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
				makeRunInputRow(key, "steer", "inbox", "room:room_1", "msg_steer_2"),
			},
			validSources: map[string]bool{
				"msg_initial": true,
				"msg_steer_1": true,
				"msg_steer_2": true,
			},
		}
		steered, err := ResolveRunInbox(ctx, store.New(steeredDB), principal)
		if err != nil {
			t.Fatalf("steered ResolveRunInbox err=%v", err)
		}
		if steered != baseline {
			t.Fatalf("steered binding=%+v, want baseline=%+v", steered, baseline)
		}
		if steered.SourceID != "msg_initial" {
			t.Fatalf("SourceID=%q, want msg_initial", steered.SourceID)
		}
		for _, action := range []string{"reply", "progress", "decision"} {
			if steered.Invocation(action) != baseline.Invocation(action) || steered.ReceiptKey(action) != baseline.ReceiptKey(action) {
				t.Fatalf("same-inbox steer changed %s invocation/receipt key", action)
			}
		}
		if !slices.Equal(steeredDB.checkedSources, []string{"msg_steer_1", "msg_initial", "msg_steer_2"}) {
			t.Fatalf("checkedSources=%v, want all initial and steer source IDs validated", steeredDB.checkedSources)
		}
	})

	t.Run("same-thread steer validates every source against thread room", func(t *testing.T) {
		t.Parallel()
		db := &stubRunCommDB{
			contextKey:       key,
			roomID:           "room_1",
			statusRoomID:     "thread_1",
			threadParentRoom: "room_1",
			inputs: []store.ListAgentLocalRunInputsRow{
				makeRunInputRow(key, "initial", "inbox", "thread:thread_1", "msg_thread_initial"),
				makeRunInputRow(key, "steer", "inbox", "thread:thread_1", "msg_thread_steer"),
			},
			validSources: map[string]bool{
				"msg_thread_initial": true,
				"msg_thread_steer":   true,
			},
		}
		got, err := ResolveRunInbox(ctx, store.New(db), principal)
		if err != nil {
			t.Fatalf("thread steer ResolveRunInbox err=%v", err)
		}
		if got.RoomID != "thread_1" || got.InboxID != "thread:thread_1" || got.SourceID != "msg_thread_initial" {
			t.Fatalf("got=%+v, want thread_1/thread:thread_1/msg_thread_initial", got)
		}
		if !slices.Equal(db.checkedRooms, []string{"thread_1", "thread_1"}) {
			t.Fatalf("checkedRooms=%v, want [thread_1 thread_1]", db.checkedRooms)
		}
	})

	t.Run("invalid or withdrawn steer source fails closed with ErrForbidden", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name         string
			inputs       []store.ListAgentLocalRunInputsRow
			validSources map[string]bool
		}{
			{
				name: "withdrawn steer message",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
					makeRunInputRow(key, "steer", "inbox", "room:room_1", "msg_steer_withdrawn"),
				},
				validSources: map[string]bool{
					"msg_initial":         true,
					"msg_steer_withdrawn": false,
				},
			},
			{
				name: "malformed steer message id",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
					makeRunInputRow(key, "steer", "inbox", "room:room_1", "bad message id!"),
				},
				validSources: map[string]bool{"msg_initial": true},
			},
			{
				name: "withdrawn initial message with valid steer",
				inputs: []store.ListAgentLocalRunInputsRow{
					makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial_withdrawn"),
					makeRunInputRow(key, "steer", "inbox", "room:room_1", "msg_steer_valid"),
				},
				validSources: map[string]bool{
					"msg_initial_withdrawn": false,
					"msg_steer_valid":       true,
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				db := &stubRunCommDB{
					contextKey:   key,
					roomID:       "room_1",
					statusRoomID: "room_1",
					inputs:       tc.inputs,
					validSources: tc.validSources,
				}
				if _, err := ResolveRunInbox(ctx, store.New(db), principal); !errors.Is(err, ErrForbidden) {
					t.Fatalf("%s: err=%v, want ErrForbidden", tc.name, err)
				}
			})
		}
	})

	t.Run("database error during reply source check propagates", func(t *testing.T) {
		t.Parallel()
		dbBoom := errors.New("connection reset by peer")
		db := &stubRunCommDB{
			contextKey:   key,
			roomID:       "room_1",
			statusRoomID: "room_1",
			inputs: []store.ListAgentLocalRunInputsRow{
				makeRunInputRow(key, "initial", "inbox", "room:room_1", "msg_initial"),
				makeRunInputRow(key, "steer", "inbox", "room:room_1", "msg_steer_1"),
			},
			validSources:   map[string]bool{"msg_initial": true},
			sourceCheckErr: map[string]error{"msg_steer_1": dbBoom},
		}
		if _, err := ResolveRunInbox(ctx, store.New(db), principal); !errors.Is(err, dbBoom) {
			t.Fatalf("err=%v, want dbBoom", err)
		}
	})
}
