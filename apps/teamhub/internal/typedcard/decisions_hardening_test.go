package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestSearchKeyNameHandlesEmptyAndUnknownBackends(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		backend string
		want    string
	}{
		{"", "a web search API key"},
		{"   ", "a web search API key"},
		{"tavily", "a Tavily API key"},
		{"exa", "an Exa API key"},
		{"brave", "a Brave Search API key"},
		{"acme", "an acme API key"},
		{"perplexity", "a perplexity API key"},
		{"ExaCustom", "an ExaCustom API key"},
	} {
		if got := searchKeyName(tc.backend); got != tc.want {
			t.Fatalf("searchKeyName(%q) = %q, want %q", tc.backend, got, tc.want)
		}
	}

	view, _ := json.Marshal(searchKeyView{Prompt: "Add a key", Backend: "", Origin: "requested", Reason: "missing"})
	decision := decisionRecord{
		Kind:    DecisionKindSearchKey,
		Status:  "answered",
		View:    view,
		Request: []byte(`{"command":"search","backend":"unknown_engine","query":"go"}`),
		Answer:  []byte(`{"decision":"configured","backend":""}`),
	}
	text, err := decisionNoticeText("decision_1", decision)
	if err != nil {
		t.Fatalf("decisionNoticeText() err = %v", err)
	}
	if !strings.Contains(text, "added a web search API key instead of unknown_engine") {
		t.Fatalf("unexpected notice text: %q", text)
	}
	if strings.Contains(text, "--backend .") || strings.Contains(text, "--backend \n") {
		t.Fatalf("notice contains dangling --backend flag: %q", text)
	}
}

func TestOptionReplacementBreaksOnFirstMatch(t *testing.T) {
	t.Parallel()
	cascadingOptions := []DecisionQuestionOption{
		{ID: "opt_1", Label: "opt_2"},
		{ID: "opt_2", Label: "UNEXPECTED_SECOND_REPLACEMENT"},
	}
	view := questionView{
		Prompt: "Pick carefully",
		Questions: []DecisionQuestion{{
			ID:      herdrAnswerQuestionID,
			Prompt:  "Choice?",
			Input:   "radio",
			Options: cascadingOptions,
		}},
	}

	gotHerdr, ok := herdrAnswerText(view, decisionAnswer{
		Decision: "submit",
		Answers:  map[string]any{herdrAnswerQuestionID: "opt_1"},
	})
	if !ok || gotHerdr != "opt_2" {
		t.Fatalf("herdrAnswerText() = (%q, %v), want (\"opt_2\", true)", gotHerdr, ok)
	}

	notice := questionNoticeText("decision_q", view, decisionAnswer{
		Decision: "submit",
		Answers:  map[string]any{herdrAnswerQuestionID: "opt_1"},
	})
	if !strings.Contains(notice, "Choice? → opt_2") || strings.Contains(notice, "UNEXPECTED_SECOND_REPLACEMENT") {
		t.Fatalf("questionNoticeText() cascaded option replacement: %q", notice)
	}

	checkboxView := questionView{
		Prompt: "Multi",
		Questions: []DecisionQuestion{{
			ID:      "q1",
			Prompt:  "Pick many",
			Input:   "checkbox",
			Options: cascadingOptions,
		}},
	}
	checkboxNotice := questionNoticeText("decision_q2", checkboxView, decisionAnswer{
		Decision: "submit",
		Answers:  map[string]any{"q1": []string{"opt_1", "opt_2"}},
	})
	if !strings.Contains(checkboxNotice, "Pick many → opt_2, UNEXPECTED_SECOND_REPLACEMENT") {
		t.Fatalf("checkbox questionNoticeText() = %q", checkboxNotice)
	}
}

func TestNormalizeDecisionAnswerRejectsUnknownKindsAndInvalidPayloads(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name    string
		kind    string
		view    []byte
		command DecisionAnswerCommand
	}{
		{
			name:    "empty kind approve",
			kind:    "",
			command: DecisionAnswerCommand{Decision: "approve"},
		},
		{
			name:    "unknown kind approve",
			kind:    "unrecognized_future_kind",
			command: DecisionAnswerCommand{Decision: "approve"},
		},
		{
			name:    "unknown kind deny",
			kind:    "unrecognized_future_kind",
			command: DecisionAnswerCommand{Decision: "deny"},
		},
		{
			name:    "connection auth whitespace-only connection id",
			kind:    DecisionKindConnectionAuth,
			command: DecisionAnswerCommand{Decision: "approve", ConnectionID: "   \t  "},
		},
		{
			name:    "non-connection kind with whitespace connection id",
			kind:    DecisionKindConnectorWrite,
			command: DecisionAnswerCommand{Decision: "approve", ConnectionID: "   "},
		},
		{
			name:    "profile setup sources whitespace upload id",
			kind:    DecisionKindProfileSetupSources,
			command: DecisionAnswerCommand{Decision: "done", AttachmentUploadIDs: []string{"   "}},
		},
		{
			name:    "profile setup sources oversized upload id",
			kind:    DecisionKindProfileSetupSources,
			command: DecisionAnswerCommand{Decision: "done", AttachmentUploadIDs: []string{strings.Repeat("u", 129)}},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if _, _, err := normalizeDecisionAnswer(tc.kind, tc.view, tc.command); !errors.Is(err, ErrInvalid) {
				t.Fatalf("normalizeDecisionAnswer(%q, %+v) err = %v, want ErrInvalid", tc.kind, tc.command, err)
			}
		})
	}

	// Trimmed valid connection ID on connection_auth still succeeds.
	ans, status, err := normalizeDecisionAnswer(DecisionKindConnectionAuth, nil, DecisionAnswerCommand{
		Decision:     "approve",
		ConnectionID: "  conn_123  ",
	})
	if err != nil || status != "denied" || ans.ConnectionID != "conn_123" {
		t.Fatalf("connection_auth trimmed id: ans=%+v status=%q err=%v", ans, status, err)
	}

	// Checkbox answers exceeding the item bound are rejected.
	tooMany := make([]string, maxCheckboxAnswerItems+1)
	for i := range tooMany {
		tooMany[i] = fmt.Sprintf("choice_%d", i)
	}
	qView, _ := json.Marshal(questionView{
		Prompt: "Pick",
		Questions: []DecisionQuestion{{
			ID:      "q1",
			Prompt:  "Many",
			Input:   "checkbox",
			Options: []DecisionQuestionOption{{ID: "o1", Label: "One"}},
		}},
	})
	if _, _, err := normalizeDecisionAnswer(DecisionKindQuestion, qView, DecisionAnswerCommand{
		Decision: "submit",
		Answers:  map[string]any{"q1": tooMany},
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("oversized checkbox err = %v, want ErrInvalid", err)
	}

	// Invalid agent change action is rejected by draft().
	for _, action := range []string{"", "delete", "archive"} {
		cmd := DecisionCommand{AgentChange: &AgentChangeDecision{
			View: AgentChangeView{
				Action:    action,
				AgentName: "Nova",
				Changes:   []AgentChange{{Field: "name", After: "Nova"}},
			},
		}}
		if _, err := cmd.draft(); !errors.Is(err, ErrInvalid) {
			t.Fatalf("agent change action %q err = %v, want ErrInvalid", action, err)
		}
	}
}

func TestDecisionAuthorizationBoundaries(t *testing.T) {
	t.Parallel()
	svc := New(nil)
	if _, err := svc.DecideDecision(t.Context(), "   ", "decision_1", DecisionAnswerCommand{ExpectedVersion: 1, Decision: "approve"}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("empty accountID err = %v, want ErrForbidden", err)
	}
	if _, err := svc.DecideDecision(t.Context(), "account_alice", "  ", DecisionAnswerCommand{ExpectedVersion: 1, Decision: "approve"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("empty decisionID err = %v, want ErrInvalid", err)
	}
	if _, err := svc.SearchKeyCardRequest(t.Context(), "", "decision_1"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("SearchKeyCardRequest empty accountID err = %v, want ErrForbidden", err)
	}
	if _, err := svc.SearchKeyCardRequest(t.Context(), "account_alice", ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("SearchKeyCardRequest empty decisionID err = %v, want ErrNotFound", err)
	}
	if _, _, err := svc.RuntimePermissionScreenshot(t.Context(), "", "decision_1"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("RuntimePermissionScreenshot empty accountID err = %v, want ErrNotFound", err)
	}
	if _, _, err := svc.RuntimePermissionScreenshot(t.Context(), "account_alice", ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("RuntimePermissionScreenshot empty decisionID err = %v, want ErrNotFound", err)
	}

	allKinds := []string{
		DecisionKindConnectorWrite,
		DecisionKindAgentChange,
		DecisionKindQuestion,
		DecisionKindRuntimePermission,
		DecisionKindProfileSetupApps,
		DecisionKindProfileSetupSources,
		DecisionKindConnectionAuth,
		DecisionKindProviderKey,
		DecisionKindBrowserConnection,
		DecisionKindRoomCreation,
		DecisionKindComputerPermission,
		DecisionKindSearchKey,
		DecisionKindExternalAccessRequest,
	}
	for _, kind := range allKinds {
		ownerRow := store.GetDecisionAuthorityRow{
			Kind:           kind,
			CallerActorID:  "actor_alice",
			DeciderActorID: "actor_alice",
		}
		if err := authorizeDecisionAuthority(ownerRow); err != nil {
			t.Fatalf("owner denied for kind %s: %v", kind, err)
		}

		otherPrivate := store.GetDecisionAuthorityRow{
			Kind:                     kind,
			CallerActorID:            "actor_bob",
			DeciderActorID:           "actor_alice",
			RequesterVisibilityScope: "private",
		}
		if err := authorizeDecisionAuthority(otherPrivate); !errors.Is(err, ErrForbidden) {
			t.Fatalf("non-owner allowed for kind %s (private): %v", kind, err)
		}

		otherWorkspace := store.GetDecisionAuthorityRow{
			Kind:                     kind,
			CallerActorID:            "actor_bob",
			DeciderActorID:           "actor_alice",
			RequesterVisibilityScope: "workspace",
		}
		err := authorizeDecisionAuthority(otherWorkspace)
		if kind == DecisionKindRoomCreation {
			if err != nil {
				t.Fatalf("workspace room_creation member denied: %v", err)
			}
		} else if !errors.Is(err, ErrForbidden) {
			t.Fatalf("non-owner allowed for kind %s (workspace): %v", kind, err)
		}

		emptyCaller := store.GetDecisionAuthorityRow{
			Kind:           kind,
			CallerActorID:  "",
			DeciderActorID: "",
		}
		if err := authorizeDecisionAuthority(emptyCaller); !errors.Is(err, ErrForbidden) {
			t.Fatalf("empty caller/decider allowed for kind %s: %v", kind, err)
		}
	}
}

type noopConnectionAuthorizer struct{}

func (noopConnectionAuthorizer) SupportsAgentTools(string) bool { return true }
func (noopConnectionAuthorizer) GrantAgentConnectionInTx(context.Context, pgx.Tx, string, string, string) error {
	return nil
}
func (noopConnectionAuthorizer) SetAgentConnectionWritePolicyInTx(context.Context, pgx.Tx, string, string, string, string) error {
	return nil
}

func TestServiceHooksConcurrentReadWriteRace(t *testing.T) {
	t.Parallel()
	svc := New(nil)

	const workers = 6
	const iters = 200
	var wg sync.WaitGroup
	start := make(chan struct{})

	for i := range workers {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			<-start
			for j := range iters {
				if (id+j)%2 == 0 {
					svc.SetConnectionAuthorizer(noopConnectionAuthorizer{})
					svc.SetBrowserConnectionSkipper(&fakeBrowserConnectionSkipper{})
					svc.SetOnboarding(
						func(context.Context, pgx.Tx, *store.Queries, OnboardingHandoff) (messagecreation.Persisted, error) {
							return messagecreation.Persisted{}, nil
						},
						func(context.Context, pgx.Tx, string, string) ([]OnboardingConnection, error) {
							return nil, nil
						},
					)
					svc.RegisterDecisionExecutor(DecisionKindConnectorWrite, DecisionExecutor{
						Run: func(context.Context, ClaimedDecision) (DecisionResult, error) {
							return DecisionResult{Status: "succeeded"}, nil
						},
					})
					svc.SetHerdrDeliverer(func(context.Context, HerdrDelivery) string { return HerdrAnswerSent })
					svc.SetHerdrCoreDeliverer(func(context.Context, HerdrCoreDelivery) string { return HerdrCoreAnswerSent })
				} else {
					svc.SetConnectionAuthorizer(nil)
					svc.SetBrowserConnectionSkipper(nil)
					svc.SetOnboarding(nil, nil)
					svc.SetHerdrDeliverer(nil)
					svc.SetHerdrCoreDeliverer(nil)
				}
			}
		}(i)
	}

	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			for range iters {
				_ = svc.connectionAuthorizer()
				_ = svc.browserConnectionSkipper()
				_ = svc.onboardingHandoffWriter()
				_ = svc.onboardingConnectionsReader()
				_, _ = svc.decisionExecutor(DecisionKindConnectorWrite)
				_ = svc.herdrAnswerDeliverer()
				_ = svc.herdrCoreAnswerDeliverer()
			}
		}()
	}

	close(start)
	wg.Wait()
}

// lockRank encodes the canonical typedcard transaction lock hierarchy:
//
//	1: room-membership advisory lock
//	2: decision and message_card row locks
//	3: rooms delivery row lock
type lockRank int

const (
	rankNone           lockRank = 0
	rankRoomMembership lockRank = 1
	rankDecisionCard   lockRank = 2
	rankRoomRow        lockRank = 3
)

type fakeDecisionState struct {
	id               string
	tenantID         string
	roomID           string
	messageID        string
	kind             string
	requestedByID    string
	deciderID        string
	deciderAccountID string
	agentMgmtID      string
	alterEgoTaskID   string
	status           string
	cardVersion      int64
	request          []byte
	view             []byte
	answer           []byte
	result           []byte
	expiresAt        pgtype.Timestamptz
	decidedAt        pgtype.Timestamptz
	decidedByID      pgtype.Text
	roomLive         bool
	roomSeq          int64
	messages         map[string]string
	cardAdvances     int
	handoffPublishes int
	externalGrants   int
}

func (s *fakeDecisionState) clone() *fakeDecisionState {
	cp := *s
	cp.request = append([]byte(nil), s.request...)
	cp.view = append([]byte(nil), s.view...)
	cp.answer = append([]byte(nil), s.answer...)
	cp.result = append([]byte(nil), s.result...)
	cp.messages = make(map[string]string, len(s.messages))
	for k, v := range s.messages {
		cp.messages[k] = v
	}
	return &cp
}

type lockOrderFakeDB struct {
	t *testing.T

	stateMu sync.Mutex
	state   *fakeDecisionState

	// advisoryMu serializes transactions holding room-membership|<roomID>.
	advisoryMu sync.Mutex
	// rowMu serializes row-level mutations when a transaction does not take advisoryMu.
	rowMu sync.Mutex

	lockViolations atomic.Int64
}

func newLockOrderFakeDB(t *testing.T, initial *fakeDecisionState) *lockOrderFakeDB {
	t.Helper()
	if initial.messages == nil {
		initial.messages = map[string]string{}
	}
	return &lockOrderFakeDB{t: t, state: initial.clone()}
}

func (db *lockOrderFakeDB) begin(context.Context) (pgx.Tx, error) {
	return &lockOrderFakeTx{db: db}, nil
}

func (db *lockOrderFakeDB) snapshot() *fakeDecisionState {
	db.stateMu.Lock()
	defer db.stateMu.Unlock()
	return db.state.clone()
}

type lockOrderFakeTx struct {
	db              *lockOrderFakeDB
	hasAdvisoryLock bool
	hasRowLock      bool
	maxRank         lockRank
	heldRanks       map[lockRank]bool
	draft           *fakeDecisionState
	closed          bool
}

func (tx *lockOrderFakeTx) working() *fakeDecisionState {
	if tx.draft == nil {
		tx.db.stateMu.Lock()
		tx.draft = tx.db.state.clone()
		tx.db.stateMu.Unlock()
	}
	return tx.draft
}

func (tx *lockOrderFakeTx) acquireRank(rank lockRank, label string) error {
	if tx.heldRanks == nil {
		tx.heldRanks = map[lockRank]bool{}
	}
	if tx.heldRanks[rank] {
		return nil
	}
	if rank < tx.maxRank {
		tx.db.lockViolations.Add(1)
		return fmt.Errorf("lock order violation: acquired %s (rank %d) after rank %d", label, rank, tx.maxRank)
	}
	switch rank {
	case rankRoomMembership:
		tx.db.advisoryMu.Lock()
		tx.hasAdvisoryLock = true
		// Refresh working copy after acquiring the serialization lock.
		tx.db.stateMu.Lock()
		tx.draft = tx.db.state.clone()
		tx.db.stateMu.Unlock()
	case rankDecisionCard:
		if !tx.hasAdvisoryLock {
			tx.db.lockViolations.Add(1)
			return fmt.Errorf("lock order violation: acquired %s without room-membership advisory lock", label)
		}
		if !tx.hasRowLock {
			tx.db.rowMu.Lock()
			tx.hasRowLock = true
			tx.db.stateMu.Lock()
			tx.draft = tx.db.state.clone()
			tx.db.stateMu.Unlock()
		}
	case rankRoomRow:
		if !tx.hasAdvisoryLock {
			tx.db.lockViolations.Add(1)
			return fmt.Errorf("lock order violation: acquired %s without room-membership advisory lock", label)
		}
	}
	tx.heldRanks[rank] = true
	if rank > tx.maxRank {
		tx.maxRank = rank
	}
	return nil
}

func (tx *lockOrderFakeTx) releaseLocks() {
	if tx.hasRowLock {
		tx.hasRowLock = false
		tx.db.rowMu.Unlock()
	}
	if tx.hasAdvisoryLock {
		tx.hasAdvisoryLock = false
		tx.db.advisoryMu.Unlock()
	}
}

func (tx *lockOrderFakeTx) Begin(context.Context) (pgx.Tx, error) {
	return nil, errors.New("nested tx unsupported")
}

func (tx *lockOrderFakeTx) Commit(context.Context) error {
	if tx.closed {
		return nil
	}
	tx.closed = true
	if tx.draft != nil {
		tx.db.stateMu.Lock()
		tx.db.state = tx.draft.clone()
		tx.db.stateMu.Unlock()
	}
	tx.releaseLocks()
	return nil
}

func (tx *lockOrderFakeTx) Rollback(context.Context) error {
	if tx.closed {
		return nil
	}
	tx.closed = true
	tx.draft = nil
	tx.releaseLocks()
	return nil
}

func (tx *lockOrderFakeTx) CopyFrom(context.Context, pgx.Identifier, []string, pgx.CopyFromSource) (int64, error) {
	return 0, errors.New("CopyFrom unsupported")
}

func (tx *lockOrderFakeTx) SendBatch(context.Context, *pgx.Batch) pgx.BatchResults {
	panic("SendBatch unsupported")
}

func (tx *lockOrderFakeTx) LargeObjects() pgx.LargeObjects {
	panic("LargeObjects unsupported")
}

func (tx *lockOrderFakeTx) Prepare(context.Context, string, string) (*pgconn.StatementDescription, error) {
	return nil, errors.New("Prepare unsupported")
}

func (tx *lockOrderFakeTx) Conn() *pgx.Conn { return nil }

func (tx *lockOrderFakeTx) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	switch {
	case strings.Contains(sql, "-- name: AcquireAdvisoryTransactionLock"):
		key, _ := args[0].(string)
		if strings.HasPrefix(key, "room-membership|") {
			if err := tx.acquireRank(rankRoomMembership, key); err != nil {
				return pgconn.CommandTag{}, err
			}
		}
		return pgconn.NewCommandTag("SELECT 1"), nil

	case strings.Contains(sql, "-- name: LockTenantDeliveryRooms"),
		strings.Contains(sql, "-- name: LockCardRooms"):
		if err := tx.acquireRank(rankRoomRow, "rooms"); err != nil {
			return pgconn.CommandTag{}, err
		}
		return pgconn.NewCommandTag("SELECT 1"), nil

	case strings.Contains(sql, "UPDATE decisions SET status='expired'"):
		st := tx.working()
		if st.status != "pending" && st.status != "authorizing" {
			return pgconn.NewCommandTag("UPDATE 0"), nil
		}
		st.status = "expired"
		return pgconn.NewCommandTag("UPDATE 1"), nil

	case strings.Contains(sql, "UPDATE decisions SET status='executing'"):
		st := tx.working()
		st.status = "executing"
		return pgconn.NewCommandTag("UPDATE 1"), nil

	case strings.Contains(sql, "UPDATE decisions SET status='unknown'"):
		st := tx.working()
		st.status = "unknown"
		st.result = []byte(`{"outcome":"TeamHub stopped while running this request, so it may have taken effect."}`)
		return pgconn.NewCommandTag("UPDATE 1"), nil

	case strings.Contains(sql, "UPDATE decisions SET status=$2, result=$3, finished_at=clock_timestamp()"):
		st := tx.working()
		if st.status != "executing" {
			return pgconn.NewCommandTag("UPDATE 0"), nil
		}
		st.status = args[1].(string)
		st.result = append([]byte(nil), args[2].([]byte)...)
		return pgconn.NewCommandTag("UPDATE 1"), nil

	case strings.Contains(sql, "UPDATE decisions SET status=$2, answer=$3, result=$4"):
		st := tx.working()
		if st.status != "pending" {
			return pgconn.NewCommandTag("UPDATE 0"), nil
		}
		st.status = args[1].(string)
		st.answer = append([]byte(nil), args[2].([]byte)...)
		st.result = append([]byte(nil), args[3].([]byte)...)
		st.decidedAt = pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
		st.decidedByID = pgtype.Text{String: args[4].(string), Valid: true}
		return pgconn.NewCommandTag("UPDATE 1"), nil

	default:
		return pgconn.CommandTag{}, fmt.Errorf("unexpected Exec SQL: %s", sql)
	}
}

func (tx *lockOrderFakeTx) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	switch {
	case strings.Contains(sql, "-- name: LocateDecision"):
		st := tx.working()
		if args[0].(string) != st.id {
			return fakeRow{err: pgx.ErrNoRows}
		}
		return fakeRow{vals: []any{st.tenantID, st.roomID}}

	case strings.Contains(sql, "-- name: GetDecisionAuthority"):
		if err := tx.acquireRank(rankDecisionCard, "GetDecisionAuthority"); err != nil {
			return fakeRow{err: err}
		}
		st := tx.working()
		accountID := args[0].(string)
		decisionID := args[1].(string)
		if decisionID != st.id {
			return fakeRow{err: pgx.ErrNoRows}
		}
		callerActorID := st.deciderID
		if accountID != st.deciderAccountID {
			callerActorID = "actor_other"
		}
		open := (st.status == "pending" || (st.kind == DecisionKindConnectionAuth && st.status == "authorizing")) &&
			(!st.expiresAt.Valid || st.expiresAt.Time.After(time.Now()))
		return fakeRow{vals: []any{
			st.messageID, st.deciderID, callerActorID, st.cardVersion,
			st.kind, st.tenantID, st.roomID, st.requestedByID,
			"", st.request, st.view, st.status, open, "private",
		}}

	case strings.Contains(sql, "SELECT decision.status, extract(epoch FROM decision.expires_at-clock_timestamp())"):
		if err := tx.acquireRank(rankDecisionCard, "ExpireDecision FOR UPDATE OF decision, card"); err != nil {
			return fakeRow{err: err}
		}
		st := tx.working()
		if args[0].(string) != st.id || !st.expiresAt.Valid {
			return fakeRow{err: pgx.ErrNoRows}
		}
		remaining := time.Until(st.expiresAt.Time).Seconds()
		return fakeRow{vals: []any{st.status, remaining, st.kind, st.request, st.requestedByID, st.deciderID, st.alterEgoTaskID}}

	case strings.Contains(sql, "SELECT kind, tenant_id, room_id, requested_by_actor_id, decider_actor_id, request, status"):
		// claimDecision takes a row lock on decisions without room-membership lock (executor claim tx).
		if !tx.hasRowLock {
			tx.db.rowMu.Lock()
			tx.hasRowLock = true
			tx.db.stateMu.Lock()
			tx.draft = tx.db.state.clone()
			tx.db.stateMu.Unlock()
		}
		st := tx.working()
		if args[0].(string) != st.id {
			return fakeRow{err: pgx.ErrNoRows}
		}
		return fakeRow{vals: []any{
			st.kind, st.tenantID, st.roomID, st.requestedByID, st.deciderID, st.request, st.status, st.view, st.answer,
		}}

	case strings.Contains(sql, "-- name: LockHerdrAnswerDecision"):
		if err := tx.acquireRank(rankDecisionCard, "LockHerdrAnswerDecision"); err != nil {
			return fakeRow{err: err}
		}
		st := tx.working()
		if args[0].(string) != st.id {
			return fakeRow{err: pgx.ErrNoRows}
		}
		return fakeRow{vals: []any{
			st.kind, st.tenantID, st.deciderID, st.status,
			st.request, st.view, st.answer, st.result, st.agentMgmtID,
		}}

	case strings.Contains(sql, "SELECT decision.kind, decision.tenant_id, decision.room_id, decision.message_id"):
		if err := tx.acquireRank(rankDecisionCard, "handOffDecisionInTx FOR UPDATE OF decision, card"); err != nil {
			return fakeRow{err: err}
		}
		st := tx.working()
		if args[0].(string) != st.id {
			return fakeRow{err: pgx.ErrNoRows}
		}
		return fakeRow{vals: []any{
			st.kind, st.tenantID, st.roomID, st.messageID,
			st.requestedByID, st.deciderID, st.status, st.request, st.view,
			st.answer, st.result, pgtype.Text{}, st.agentMgmtID, st.roomLive,
		}}

	case strings.Contains(sql, "SELECT EXISTS(SELECT 1 FROM messages WHERE id=$1)"):
		st := tx.working()
		_, exists := st.messages[args[0].(string)]
		return fakeRow{vals: []any{exists}}

	case strings.Contains(sql, "UPDATE decisions SET status=$2, answer=$3, decided_at=clock_timestamp()"):
		st := tx.working()
		if st.status != "pending" && st.status != "authorizing" {
			return fakeRow{err: pgx.ErrNoRows}
		}
		st.status = args[1].(string)
		st.answer = append([]byte(nil), args[2].([]byte)...)
		st.decidedAt = pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
		st.decidedByID = pgtype.Text{String: args[4].(string), Valid: true}
		lifetime := args[3].(float64)
		clearExpiry := args[5].(bool)
		if clearExpiry {
			st.expiresAt = pgtype.Timestamptz{}
		} else if lifetime > 0 {
			st.expiresAt = pgtype.Timestamptz{Time: time.Now().Add(time.Duration(lifetime * float64(time.Second))), Valid: true}
		}
		return fakeRow{vals: []any{st.expiresAt}}

	case strings.Contains(sql, "SELECT COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id) FROM agent_registrations"):
		st := tx.working()
		return fakeRow{vals: []any{st.deciderID}}

	case strings.Contains(sql, "-- name: GetExternalAskerByIdentity"):
		return fakeRow{err: pgx.ErrNoRows}

	case strings.Contains(sql, "-- name: CountActiveExternalAskersForAgent"):
		st := tx.working()
		return fakeRow{vals: []any{int64(st.externalGrants)}}

	case strings.Contains(sql, "-- name: UpsertExternalAsker"):
		st := tx.working()
		st.externalGrants++
		now := pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
		return fakeRow{vals: []any{
			args[0].(string), st.tenantID, st.requestedByID, "slack", "ws_1", "u_1", "Alice", st.deciderID, "active", now, now, pgtype.Timestamptz{},
		}}

	case strings.Contains(sql, "-- name: GetActor"):
		st := tx.working()
		actorID := args[0].(string)
		now := pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
		if actorID == st.deciderID {
			return fakeRow{vals: []any{st.deciderID, st.tenantID, "human", "Alice", pgtype.Text{String: st.deciderAccountID, Valid: true}, pgtype.Text{}, now}}
		}
		return fakeRow{vals: []any{st.requestedByID, st.tenantID, "agent", "Nova", pgtype.Text{}, pgtype.Text{}, now}}

	case strings.Contains(sql, "-- name: GetThreadRoomByRoomID"):
		return fakeRow{err: pgx.ErrNoRows}

	case strings.Contains(sql, "-- name: CreateMessageCreatedRoomEvent "):
		st := tx.working()
		st.handoffPublishes++
		return fakeRow{vals: []any{args[3].(int64), int64(1)}}

	case strings.Contains(sql, "-- name: CreateMessage "):
		st := tx.working()
		msgID := args[0].(string)
		body := args[4].(string)
		st.messages[msgID] = body
		now := pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
		deliveryMode, _ := args[8].(string)
		if deliveryMode == "" {
			deliveryMode = "queue"
		}
		var mentionEveryone bool
		if len(args) > 22 {
			mentionEveryone, _ = args[22].(bool)
		}
		var runtimeDirectives []byte
		if len(args) > 23 {
			runtimeDirectives, _ = args[23].([]byte)
		}
		var cancelGoal bool
		if len(args) > 24 {
			cancelGoal, _ = args[24].(bool)
		}
		return fakeRow{vals: []any{
			msgID, st.tenantID, st.roomID, args[3].(string), body, args[5].([]byte),
			args[6].(pgtype.Text), args[7].(string), deliveryMode, now, pgtype.Text{}, pgtype.Text{}, mentionEveryone,
			runtimeDirectives, cancelGoal,
		}}

	case strings.Contains(sql, "-- name: AllocateRoomSeq "):
		st := tx.working()
		st.roomSeq++
		return fakeRow{vals: []any{st.roomSeq}}

	case strings.Contains(sql, "-- name: CreateRoomEvent "):
		st := tx.working()
		now := pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
		return fakeRow{vals: []any{
			args[0], st.tenantID, st.roomID, args[3], args[4],
			args[5], args[6], args[7], now,
		}}

	case strings.Contains(sql, "-- name: GetTypedCardMessage"):
		st := tx.working()
		now := pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
		return fakeRow{vals: []any{
			st.messageID, st.tenantID, st.roomID, "Approval needed", []byte(`[]`),
			pgtype.Text{}, "conversation", now,
			st.requestedByID, "agent", "Nova", pgtype.Text{}, pgtype.Text{}, now,
		}}

	case strings.Contains(sql, "-- name: GetMessageCard"):
		st := tx.working()
		now := pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
		return fakeRow{vals: []any{
			st.messageID, st.tenantID, st.roomID, pgtype.Text{},
			st.deciderID, "personal_notice", "decision_requested", st.cardVersion, now, now,
		}}

	default:
		return fakeRow{err: fmt.Errorf("unexpected QueryRow SQL: %s", sql)}
	}
}

func (tx *lockOrderFakeTx) Query(_ context.Context, sql string, _ ...any) (pgx.Rows, error) {
	st := tx.working()
	now := pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
	switch {
	case strings.Contains(sql, "-- name: AdvanceCardVersions"):
		if err := tx.acquireRank(rankDecisionCard, "AdvanceCardVersions"); err != nil {
			return nil, err
		}
		st.cardVersion++
		st.cardAdvances++
		return &fakeRows{rows: [][]any{{st.messageID, st.roomID, st.cardVersion, st.roomLive}}}, nil

	case strings.Contains(sql, "-- name: ListMessageCards"):
		return &fakeRows{rows: [][]any{{
			st.messageID, st.tenantID, st.roomID, pgtype.Text{},
			st.deciderID, "personal_notice", "decision_requested", st.cardVersion, now, now,
		}}}, nil

	case strings.Contains(sql, "-- name: ListDecisionsByMessages"):
		return &fakeRows{rows: [][]any{{
			st.id, st.tenantID, st.roomID, st.messageID, st.kind,
			st.requestedByID, st.deciderID, pgtype.Text{}, st.status,
			st.request, st.view, st.answer, st.result, st.expiresAt,
			st.decidedAt, st.decidedByID, pgtype.Timestamptz{}, now, false,
		}}}, nil

	case strings.Contains(sql, "-- name: ListActorsByTenantIDs"):
		return &fakeRows{rows: [][]any{
			{st.deciderID, st.tenantID, "human", "Alice", pgtype.Text{String: st.deciderAccountID, Valid: true}, pgtype.Text{}, now},
			{st.requestedByID, st.tenantID, "agent", "Nova", pgtype.Text{}, pgtype.Text{}, now},
		}}, nil

	case strings.Contains(sql, "-- name: ListMessageAttachments"):
		return &fakeRows{}, nil

	default:
		return nil, fmt.Errorf("unexpected Query SQL: %s", sql)
	}
}

type fakeRow struct {
	vals []any
	err  error
}

func (r fakeRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	if len(dest) != len(r.vals) {
		return fmt.Errorf("fakeRow scan mismatch: got %d dests, have %d vals", len(dest), len(r.vals))
	}
	for i := range dest {
		if err := assignFakeVal(dest[i], r.vals[i]); err != nil {
			return fmt.Errorf("col %d: %w", i, err)
		}
	}
	return nil
}

type fakeRows struct {
	rows   [][]any
	index  int
	closed bool
}

func (r *fakeRows) Close()                                       { r.closed = true }
func (r *fakeRows) Err() error                                   { return nil }
func (r *fakeRows) CommandTag() pgconn.CommandTag                { return pgconn.CommandTag{} }
func (r *fakeRows) FieldDescriptions() []pgconn.FieldDescription { return nil }
func (r *fakeRows) RawValues() [][]byte                          { return nil }
func (r *fakeRows) Conn() *pgx.Conn                              { return nil }
func (r *fakeRows) TypeMap() *pgtype.Map                         { return nil }
func (r *fakeRows) Values() ([]any, error)                       { return nil, nil }
func (r *fakeRows) Next() bool {
	if r.closed || r.index >= len(r.rows) {
		return false
	}
	r.index++
	return true
}
func (r *fakeRows) Scan(dest ...any) error {
	return fakeRow{vals: r.rows[r.index-1]}.Scan(dest...)
}

func assignFakeVal(dest, val any) error {
	switch d := dest.(type) {
	case *string:
		*d = val.(string)
	case *int64:
		*d = val.(int64)
	case *float64:
		*d = val.(float64)
	case *bool:
		*d = val.(bool)
	case *[]byte:
		if val == nil {
			*d = nil
		} else {
			*d = append([]byte(nil), val.([]byte)...)
		}
	case *json.RawMessage:
		if val == nil {
			*d = nil
		} else {
			*d = append(json.RawMessage(nil), val.([]byte)...)
		}
	case *pgtype.Text:
		*d = val.(pgtype.Text)
	case *pgtype.Timestamptz:
		*d = val.(pgtype.Timestamptz)
	default:
		return fmt.Errorf("unsupported dest type %T", dest)
	}
	return nil
}

func TestDecideAndExpireCanonicalLockOrderAndConcurrency(t *testing.T) {
	t.Parallel()
	permView, _ := json.Marshal(RuntimePermissionCard{Kind: "code", Title: "Run tests", Tool: "Bash", Input: "{}"})
	sealedPermReq, _, err := sealDecisionRequestEnvelope(DecisionKindRuntimePermission, permView, []byte(`{"context_key":"ctx","action_digest":"dig","runtime":{}}`), TriggerSourceForeground)
	if err != nil {
		t.Fatalf("seal perm request: %v", err)
	}

	for round := range 20 {
		initial := &fakeDecisionState{
			id:               fmt.Sprintf("decision_race_%d", round),
			tenantID:         "tenant_1",
			roomID:           "room_1",
			messageID:        "msg_card_1",
			kind:             DecisionKindRuntimePermission,
			requestedByID:    "actor_nova",
			deciderID:        "actor_alice",
			deciderAccountID: "account_alice",
			agentMgmtID:      "agent_nova",
			status:           "pending",
			cardVersion:      1,
			request:          sealedPermReq,
			view:             permView,
			// Half the rounds are already past expiry so ExpireDecision races DecideDecision
			// when DecideDecision observes expired/open boundary; all rounds test lock order.
			expiresAt: pgtype.Timestamptz{Time: time.Now().Add(-time.Second), Valid: true},
			roomLive:  true,
		}
		// Give DecideDecision an open window on even rounds while ExpireDecision checks expiry.
		if round%2 == 0 {
			initial.expiresAt = pgtype.Timestamptz{Time: time.Now().Add(2 * time.Millisecond), Valid: true}
		}

		db := newLockOrderFakeDB(t, initial)
		svc := New(nil)
		svc.txBeginner = db.begin

		start := make(chan struct{})
		var wg sync.WaitGroup
		var decideErr error
		var decideRes CreateResult
		var expired bool
		var expireErr error

		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			decideRes, decideErr = svc.DecideDecision(t.Context(), "account_alice", initial.id, DecisionAnswerCommand{
				ExpectedVersion: 1,
				Decision:        "approve",
			})
		}()
		go func() {
			defer wg.Done()
			<-start
			expired, _, expireErr = svc.ExpireDecision(t.Context(), initial.id)
		}()
		close(start)
		wg.Wait()

		if db.lockViolations.Load() != 0 {
			t.Fatalf("round %d: lock order violations = %d", round, db.lockViolations.Load())
		}
		if expireErr != nil {
			t.Fatalf("round %d: ExpireDecision err = %v", round, expireErr)
		}
		if decideErr != nil && !errors.Is(decideErr, ErrConflict) {
			t.Fatalf("round %d: unexpected DecideDecision err = %v", round, decideErr)
		}

		final := db.snapshot()
		decided := decideErr == nil && decideRes.Status == http.StatusOK
		if decided && expired {
			t.Fatalf("round %d: both DecideDecision and ExpireDecision succeeded", round)
		}
		if decided && final.status != "approved" {
			t.Fatalf("round %d: decided status = %q, want approved", round, final.status)
		}
		if expired && final.status != "expired" {
			t.Fatalf("round %d: expired status = %q, want expired", round, final.status)
		}
		if final.handoffPublishes > 1 {
			t.Fatalf("round %d: duplicate handoff publishes = %d", round, final.handoffPublishes)
		}
	}
}

func TestExpireDecisionNotifiesOnDecisionSettled(t *testing.T) {
	t.Parallel()
	permView, _ := json.Marshal(RuntimePermissionCard{Kind: "code", Title: "Run tests", Tool: "Bash", Input: "{}"})
	sealedPermReq, _, err := sealDecisionRequestEnvelope(DecisionKindRuntimePermission, permView, []byte(`{"context_key":"ctx","action_digest":"dig","runtime":{}}`), TriggerSourceBackground)
	if err != nil {
		t.Fatalf("seal perm request: %v", err)
	}
	initial := &fakeDecisionState{
		id:               "decision_expire_notify_1",
		tenantID:         "tenant_1",
		roomID:           "room_1",
		messageID:        "msg_card_1",
		kind:             DecisionKindRuntimePermission,
		requestedByID:    "actor_nova",
		deciderID:        "actor_alice",
		deciderAccountID: "account_alice",
		agentMgmtID:      "agent_nova",
		status:           "pending",
		cardVersion:      1,
		request:          sealedPermReq,
		view:             permView,
		expiresAt:        pgtype.Timestamptz{Time: time.Now().Add(-time.Second), Valid: true},
		roomLive:         true,
	}
	db := newLockOrderFakeDB(t, initial)
	svc := New(nil)
	svc.txBeginner = db.begin

	var settled []DecisionSettledEvent
	svc.OnDecisionSettled(func(_ context.Context, event DecisionSettledEvent) error {
		settled = append(settled, event)
		return nil
	})

	expired, retryAfter, err := svc.ExpireDecision(t.Context(), initial.id)
	if err != nil {
		t.Fatalf("ExpireDecision err = %v", err)
	}
	if !expired || retryAfter != 0 {
		t.Fatalf("ExpireDecision = (expired=%v, retryAfter=%v), want (true, 0)", expired, retryAfter)
	}
	if len(settled) != 1 {
		t.Fatalf("settled callbacks = %d, want 1", len(settled))
	}
	got := settled[0]
	if got.DecisionID != initial.id || got.TenantID != "tenant_1" || got.RoomID != "room_1" ||
		got.Kind != DecisionKindRuntimePermission || got.RequestedByActorID != "actor_nova" ||
		got.DeciderActorID != "actor_alice" || got.Decision != "expired" || got.Status != "expired" {
		t.Fatalf("unexpected settled event: %+v", got)
	}
}

func TestDoubleDecideSingleWinnerAndIdempotentSideEffects(t *testing.T) {
	t.Parallel()
	extView, _ := json.Marshal(ExternalAccessRequestView{
		Prompt:              "Allow Alice?",
		AgentActorID:        "actor_nova",
		AgentDisplayName:    "Nova",
		Provider:            "slack",
		WorkspaceID:         "ws_1",
		ExternalUserID:      "u_1",
		ExternalDisplayName: "Alice",
	})
	extReq, _ := json.Marshal(externalAccessRequestPayload{
		AgentActorID:   "actor_nova",
		Provider:       "slack",
		WorkspaceID:    "ws_1",
		ExternalUserID: "u_1",
		DisplayName:    "Alice",
	})
	extReq, _, err := sealDecisionRequestEnvelope(DecisionKindExternalAccessRequest, extView, extReq, TriggerSourceForeground)
	if err != nil {
		t.Fatalf("seal external access request: %v", err)
	}

	initial := &fakeDecisionState{
		id:               "decision_ext_1",
		tenantID:         "tenant_1",
		roomID:           "room_1",
		messageID:        "msg_card_ext",
		kind:             DecisionKindExternalAccessRequest,
		requestedByID:    "actor_nova",
		deciderID:        "actor_alice",
		deciderAccountID: "account_alice",
		agentMgmtID:      "agent_nova",
		status:           "pending",
		cardVersion:      1,
		request:          extReq,
		view:             extView,
		expiresAt:        pgtype.Timestamptz{Time: time.Now().Add(time.Hour), Valid: true},
		roomLive:         true,
	}

	db := newLockOrderFakeDB(t, initial)
	svc := New(nil)
	svc.txBeginner = db.begin

	const contenders = 8
	start := make(chan struct{})
	var wg sync.WaitGroup
	var wins, conflicts atomic.Int64
	errs := make(chan error, contenders)

	for range contenders {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			res, err := svc.DecideDecision(t.Context(), "account_alice", initial.id, DecisionAnswerCommand{
				ExpectedVersion: 1,
				Decision:        "approve",
			})
			switch {
			case err == nil && res.Status == http.StatusOK:
				wins.Add(1)
			case errors.Is(err, ErrConflict):
				conflicts.Add(1)
			default:
				errs <- fmt.Errorf("unexpected decide result: status=%d err=%w", res.Status, err)
			}
		}()
	}
	close(start)
	wg.Wait()
	close(errs)

	for err := range errs {
		t.Fatal(err)
	}
	if db.lockViolations.Load() != 0 {
		t.Fatalf("lock order violations = %d", db.lockViolations.Load())
	}
	if wins.Load() != 1 || conflicts.Load() != contenders-1 {
		t.Fatalf("wins=%d conflicts=%d, want 1 and %d", wins.Load(), conflicts.Load(), contenders-1)
	}
	final := db.snapshot()
	if final.status != "succeeded" || final.cardVersion != 2 || final.externalGrants != 1 {
		t.Fatalf("final state = status:%q version:%d grants:%d, want succeeded/2/1", final.status, final.cardVersion, final.externalGrants)
	}
}

func TestHandOffAndRunDecisionIdempotencyAndLockOrder(t *testing.T) {
	t.Parallel()
	connView, _ := json.Marshal(ConnectorWriteView{
		Kind:  "message",
		App:   "gmail",
		Title: "Send quarterly update",
		Tool:  "GMAIL_SEND_EMAIL",
		Input: "{}",
	})
	sealedConnReq, connDigest, err := sealDecisionRequestEnvelope(DecisionKindConnectorWrite, connView, []byte(`{"connection_id":"conn_1","action_digest":"dig","action":{}}`), TriggerSourceForeground)
	if err != nil {
		t.Fatalf("seal connector_write request: %v", err)
	}
	connAnswer, _ := json.Marshal(decisionAnswer{Decision: "approve", ApprovedPayloadDigest: connDigest})
	initial := &fakeDecisionState{
		id:               "decision_run_1",
		tenantID:         "tenant_1",
		roomID:           "room_1",
		messageID:        "msg_card_run",
		kind:             DecisionKindConnectorWrite,
		requestedByID:    "actor_nova",
		deciderID:        "actor_alice",
		deciderAccountID: "account_alice",
		agentMgmtID:      "agent_nova",
		status:           "approved",
		cardVersion:      2,
		request:          sealedConnReq,
		view:             connView,
		answer:           connAnswer,
		roomLive:         true,
	}

	db := newLockOrderFakeDB(t, initial)
	svc := New(nil)
	svc.txBeginner = db.begin

	var execCount atomic.Int64
	svc.RegisterDecisionExecutor(DecisionKindConnectorWrite, DecisionExecutor{
		Rerun: false,
		Run: func(_ context.Context, _ ClaimedDecision) (DecisionResult, error) {
			execCount.Add(1)
			return DecisionResult{Status: "succeeded", Outcome: "Sent"}, nil
		},
	})

	// First RunDecision executes once and publishes the Room Agent handoff once.
	if _, err := svc.RunDecision(t.Context(), initial.id); err != nil {
		t.Fatalf("first RunDecision err = %v", err)
	}
	// Second RunDecision (simulating River retry) must NOT re-run the executor,
	// must NOT re-advance the card, and must NOT emit a duplicate handoff message.
	if _, err := svc.RunDecision(t.Context(), initial.id); err != nil {
		t.Fatalf("second RunDecision err = %v", err)
	}
	// Direct HandOffDecision retry must also be a strict no-op.
	if _, err := svc.HandOffDecision(t.Context(), initial.id); err != nil {
		t.Fatalf("HandOffDecision retry err = %v", err)
	}

	if db.lockViolations.Load() != 0 {
		t.Fatalf("lock order violations = %d", db.lockViolations.Load())
	}
	final := db.snapshot()
	if execCount.Load() != 1 {
		t.Fatalf("executor ran %d times, want 1", execCount.Load())
	}
	if final.handoffPublishes != 1 || final.cardAdvances != 1 || final.cardVersion != 3 {
		t.Fatalf("handoffPublishes=%d cardAdvances=%d cardVersion=%d, want 1/1/3",
			final.handoffPublishes, final.cardAdvances, final.cardVersion)
	}
	if _, ok := final.messages[decisionHandoffMessageID(initial.id)]; !ok {
		t.Fatalf("expected deterministic handoff message ID %q to be persisted", decisionHandoffMessageID(initial.id))
	}
}
