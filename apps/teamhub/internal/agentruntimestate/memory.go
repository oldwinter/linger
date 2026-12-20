package agentruntimestate

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"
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
	retiredEntryTTL            = 14 * 24 * time.Hour
)

var (
	monthKeyPattern    = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}$`)
	fingerprintPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

type storedMemoryTextFields struct {
	Summary string `json:"summary"`
	Memory  string `json:"memory"`
}

type memoryDocumentCommitSideEffects struct {
	SalvagedJournals []memorySalvageJournalInput `json:"salvaged_journals"`
	RetiredEntries   []memoryRetiredEntryPayload `json:"retired_entries"`
	RevisionSource   string                      `json:"revision_source"`
}

type memorySalvageJournalInput struct {
	MonthKey   string     `json:"month_key"`
	EntryLine  string     `json:"entry_line"`
	OccurredAt *time.Time `json:"occurred_at,omitempty"`
}

type memoryRetiredEntryPayload struct {
	NormalizedText string    `json:"normalized_text"`
	Fingerprint    string    `json:"fingerprint"`
	Reason         string    `json:"reason"`
	RetiredAt      time.Time `json:"retired_at"`
	ExpiresAt      time.Time `json:"expires_at"`
}

// Memory is derived data. Contexts, accepted inputs and Local Runs remain the
// sole execution authority; this document only records extraction/publication
// progress alongside projected deterministic monthly work journals and active
// 14-day retired-line anti-resurrection fingerprints.
func (s *Service) ReadMemory(ctx context.Context, agentID string) (json.RawMessage, error) {
	return s.ReadMemoryView(ctx, agentID, "", false)
}

// ReadMemoryView returns the read-only runtime projection unless the internal
// maintenance coordinator explicitly requests the source document.
func (s *Service) ReadMemoryView(ctx context.Context, agentID, roomID string, maintenance bool) (json.RawMessage, error) {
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
	queries := store.New(s.pool)
	entries, err := queries.ListAgentMemoryJournalEntries(ctx, agentID)
	if err != nil {
		return nil, err
	}
	retiredRows, err := queries.ListActiveAgentMemoryRetiredEntries(ctx, agentID)
	if err != nil {
		return nil, err
	}
	var journalMap map[string]string
	if len(entries) > 0 {
		_, journalMap = RenderMonthlyJournals(entries)
	}
	retired := projectRetiredEntries(retiredRows)
	var forgotten []string
	if !maintenance {
		// Only the background anti-resurrection guard needs the full ledger.
		retired = slices.DeleteFunc(retired, func(entry memoryRetiredEntryPayload) bool {
			if entry.Reason != "forgotten" {
				return false
			}
			forgotten = append(forgotten, strings.ToLower(entry.NormalizedText))
			return true
		})
	}
	projected, err := attachMemoryProjections(data, journalMap, retired)
	if err != nil {
		return nil, err
	}
	return projectMemoryReviews(agentID, roomID, projected, maintenance, forgotten...)
}

// CommitMemory performs an optimistic compare-and-swap update of one Agent's
// working memory document. Whenever summary or memory text changes, it records
// a 90-day revision snapshot for audit and conflict-aware Undo, and atomically
// persists any Stage-0 salvaged status-line journal entries and 14-day retired
// anti-resurrection fingerprints.
func (s *Service) CommitMemory(ctx context.Context, agentID string, revision int64, document json.RawMessage) (json.RawMessage, error) {
	if revision < 0 || revision >= maxMemoryRevisionNumber {
		return nil, ErrInvalid
	}
	if err := validateMemoryDocument(document); err != nil {
		return nil, err
	}
	var sideEffects memoryDocumentCommitSideEffects
	_ = json.Unmarshal(document, &sideEffects)
	revisionSource := "runtime_consolidation"
	switch strings.TrimSpace(sideEffects.RevisionSource) {
	case "", "runtime_consolidation":
		revisionSource = "runtime_consolidation"
	case "salvage", "forget":
		revisionSource = strings.TrimSpace(sideEffects.RevisionSource)
	default:
		return nil, ErrInvalid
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
		// Only sponsor-authorized writes can create or release decisions.
		reviews, err := reconcileReviews(agentID, storedReviews(beforeDoc), extractStoredMemoryFields(document).Memory, "")
		if err != nil {
			return nil, err
		}
		stored, err := writeReviews(document, reviews)
		if err != nil || len(stored) > maxAgentMemoryDocumentSize {
			return nil, ErrInvalid
		}
		if _, err := projectMemoryReviews(agentID, "", stored, false); err != nil {
			return nil, err
		}
		var result []byte
		var newRevision int64
		if revision == 0 {
			err = tx.QueryRow(ctx, `INSERT INTO agent_memories(agent_id,revision,document)
              SELECT agent_management_id,1,jsonb_set($2::jsonb - 'journals' - 'salvaged_journals' - 'retired_entries' - 'revision_source','{revision}','1'::jsonb)
              FROM agent_registrations WHERE agent_management_id=$1 AND status='active'
              ON CONFLICT (agent_id) DO NOTHING RETURNING revision, document`, agentID, stored).Scan(&newRevision, &result)
		} else {
			err = tx.QueryRow(ctx, `UPDATE agent_memories m SET revision=m.revision+1,
                document=jsonb_set($3::jsonb - 'journals' - 'salvaged_journals' - 'retired_entries' - 'revision_source','{revision}',to_jsonb(m.revision+1))
                FROM agent_registrations a WHERE m.agent_id=$1 AND m.revision=$2
                AND a.agent_management_id=m.agent_id AND a.status='active' RETURNING m.revision, m.document`, agentID, revision, stored).Scan(&newRevision, &result)
		}
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrConflict
		}
		if err != nil {
			return nil, err
		}

		now := time.Now().UTC()
		for _, salvaged := range sideEffects.SalvagedJournals {
			monthKey := strings.TrimSpace(salvaged.MonthKey)
			entryLine := strings.TrimSpace(salvaged.EntryLine)
			if !monthKeyPattern.MatchString(monthKey) || entryLine == "" || len(entryLine) > 1000 {
				return nil, ErrInvalid
			}
			occurredAt := now
			if salvaged.OccurredAt != nil && !salvaged.OccurredAt.IsZero() {
				occurredAt = salvaged.OccurredAt.UTC()
			}
			fp := sha256HexString(normalizeMemoryLineKey(entryLine))
			if _, err := queries.InsertAgentMemorySalvageJournalEntry(ctx, store.InsertAgentMemorySalvageJournalEntryParams{
				ID:               idgen.New("amj"),
				AgentID:          agentID,
				MonthKey:         monthKey,
				EntryLine:        entryLine,
				EntryFingerprint: fp,
				OccurredAt:       pgtype.Timestamptz{Time: occurredAt, Valid: true},
			}); err != nil {
				return nil, err
			}
		}

		if len(sideEffects.RetiredEntries) > 0 {
			for _, retired := range sideEffects.RetiredEntries {
				text := strings.TrimSpace(retired.NormalizedText)
				fp := strings.TrimSpace(retired.Fingerprint)
				reason := strings.TrimSpace(retired.Reason)
				if text == "" || len(text) > 2000 || !fingerprintPattern.MatchString(fp) {
					return nil, ErrInvalid
				}
				if reason == "" {
					reason = "retired"
				}
				if reason != "retired" && reason != "forgotten" && reason != "salvaged" {
					return nil, ErrInvalid
				}
				retiredAt := retired.RetiredAt.UTC()
				if retiredAt.IsZero() {
					retiredAt = now
				}
				expiresAt := retired.ExpiresAt.UTC()
				if expiresAt.IsZero() {
					expiresAt = retiredAt.Add(retiredEntryTTL)
				}
				if !expiresAt.After(now) {
					continue
				}
				if err := recordAgentMemoryRetiredEntry(
					ctx,
					queries,
					agentID,
					text,
					fp,
					reason,
					retiredAt,
					expiresAt,
				); err != nil {
					return nil, err
				}
			}
			if _, err := queries.DeleteExpiredAgentMemoryRetiredEntriesForAgent(ctx, agentID); err != nil {
				return nil, err
			}
		}

		before := extractStoredMemoryFields(beforeDoc)
		after := extractStoredMemoryFields(result)
		if before.Memory != after.Memory || before.Summary != after.Summary {
			rev := store.InsertAgentMemoryRevisionParams{
				ID:            idgen.New("amrev"),
				AgentID:       agentID,
				Revision:      newRevision,
				Source:        revisionSource,
				ActorID:       pgtype.Text{},
				Note:          "",
				BeforeSummary: before.Summary,
				AfterSummary:  after.Summary,
				BeforeMemory:  before.Memory,
				AfterMemory:   after.Memory,
			}
			if err := recordAgentMemoryRevision(ctx, queries, rev); err != nil {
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
		retiredRows, err := queries.ListActiveAgentMemoryRetiredEntries(ctx, agentID)
		if err != nil {
			return nil, err
		}
		var journalMap map[string]string
		if len(entries) > 0 {
			_, journalMap = RenderMonthlyJournals(entries)
		}
		clean, err := writeReviews(result, nil)
		if err != nil {
			return nil, err
		}
		return attachMemoryProjections(clean, journalMap, projectRetiredEntries(retiredRows))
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

func projectRetiredEntries(rows []store.AgentMemoryRetiredEntry) []memoryRetiredEntryPayload {
	if len(rows) == 0 {
		return nil
	}
	out := make([]memoryRetiredEntryPayload, 0, len(rows))
	for _, row := range rows {
		out = append(out, memoryRetiredEntryPayload{
			NormalizedText: row.NormalizedText,
			Fingerprint:    row.Fingerprint,
			Reason:         row.Reason,
			RetiredAt:      row.RetiredAt.Time.UTC(),
			ExpiresAt:      row.ExpiresAt.Time.UTC(),
		})
	}
	return out
}

func attachMemoryProjections(
	raw []byte,
	journals map[string]string,
	retired []memoryRetiredEntryPayload,
) (json.RawMessage, error) {
	if len(journals) == 0 && len(retired) == 0 {
		return raw, nil
	}
	var envelope map[string]json.RawMessage
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return nil, err
	}
	if len(journals) > 0 {
		encodedJournals, err := json.Marshal(journals)
		if err != nil {
			return nil, err
		}
		envelope["journals"] = encodedJournals
	}
	if len(retired) > 0 {
		encodedRetired, err := json.Marshal(retired)
		if err != nil {
			return nil, err
		}
		envelope["retired_entries"] = encodedRetired
	}
	out, err := json.Marshal(envelope)
	if err != nil {
		return nil, err
	}
	return out, nil
}

func sha256HexString(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func recordAgentMemoryRetiredEntry(
	ctx context.Context,
	queries *store.Queries,
	agentID, normalizedText, fingerprint, reason string,
	retiredAt, expiresAt time.Time,
) error {
	return queries.UpsertAgentMemoryRetiredEntry(ctx, store.UpsertAgentMemoryRetiredEntryParams{
		ID:             idgen.New("amret"),
		AgentID:        agentID,
		NormalizedText: normalizedText,
		Fingerprint:    fingerprint,
		Reason:         reason,
		RetiredAt:      pgtype.Timestamptz{Time: retiredAt, Valid: true},
		ExpiresAt:      pgtype.Timestamptz{Time: expiresAt, Valid: true},
	})
}

func recordAgentMemoryRevision(
	ctx context.Context,
	queries *store.Queries,
	params store.InsertAgentMemoryRevisionParams,
) error {
	_, err := queries.InsertAgentMemoryRevision(ctx, params)
	return err
}
