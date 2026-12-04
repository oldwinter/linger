package agentruntimestate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	defaultEmptyMemoryDocument = `{"revision":0,"summary":"","memory":"","sessions":{},"cursors":{}}`
	maxMemoryRevisionNumber    = 9007199254740991
	maxAgentMemoryDocumentSize = 4 << 20
	maxAgentMemoryBytes        = 200000
	maxAgentMemorySummaryBytes = 8000
	maxAgentMemoryNoteRunes    = 500
)

type storedMemoryTextFields struct {
	Summary string `json:"summary"`
	Memory  string `json:"memory"`
}

// Memory is derived data. Contexts, accepted inputs and Local Runs remain the
// sole execution authority; this document only records extraction/publication
// progress alongside projected deterministic monthly work journals.
func (s *Service) ReadMemory(ctx context.Context, agentID string) (json.RawMessage, error) {
	var data []byte
	// The revision column is the CAS authority; document.revision may lag it.
	err := s.pool.QueryRow(ctx, `SELECT COALESCE(jsonb_set(m.document,'{revision}',to_jsonb(m.revision)), '{"revision":0,"summary":"","memory":"","sessions":{},"cursors":{}}'::jsonb)
        FROM agent_registrations a LEFT JOIN agent_memories m ON m.agent_id=a.agent_management_id
        WHERE a.agent_management_id=$1 AND a.status='active'`, agentID).Scan(&data)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	entries, err := store.New(s.pool).ListAgentMemoryJournalEntries(ctx, agentID)
	if err != nil {
		return nil, err
	}
	if len(entries) == 0 {
		return data, nil
	}
	_, journalMap := RenderMonthlyJournals(entries)
	if len(journalMap) == 0 {
		return data, nil
	}
	return attachJournalsToMemoryDocument(data, journalMap)
}

// CommitMemory performs an optimistic compare-and-swap update of one Agent's
// working memory document. Whenever summary or memory text changes, it records
// a 90-day revision snapshot for audit and conflict-aware Undo.
func (s *Service) CommitMemory(ctx context.Context, agentID string, revision int64, document json.RawMessage) (json.RawMessage, error) {
	if revision < 0 || revision >= maxMemoryRevisionNumber {
		return nil, ErrInvalid
	}
	if err := validateMemoryDocument(document); err != nil {
		return nil, err
	}
	return executeTx(ctx, s, func(ctx context.Context, tx pgx.Tx, queries *store.Queries) (json.RawMessage, error) {
		var beforeDoc []byte
		if revision > 0 {
			err := tx.QueryRow(ctx, `SELECT m.document
                FROM agent_memories m
                JOIN agent_registrations a ON a.agent_management_id = m.agent_id
                WHERE m.agent_id=$1 AND m.revision=$2 AND a.status='active'
                FOR UPDATE OF m`, agentID, revision).Scan(&beforeDoc)
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, ErrConflict
			}
			if err != nil {
				return nil, err
			}
		}
		var result []byte
		var newRevision int64
		var err error
		if revision == 0 {
			err = tx.QueryRow(ctx, `INSERT INTO agent_memories(agent_id,revision,document)
              SELECT agent_management_id,1,jsonb_set($2::jsonb - 'journals','{revision}','1'::jsonb)
              FROM agent_registrations WHERE agent_management_id=$1 AND status='active'
              ON CONFLICT (agent_id) DO NOTHING RETURNING revision, document`, agentID, document).Scan(&newRevision, &result)
		} else {
			err = tx.QueryRow(ctx, `UPDATE agent_memories m SET revision=m.revision+1,
                document=jsonb_set($3::jsonb - 'journals','{revision}',to_jsonb(m.revision+1))
                FROM agent_registrations a WHERE m.agent_id=$1 AND m.revision=$2
                AND a.agent_management_id=m.agent_id AND a.status='active' RETURNING m.revision, m.document`, agentID, revision, document).Scan(&newRevision, &result)
		}
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrConflict
		}
		if err != nil {
			return nil, err
		}
		before := extractStoredMemoryFields(beforeDoc)
		after := extractStoredMemoryFields(result)
		if before.Memory != after.Memory || before.Summary != after.Summary {
			if _, err := queries.InsertAgentMemoryRevision(ctx, store.InsertAgentMemoryRevisionParams{
				ID:            idgen.New("amrev"),
				AgentID:       agentID,
				Revision:      newRevision,
				Source:        "runtime_consolidation",
				ActorID:       pgtype.Text{},
				Note:          "",
				BeforeSummary: before.Summary,
				AfterSummary:  after.Summary,
				BeforeMemory:  before.Memory,
				AfterMemory:   after.Memory,
			}); err != nil {
				return nil, err
			}
			if _, err := queries.DeleteExpiredAgentMemoryRevisionsForAgent(ctx, agentID); err != nil {
				return nil, err
			}
		}
		entries, err := queries.ListAgentMemoryJournalEntries(ctx, agentID)
		if err != nil {
			return nil, err
		}
		if len(entries) == 0 {
			return result, nil
		}
		_, journalMap := RenderMonthlyJournals(entries)
		if len(journalMap) == 0 {
			return result, nil
		}
		return attachJournalsToMemoryDocument(result, journalMap)
	})
}

func extractStoredMemoryFields(raw []byte) storedMemoryTextFields {
	if len(raw) == 0 {
		return storedMemoryTextFields{}
	}
	var fields storedMemoryTextFields
	_ = json.Unmarshal(raw, &fields)
	return fields
}

// validateMemoryDocument enforces the agent_memories schema constraints at the
// service boundary so invalid payloads return ErrInvalid (HTTP 400) instead of
// surfacing PostgreSQL CHECK constraint violations as internal errors.
func validateMemoryDocument(document json.RawMessage) error {
	if len(document) > maxAgentMemoryDocumentSize || !utf8.Valid(document) || !json.Valid(document) {
		return ErrInvalid
	}
	trimmed := bytes.TrimSpace(document)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return ErrInvalid
	}
	var envelope map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &envelope); err != nil || envelope == nil {
		return ErrInvalid
	}
	if rawMemory, exists := envelope["memory"]; exists {
		if err := validateMemoryStringField(rawMemory, maxAgentMemoryBytes); err != nil {
			return err
		}
	}
	if rawSummary, exists := envelope["summary"]; exists {
		if err := validateMemoryStringField(rawSummary, maxAgentMemorySummaryBytes); err != nil {
			return err
		}
	}
	return nil
}

func validateMemoryStringField(raw json.RawMessage, maxBytes int) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '"' {
		return ErrInvalid
	}
	var value string
	if err := json.Unmarshal(trimmed, &value); err != nil {
		return ErrInvalid
	}
	if len(value) > maxBytes {
		return ErrInvalid
	}
	return nil
}

func attachJournalsToMemoryDocument(raw []byte, journals map[string]string) (json.RawMessage, error) {
	var envelope map[string]json.RawMessage
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return nil, err
	}
	encodedJournals, err := json.Marshal(journals)
	if err != nil {
		return nil, err
	}
	envelope["journals"] = encodedJournals
	out, err := json.Marshal(envelope)
	if err != nil {
		return nil, err
	}
	return out, nil
}
