// CommentService owns TeamHub's durable Room Document Comment state.

package document

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Errors returned by CommentService.
var (
	ErrCommentIdempotencyConflict    = errors.New("document Comment idempotency key reused")
	ErrCommentInvalidInput           = errors.New("invalid document Comment input")
	ErrCommentConflict               = errors.New("document Comment version conflict")
	ErrCommentForbidden              = errors.New("document Comment mutation forbidden")
	ErrCommentCapacity               = errors.New("document Comment capacity reached")
	ErrCommentRecoveryBudgetExceeded = errors.New("document Comment recovery bundle exceeds its configured limit")
)

const (
	maxCommentsPerThread   = 1000
	maxReactionsPerComment = 1000
)

// CommentService owns durable Room Document Comment state.
type CommentService struct {
	pool    *pgxpool.Pool
	runtime Runtime
}

// CommentActor is the author of a Comment.
type CommentActor struct {
	ID          string `json:"id"`
	TenantID    string `json:"tenant_id"`
	Kind        string `json:"kind"`
	DisplayName string `json:"display_name"`
}

type Segment struct {
	Type    string `json:"type"`
	Content string `json:"content"`
	ActorID string `json:"actor_id,omitempty"`
}

type AnchorInput struct {
	QuotedText    string `json:"quoted_text"`
	BlockID       string `json:"block_id"`
	ContextBefore string `json:"context_before"`
	ContextAfter  string `json:"context_after"`
}

type CreateThreadInput struct {
	AccountID         string                  `json:"-"`
	DocumentID        string                  `json:"document_id"`
	Anchor            *AnchorInput            `json:"anchor,omitempty"`
	DocumentVersionID string                  `json:"document_version_id,omitempty"`
	Segments          []Segment               `json:"segments"`
	DurableHead       *DurableHeadSelector    `json:"durable_head,omitempty"`
	CurrentContext    *CurrentContextSelector `json:"current_context,omitempty"`
}

type CurrentContextSelector struct {
	BindingKind string `json:"binding_kind"`
	ContextID   string `json:"context_id"`
}

type DurableHeadSelector struct {
	PersistedSeq     int64  `json:"persisted_seq"`
	StateHash        string `json:"state_hash"`
	StateHashVersion int32  `json:"state_hash_version"`
}

type Anchor struct {
	ID                string       `json:"id"`
	Kind              string       `json:"kind"`
	DocumentVersionID string       `json:"document_version_id,omitempty"`
	QuotedText        string       `json:"quoted_text"`
	BlockID           string       `json:"block_id"`
	ContextBefore     string       `json:"context_before"`
	ContextAfter      string       `json:"context_after"`
	CreatedBy         CommentActor `json:"created_by"`
	CreatedAt         time.Time    `json:"created_at"`
}

type Reaction struct {
	Emoji     string    `json:"emoji"`
	ActorIDs  []string  `json:"actor_ids"`
	CreatedAt time.Time `json:"created_at"`
}

type Comment struct {
	ID              string       `json:"id"`
	ThreadID        string       `json:"thread_id"`
	ParentCommentID *string      `json:"parent_comment_id,omitempty"`
	Author          CommentActor `json:"author"`
	Body            string       `json:"body"`
	Segments        []Segment    `json:"segments"`
	VersionNumber   int64        `json:"version_number"`
	Reactions       []Reaction   `json:"reactions"`
	DeletedAt       *time.Time   `json:"deleted_at,omitempty"`
	CreatedAt       time.Time    `json:"created_at"`
	UpdatedAt       time.Time    `json:"updated_at"`
}

type Thread struct {
	ID           string        `json:"id"`
	DocumentID   string        `json:"document_id"`
	AnchorStatus string        `json:"anchor_status"`
	Resolved     bool          `json:"resolved"`
	Anchor       Anchor        `json:"anchor"`
	Comments     []Comment     `json:"comments"`
	CreatedBy    CommentActor  `json:"created_by"`
	ResolvedBy   *CommentActor `json:"resolved_by,omitempty"`
	ResolvedAt   *time.Time    `json:"resolved_at,omitempty"`
	CreatedAt    time.Time     `json:"created_at"`
	UpdatedAt    time.Time     `json:"updated_at"`
}

type Result struct {
	Thread Thread
	Body   []byte
	Status int
}

type createAnchor struct {
	Kind, DocumentVersionID, QuotedText, BlockID string
	ContextBefore, ContextAfter, Status          string
}

// CreateThread creates a Comment Thread with its first Comment.
func (s *CommentService) CreateThread(ctx context.Context, input CreateThreadInput) (Result, error) {
	body, referenceActorIDs, err := validateCreateInput(input)
	if err != nil {
		return Result{}, err
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return Result{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	// Non-locking authorization preflight before mention resolution and row
	// locking so unauthorized, inactive-document, or suspended-member callers
	// fail with uniform pgx.ErrNoRows before validating mentions or anchors.
	preflight, err := queries.GetRoomDocumentCommentCreateAuthority(ctx, store.GetRoomDocumentCommentCreateAuthorityParams{
		AccountID: input.AccountID, DocumentID: input.DocumentID,
	})
	if err != nil {
		return Result{}, err
	}
	if err := requireActiveHumanEnterpriseMembership(ctx, tx, preflight.TenantID, input.AccountID, preflight.ActorID); err != nil {
		return Result{}, err
	}
	referenceActors, err := prepareHumanAgentMentionReferences(
		ctx, queries, preflight.DocumentID, input.CurrentContext,
		mentionPrincipal{Kind: "human", ID: input.AccountID}, referenceActorIDs,
	)
	if err != nil {
		return Result{}, err
	}
	// Acquire canonical row locks (Room -> active Document / Version) before
	// final independent consistency re-reads and before any write or Document
	// event advisory lock.
	candidateRoomID := ""
	if input.CurrentContext != nil {
		candidateRoomID = input.CurrentContext.ContextID
	}
	anchor, err := lockAndConfirmCreateAnchor(ctx, tx, queries, preflight.TenantID, candidateRoomID, input)
	if err != nil {
		if errors.Is(err, ErrCommentInvalidInput) {
			if _, authErr := confirmCreateAuthority(ctx, tx, queries, input.AccountID, preflight); authErr != nil {
				return Result{}, authErr
			}
		}
		return Result{}, err
	}
	authority, err := confirmCreateAuthority(ctx, tx, queries, input.AccountID, preflight)
	if err != nil {
		return Result{}, err
	}
	roomID, err := resolveMentionRoomID(ctx, tx, authority.TenantID, authority.DocumentID, authority.ActorID, input.CurrentContext)
	if err != nil {
		return Result{}, err
	}
	result, err := createThreadEvidence(ctx, queries, authority, input, anchor, body)
	if err != nil {
		return Result{}, err
	}
	err = recordCommentChange(ctx, tx, queries, commentChange{
		Kind: "thread_created", TenantID: authority.TenantID,
		RoomID:     roomID,
		DocumentID: authority.DocumentID, ThreadID: result.Thread.ID,
		CommentID: result.Thread.Comments[0].ID, VersionNumber: result.Thread.Comments[0].VersionNumber,
		AnchorID: result.Thread.Anchor.ID, ActorID: authority.ActorID, ActorKind: authority.ActorKind,
		DurableHead: input.DurableHead,
	}, referenceActors)
	if err != nil {
		return Result{}, err
	}
	result.Body, err = json.Marshal(result.Thread)
	if err != nil {
		return Result{}, err
	}
	if err := confirmCommentCommitAuthority(ctx, tx, queries, commentCommitAuthority{
		TenantID: authority.TenantID, DocumentID: authority.DocumentID,
		ActorID: authority.ActorID, ActorKind: authority.ActorKind,
		AccountID: input.AccountID, CurrentContext: input.CurrentContext,
	}); err != nil {
		return Result{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Result{}, err
	}
	return result, nil
}

type commentCommitAuthority struct {
	TenantID          string
	DocumentID        string
	ThreadID          string
	ActorID           string
	ActorKind         string
	AccountID         string
	AgentManagementID string
	CurrentContext    *CurrentContextSelector
}

// confirmCommentCommitAuthority runs immediately before tx.Commit after all
// potentially-blocking write statements (including Document event advisory
// locks and Room/Runtime writes). Every check is an independent READ COMMITTED
// statement that acquires no new row locks and verifies only authorization
// invariants that must remain true after this transaction's own writes (never
// re-checking pre-write comment versions, deleted_at, or resolved_at).
//
// Visibility boundary: under READ COMMITTED, this final statement observes any
// revocation, Room unbinding, or Enterprise suspension committed before it
// executes and rolls back all uncommitted writes and events on failure; it does
// not provide Serializable isolation against a concurrent revocation that
// commits strictly after this statement completes and before tx.Commit finishes.
func confirmCommentCommitAuthority(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	check commentCommitAuthority,
) error {
	switch check.ActorKind {
	case "human":
		if check.ThreadID != "" {
			thread, err := queries.GetRoomDocumentCommentThreadForAccount(ctx, store.GetRoomDocumentCommentThreadForAccountParams{
				AccountID: check.AccountID, ThreadID: check.ThreadID,
			})
			if err != nil {
				return err
			}
			if thread.DocumentID != check.DocumentID || thread.CreatorTenantID != check.TenantID {
				return pgx.ErrNoRows
			}
		} else {
			authority, err := queries.GetRoomDocumentCommentCreateAuthority(ctx, store.GetRoomDocumentCommentCreateAuthorityParams{
				AccountID: check.AccountID, DocumentID: check.DocumentID,
			})
			if err != nil {
				return err
			}
			if authority.DocumentID != check.DocumentID ||
				authority.TenantID != check.TenantID ||
				authority.ActorID != check.ActorID ||
				authority.ActorKind != check.ActorKind {
				return pgx.ErrNoRows
			}
		}
		if err := requireActiveHumanEnterpriseMembership(ctx, tx, check.TenantID, check.AccountID, check.ActorID); err != nil {
			return err
		}
		if check.CurrentContext != nil {
			if _, err := resolveMentionRoomID(ctx, tx, check.TenantID, check.DocumentID, check.ActorID, check.CurrentContext); err != nil {
				return err
			}
		}
		return nil
	case "agent":
		thread, err := queries.GetRoomDocumentCommentThreadForAgent(ctx, store.GetRoomDocumentCommentThreadForAgentParams{
			AgentManagementID: check.AgentManagementID, ThreadID: check.ThreadID,
		})
		if err != nil {
			return err
		}
		if thread.DocumentID != check.DocumentID || thread.CreatorTenantID != check.TenantID {
			return pgx.ErrNoRows
		}
		if p, ok := agentcredential.PrincipalFromContext(ctx); ok {
			// RevalidateInTx re-validates credential/registration rows already
			// held FOR SHARE by this transaction (zero new row locks).
			if p.AgentID != check.AgentManagementID || agentcredential.RevalidateInTx(ctx, tx, p) != nil {
				return ErrCommentForbidden
			}
		}
		return requireActiveAgentEnterpriseMembership(ctx, tx, check.TenantID, check.AgentManagementID)
	default:
		return ErrCommentForbidden
	}
}

// lockCommentScopeRows acquires the Room sequence row lock (when roomID is
// non-empty) and, when lockDocument is true, a FOR KEY SHARE lock on the active
// Document row in canonical order (rooms -> documents -> Document event lock).
// Holding KEY SHARE on documents before lock_document_event_scopes aligns with
// Document lifecycle transitions (FOR UPDATE OF document -> document_events)
// without blocking ordinary FOR NO KEY UPDATE document writers.
func lockCommentScopeRows(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	tenantID, roomID, documentID string,
	lockDocument bool,
) error {
	if roomID != "" {
		if err := queries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{
			TenantID: tenantID, RoomIds: []string{roomID},
		}); err != nil {
			return err
		}
	}
	if !lockDocument {
		return nil
	}
	var lockedDocID string
	return tx.QueryRow(ctx,
		`SELECT id FROM documents WHERE id=$1 AND status='active' FOR KEY SHARE`,
		documentID,
	).Scan(&lockedDocID)
}

func lockAndConfirmCreateAnchor(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	tenantID, roomID string,
	input CreateThreadInput,
) (createAnchor, error) {
	if input.Anchor != nil {
		if err := lockCommentScopeRows(ctx, tx, queries, tenantID, roomID, input.DocumentID, true); err != nil {
			return createAnchor{}, err
		}
		return resolveCreateAnchor(ctx, queries, input)
	}
	if err := lockCommentScopeRows(ctx, tx, queries, tenantID, roomID, input.DocumentID, false); err != nil {
		return createAnchor{}, err
	}
	locked, err := resolveCreateAnchor(ctx, queries, input)
	if err != nil {
		return createAnchor{}, err
	}
	confirmed, err := resolveCreateAnchor(ctx, queries, input)
	if err != nil {
		return createAnchor{}, err
	}
	if confirmed != locked {
		return createAnchor{}, ErrCommentInvalidInput
	}
	return confirmed, nil
}

func confirmCreateAuthority(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	accountID string,
	preflight store.GetRoomDocumentCommentCreateAuthorityRow,
) (store.GetRoomDocumentCommentCreateAuthorityRow, error) {
	authority, err := queries.GetRoomDocumentCommentCreateAuthority(ctx, store.GetRoomDocumentCommentCreateAuthorityParams{
		AccountID: accountID, DocumentID: preflight.DocumentID,
	})
	if err != nil {
		return store.GetRoomDocumentCommentCreateAuthorityRow{}, err
	}
	if authority.DocumentID != preflight.DocumentID ||
		authority.TenantID != preflight.TenantID ||
		authority.ActorID != preflight.ActorID ||
		authority.ActorKind != preflight.ActorKind {
		return store.GetRoomDocumentCommentCreateAuthorityRow{}, pgx.ErrNoRows
	}
	if err := requireActiveHumanEnterpriseMembership(ctx, tx, authority.TenantID, accountID, authority.ActorID); err != nil {
		return store.GetRoomDocumentCommentCreateAuthorityRow{}, err
	}
	return authority, nil
}

// requireActiveHumanEnterpriseMembership performs an independent READ COMMITTED
// check confirming that the Human caller has no inactive Enterprise membership
// in tenantID. Workspaces without enterprise_memberships rows pass unaffected.
func requireActiveHumanEnterpriseMembership(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, accountID, actorID string,
) error {
	var blocked bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM enterprise_memberships em
		WHERE em.tenant_id = $1
		  AND (em.account_id = $2 OR ($3 <> '' AND em.actor_id = $3))
		  AND em.status <> 'active'
	)`, tenantID, accountID, actorID).Scan(&blocked); err != nil {
		return err
	}
	if blocked {
		return pgx.ErrNoRows
	}
	return nil
}

// requireActiveAgentEnterpriseMembership performs an independent READ COMMITTED
// check mirroring agentcredential's Enterprise membership predicate so both
// credential-bound and direct Agent comment replies stop on suspended owners.
func requireActiveAgentEnterpriseMembership(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, agentManagementID string,
) error {
	var blocked bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM agent_registrations registration
		WHERE registration.tenant_id = $1
		  AND registration.agent_management_id = $2
		  AND (
		      EXISTS (
		          SELECT 1 FROM enterprise_memberships em
		          LEFT JOIN actors owner_actor
		            ON owner_actor.tenant_id = em.tenant_id
		           AND owner_actor.account_id = em.account_id
		          WHERE em.tenant_id = registration.tenant_id
		            AND em.status <> 'active'
		            AND (
		                em.actor_id IN (
		                    registration.created_by_actor_id,
		                    registration.represented_human_actor_id,
		                    registration.user_artifact_owner_actor_id
		                )
		                OR owner_actor.id IN (
		                    registration.created_by_actor_id,
		                    registration.represented_human_actor_id,
		                    registration.user_artifact_owner_actor_id
		                )
		            )
		      )
		      OR EXISTS (
		          SELECT 1 FROM local_computers lc
		          JOIN enterprise_memberships em
		            ON em.tenant_id = lc.owner_tenant_id
		           AND em.actor_id = lc.owner_actor_id
		          WHERE lc.computer_id = registration.computer_id
		            AND lc.owner_tenant_id = registration.tenant_id
		            AND em.status <> 'active'
		      )
		  )
	)`, tenantID, agentManagementID).Scan(&blocked); err != nil {
		return err
	}
	if blocked {
		return ErrCommentForbidden
	}
	return nil
}

func resolveCreateAnchor(
	ctx context.Context,
	queries *store.Queries,
	input CreateThreadInput,
) (createAnchor, error) {
	if input.Anchor != nil {
		return createAnchor{
			Kind: "selection", QuotedText: input.Anchor.QuotedText,
			BlockID: input.Anchor.BlockID, ContextBefore: input.Anchor.ContextBefore,
			ContextAfter: input.Anchor.ContextAfter, Status: "pending",
		}, nil
	}
	version, err := queries.GetDocumentCommentVersionAnchor(ctx, store.GetDocumentCommentVersionAnchorParams{
		DocumentVersionID: input.DocumentVersionID, DocumentID: input.DocumentID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return createAnchor{}, ErrCommentInvalidInput
	}
	if err != nil {
		return createAnchor{}, err
	}
	return createAnchor{
		Kind: "document_version", DocumentVersionID: version.ID,
		QuotedText: version.Filename, Status: "attached",
	}, nil
}

func validateCreateInput(input CreateThreadInput) (string, []string, error) {
	hasSelection := input.Anchor != nil
	hasVersion := input.DocumentVersionID != ""
	if input.AccountID == "" || input.DocumentID == "" || !validCurrentContextInput(input.CurrentContext) ||
		invalidDocumentText(input.AccountID) || invalidDocumentText(input.DocumentID) || invalidDocumentText(input.DocumentVersionID) ||
		hasSelection == hasVersion || (hasSelection && !validAnchorInput(*input.Anchor)) ||
		(hasVersion && input.DurableHead != nil) {
		return "", nil, ErrCommentInvalidInput
	}
	return validateContent(input.Segments)
}

func validAnchorInput(anchor AnchorInput) bool {
	return utf8.ValidString(anchor.QuotedText) && !strings.ContainsRune(anchor.QuotedText, '\x00') &&
		strings.TrimSpace(anchor.QuotedText) != "" && utf8.RuneCountInString(anchor.QuotedText) <= 10000 &&
		utf8.ValidString(anchor.BlockID) && !strings.ContainsRune(anchor.BlockID, '\x00') &&
		strings.TrimSpace(anchor.BlockID) != "" && utf8.RuneCountInString(anchor.BlockID) <= 255 &&
		utf8.ValidString(anchor.ContextBefore) && !strings.ContainsRune(anchor.ContextBefore, '\x00') &&
		utf8.RuneCountInString(anchor.ContextBefore) <= 2000 &&
		utf8.ValidString(anchor.ContextAfter) && !strings.ContainsRune(anchor.ContextAfter, '\x00') &&
		utf8.RuneCountInString(anchor.ContextAfter) <= 2000
}

func validateContent(segments []Segment) (string, []string, error) {
	if len(segments) == 0 || len(segments) > 1000 {
		return "", nil, ErrCommentInvalidInput
	}
	var body strings.Builder
	bodyLength := 0
	references := make(map[string]struct{})
	for _, segment := range segments {
		if !utf8.ValidString(segment.Content) {
			return "", nil, ErrCommentInvalidInput
		}
		segmentLength := utf8.RuneCountInString(segment.Content)
		if segmentLength == 0 || segmentLength > 50000 || strings.ContainsRune(segment.Content, '\x00') {
			return "", nil, ErrCommentInvalidInput
		}
		switch segment.Type {
		case "text":
			if segment.ActorID != "" {
				return "", nil, ErrCommentInvalidInput
			}
		case "reference":
			if segment.ActorID == "" || !utf8.ValidString(segment.ActorID) || strings.ContainsRune(segment.ActorID, '\x00') {
				return "", nil, ErrCommentInvalidInput
			}
			references[segment.ActorID] = struct{}{}
		default:
			return "", nil, ErrCommentInvalidInput
		}
		body.WriteString(segment.Content)
		bodyLength += segmentLength
		if bodyLength > 50000 {
			return "", nil, ErrCommentInvalidInput
		}
	}
	if bodyLength == 0 {
		return "", nil, ErrCommentInvalidInput
	}
	actorIDs := make([]string, 0, len(references))
	for actorID := range references {
		actorIDs = append(actorIDs, actorID)
	}
	sort.Strings(actorIDs)
	return body.String(), actorIDs, nil
}

func createThreadEvidence(
	ctx context.Context,
	queries *store.Queries,
	authority store.GetRoomDocumentCommentCreateAuthorityRow,
	input CreateThreadInput,
	anchor createAnchor,
	body string,
) (Result, error) {
	threadID := newCommentID("document_thread_")
	anchorID := newCommentID("document_comment_anchor_")
	commentID := newCommentID("document_comment_")
	threadRecord, err := queries.CreateRoomDocumentCommentThread(ctx, store.CreateRoomDocumentCommentThreadParams{
		ID: threadID, TenantID: authority.TenantID, RoomID: authority.RoomID,
		DocumentID: authority.DocumentID, CurrentAnchorID: anchorID,
		AnchorStatus: anchor.Status, CreatedByActorID: authority.ActorID,
		AnchorKind: anchor.Kind, AnchorDocumentVersionID: anchor.DocumentVersionID,
		AnchorQuotedText: anchor.QuotedText, AnchorBlockID: anchor.BlockID,
		AnchorContextBefore: anchor.ContextBefore, AnchorContextAfter: anchor.ContextAfter,
	})
	if err != nil {
		return Result{}, err
	}
	segments, err := json.Marshal(input.Segments)
	if err != nil {
		return Result{}, err
	}
	commentRecord, err := queries.CreateRoomDocumentComment(ctx, store.CreateRoomDocumentCommentParams{
		ID: commentID, TenantID: authority.TenantID, RoomID: authority.RoomID,
		DocumentID: authority.DocumentID, ThreadID: threadID, ParentCommentID: pgtype.Text{},
		AuthorActorID: authority.ActorID, Body: body, Segments: segments,
	})
	if err != nil {
		return Result{}, err
	}
	author := CommentActor{
		ID: authority.ActorID, TenantID: authority.TenantID,
		Kind: authority.ActorKind, DisplayName: authority.ActorDisplayName,
	}
	thread := Thread{
		ID: threadRecord.ID, DocumentID: threadRecord.DocumentID,
		AnchorStatus: threadRecord.AnchorStatus, Resolved: false,
		Anchor: Anchor{
			ID: threadRecord.CurrentAnchorID, Kind: anchor.Kind, DocumentVersionID: anchor.DocumentVersionID,
			QuotedText: threadRecord.AnchorQuotedText, BlockID: threadRecord.AnchorBlockID,
			ContextBefore: threadRecord.AnchorContextBefore, ContextAfter: threadRecord.AnchorContextAfter,
			CreatedBy: author, CreatedAt: threadRecord.AnchorCreatedAt.Time,
		},
		Comments: []Comment{{
			ID: commentRecord.ID, ThreadID: commentRecord.ThreadID, Author: author,
			Body: commentRecord.Body, Segments: append([]Segment{}, input.Segments...),
			VersionNumber: commentRecord.VersionNumber,
			Reactions:     []Reaction{}, CreatedAt: commentRecord.CreatedAt.Time,
			UpdatedAt: commentRecord.UpdatedAt.Time,
		}},
		CreatedBy: author, CreatedAt: threadRecord.CreatedAt.Time, UpdatedAt: threadRecord.UpdatedAt.Time,
	}
	responseBody, err := json.Marshal(thread)
	if err != nil {
		return Result{}, err
	}
	return Result{Thread: thread, Body: responseBody, Status: http.StatusCreated}, nil
}

func newCommentID(prefix string) string {
	return prefix + strings.ReplaceAll(uuid.NewString(), "-", "")
}

func legacyRoomID(value pgtype.Text) string {
	if !value.Valid {
		return ""
	}
	return value.String
}
