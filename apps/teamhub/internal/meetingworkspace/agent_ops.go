package meetingworkspace

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

var (
	// ErrIdempotencyConflict reports that an Agent operation_id was reused with
	// different canonical parameters in the shared Meeting Workspace namespace.
	ErrIdempotencyConflict = errors.New("meeting workspace idempotency key conflict")
	// ErrVersionConflict reports that a caller-supplied expected_state_version
	// token no longer matches the live state of the target Meeting Workspace item.
	ErrVersionConflict = errors.New("meeting workspace state version conflict")
)

// MeetingWorkspaceAgentIdempotencyOperation returns the shared idempotency
// namespace used by both Tier B Meeting Workspace writes and Tier C
// meetings.hide confirmation cards for one Tenant so cross-tier operation_id
// reuse fails closed with HTTP 409 idempotency_conflict.
func MeetingWorkspaceAgentIdempotencyOperation(tenantID string) string {
	return "agentMeetingWorkspace:" + tenantID
}

// MutationLockKey returns the shared per-meeting advisory transaction lock key
// used by UI and Agent writers (including UI/Agent meeting hide) to serialize
// all mutations on one owner's capture session.
//
// Lock ordering invariant: whenever a transaction also mutates owner
// preferences, it MUST acquire MutationLockKey BEFORE PreferencesLockKey.
func MutationLockKey(tenantID, ownerActorID, captureID string) string {
	return "meeting-workspace:" + tenantID + ":" + ownerActorID + ":" + captureID
}

// PreferencesLockKey returns the shared per-owner advisory transaction lock key
// serializing read-modify-write updates on meeting_workspace_preferences.
func PreferencesLockKey(tenantID, ownerActorID string) string {
	return "meeting-workspace-prefs:" + tenantID + ":" + ownerActorID
}

// ValidCaptureID reports whether captureID matches the canonical opaque ID pattern.
func ValidCaptureID(captureID string) bool {
	return openAPIIDPattern.MatchString(captureID)
}

// ValidSpeakerID reports whether speakerID matches the canonical speaker ID pattern.
func ValidSpeakerID(speakerID string) bool {
	return speakerIDPattern.MatchString(speakerID)
}

// MemoStateVersion computes the deterministic optimistic-concurrency state
// version token for one owner-private meeting memo.
func MemoStateVersion(memo Memo) string {
	if memo.Version <= 0 {
		return "mmemo1:0:0"
	}
	var updatedNano int64
	if memo.UpdatedAt != nil {
		updatedNano = memo.UpdatedAt.UTC().UnixNano()
	}
	return fmt.Sprintf("mmemo1:%d:%d", memo.Version, updatedNano)
}

// ParseMemoStateVersion validates and parses a memo state version token
// (`mmemo1:<version>:<updated_unix_nano>`).
func ParseMemoStateVersion(token string) (int, *time.Time, bool) {
	parts := strings.Split(token, ":")
	if len(parts) != 3 || parts[0] != "mmemo1" {
		return 0, nil, false
	}
	version, err := strconv.Atoi(parts[1])
	if err != nil || version < 0 || strconv.Itoa(version) != parts[1] {
		return 0, nil, false
	}
	nano, err := strconv.ParseInt(parts[2], 10, 64)
	if err != nil || nano < 0 || strconv.FormatInt(nano, 10) != parts[2] {
		return 0, nil, false
	}
	if version == 0 {
		if nano != 0 {
			return 0, nil, false
		}
		return 0, nil, true
	}
	if nano == 0 {
		return version, nil, true
	}
	ts := time.Unix(0, nano).UTC()
	return version, &ts, true
}

// TranscriptStateVersion computes the deterministic optimistic-concurrency
// state version token for one meeting transcript workspace.
func TranscriptStateVersion(ws TranscriptWorkspace) string {
	if ws.RevisionVersion <= 0 {
		return "mtrans1:0:0"
	}
	var updatedNano int64
	if ws.UpdatedAt != nil {
		updatedNano = ws.UpdatedAt.UTC().UnixNano()
	}
	return fmt.Sprintf("mtrans1:%d:%d", ws.RevisionVersion, updatedNano)
}

// ParseTranscriptStateVersion validates and parses a transcript state version
// token (`mtrans1:<revision_version>:<updated_unix_nano>`).
func ParseTranscriptStateVersion(token string) (int, *time.Time, bool) {
	parts := strings.Split(token, ":")
	if len(parts) != 3 || parts[0] != "mtrans1" {
		return 0, nil, false
	}
	version, err := strconv.Atoi(parts[1])
	if err != nil || version < 0 || strconv.Itoa(version) != parts[1] {
		return 0, nil, false
	}
	nano, err := strconv.ParseInt(parts[2], 10, 64)
	if err != nil || nano < 0 || strconv.FormatInt(nano, 10) != parts[2] {
		return 0, nil, false
	}
	if version == 0 {
		if nano != 0 {
			return 0, nil, false
		}
		return 0, nil, true
	}
	if nano == 0 {
		return version, nil, true
	}
	ts := time.Unix(0, nano).UTC()
	return version, &ts, true
}

// SpeakerStateVersion computes the deterministic optimistic-concurrency state
// version token for one per-meeting speaker binding (`mspk1:<speaker_id>:<hash|absent>`).
func SpeakerStateVersion(speakerID string, binding *SpeakerBinding) string {
	if binding == nil {
		return "mspk1:" + speakerID + ":absent"
	}
	var updatedNano int64
	if binding.UpdatedAt != nil {
		updatedNano = binding.UpdatedAt.UTC().UnixNano()
	}
	payload := fmt.Sprintf(
		"%s\x00%s\x00%s\x00%s\x00%t\x00%d",
		binding.SpeakerID,
		binding.DisplayName,
		binding.WikiContactID,
		binding.ContactDocumentID,
		binding.IsSelf,
		updatedNano,
	)
	sum := sha256.Sum256([]byte(payload))
	return "mspk1:" + speakerID + ":" + hex.EncodeToString(sum[:8])
}

// ValidSpeakerStateVersion validates the syntax and speaker binding scope of a
// speaker state version token.
func ValidSpeakerStateVersion(speakerID, token string) bool {
	if !ValidSpeakerID(speakerID) {
		return false
	}
	prefix := "mspk1:" + speakerID + ":"
	if !strings.HasPrefix(token, prefix) {
		return false
	}
	suffix := strings.TrimPrefix(token, prefix)
	if suffix == "absent" {
		return true
	}
	if len(suffix) != 16 {
		return false
	}
	for i := 0; i < len(suffix); i++ {
		c := suffix[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// HideStateVersion computes the deterministic state version token for hiding
// one meeting (`mhide1:<capture_id>:<0|1>:<memo_version>:<transcript_version>`).
func HideStateVersion(captureID string, isHidden bool, memoVersion, transcriptRevisionVersion int) string {
	hiddenBit := 0
	if isHidden {
		hiddenBit = 1
	}
	return fmt.Sprintf("mhide1:%s:%d:%d:%d", captureID, hiddenBit, memoVersion, transcriptRevisionVersion)
}

// ValidHideStateVersion validates the syntax and capture binding scope of a
// meeting hide state version token.
func ValidHideStateVersion(captureID, token string) bool {
	if !ValidCaptureID(captureID) {
		return false
	}
	parts := strings.Split(token, ":")
	if len(parts) != 5 || parts[0] != "mhide1" || parts[1] != captureID {
		return false
	}
	if parts[2] != "0" && parts[2] != "1" {
		return false
	}
	memoV, err := strconv.Atoi(parts[3])
	if err != nil || memoV < 0 || strconv.Itoa(memoV) != parts[3] {
		return false
	}
	transV, err := strconv.Atoi(parts[4])
	if err != nil || transV < 0 || strconv.Itoa(transV) != parts[4] {
		return false
	}
	return true
}

// CaptureHideState summarizes owner-scoped capture visibility and workspace
// versions for Tier C meetings.hide preflight and TOCTOU verification.
type CaptureHideState struct {
	CaptureSessionID          string
	RoomName                  string
	Status                    string
	IsHidden                  bool
	MemoVersion               int
	TranscriptRevisionVersion int
	HideStateVersion          string
}

// InspectCaptureState authorizes captureID for (tenantID, ownerActorID) and
// returns its current hidden state and workspace versions without mutating DB.
func (s *Service) InspectCaptureState(
	ctx context.Context,
	tenantID, ownerActorID, captureID string,
) (CaptureHideState, error) {
	capture, err := s.authorizeCapture(ctx, tenantID, ownerActorID, captureID)
	if err != nil {
		return CaptureHideState{}, err
	}
	memoVersion := 0
	memoRow, memoErr := s.queries.GetMeetingMemo(ctx, store.GetMeetingMemoParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: captureID,
	})
	if memoErr == nil {
		memoVersion = int(memoRow.Version)
	} else if !errors.Is(memoErr, pgx.ErrNoRows) {
		return CaptureHideState{}, fmt.Errorf("inspect meeting memo version: %w", memoErr)
	}
	transcriptVersion := 0
	revRow, revErr := s.queries.GetMeetingTranscriptRevision(ctx, store.GetMeetingTranscriptRevisionParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: captureID,
	})
	if revErr == nil {
		transcriptVersion = int(revRow.Version)
	} else if !errors.Is(revErr, pgx.ErrNoRows) {
		return CaptureHideState{}, fmt.Errorf("inspect meeting transcript version: %w", revErr)
	}
	return CaptureHideState{
		CaptureSessionID:          capture.ID,
		RoomName:                  capture.RoomName,
		Status:                    capture.Status,
		IsHidden:                  capture.IsHidden,
		MemoVersion:               memoVersion,
		TranscriptRevisionVersion: transcriptVersion,
		HideStateVersion:          HideStateVersion(capture.ID, capture.IsHidden, memoVersion, transcriptVersion),
	}, nil
}

// ValidateSpeakerContactReferences runs the read-only Personal Wiki / contact
// document ownership and cross-reference validation used by both live speaker
// writes and dry-run previews.
func (s *Service) ValidateSpeakerContactReferences(
	ctx context.Context,
	tenantID, ownerActorID, wikiContactID, contactDocID string,
) error {
	return s.validateContactReferences(
		ctx,
		s.queries,
		tenantID,
		ownerActorID,
		strings.TrimSpace(wikiContactID),
		strings.TrimSpace(contactDocID),
	)
}

// HideMeetingAgent atomically verifies expectedStateVersion and hides captureID
// for (tenantID, ownerActorID) inside a single transaction guarded by
// MutationLockKey (shared with UI HideMeeting, memo, transcript, and speaker
// writers), failing closed with ErrVersionConflict on state drift or when the
// meeting is already hidden.
func (s *Service) HideMeetingAgent(
	ctx context.Context,
	tenantID, ownerActorID, captureID, expectedStateVersion string,
) error {
	if !s.canBeginTx() || !ValidCaptureID(captureID) || !ValidHideStateVersion(captureID, expectedStateVersion) {
		return fmt.Errorf("%w: invalid meeting hide parameters", ErrInvalidInput)
	}
	return s.runTx(ctx, func(tx pgx.Tx) error {
		q := store.New(tx)
		if err := q.AcquireAdvisoryTransactionLock(ctx, MutationLockKey(tenantID, ownerActorID, captureID)); err != nil {
			return err
		}
		capture, err := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CaptureSessionID: captureID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("authorize meeting capture for hide: %w", err)
		}
		if capture.IsHidden {
			return ErrVersionConflict
		}
		memoVersion := 0
		if memoRow, memoErr := q.GetMeetingMemo(ctx, store.GetMeetingMemoParams{
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CaptureSessionID: captureID,
		}); memoErr == nil {
			memoVersion = int(memoRow.Version)
		} else if !errors.Is(memoErr, pgx.ErrNoRows) {
			return fmt.Errorf("inspect meeting memo version for hide: %w", memoErr)
		}
		transcriptVersion := 0
		if revRow, revErr := q.GetMeetingTranscriptRevision(ctx, store.GetMeetingTranscriptRevisionParams{
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CaptureSessionID: captureID,
		}); revErr == nil {
			transcriptVersion = int(revRow.Version)
		} else if !errors.Is(revErr, pgx.ErrNoRows) {
			return fmt.Errorf("inspect meeting transcript version for hide: %w", revErr)
		}
		liveVersion := HideStateVersion(capture.ID, capture.IsHidden, memoVersion, transcriptVersion)
		if subtle.ConstantTimeCompare([]byte(liveVersion), []byte(expectedStateVersion)) != 1 {
			return ErrVersionConflict
		}
		found, err := q.HideMeeting(ctx, store.HideMeetingParams{
			CaptureSessionID: captureID,
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
		})
		if err != nil {
			return fmt.Errorf("hide meeting: %w", err)
		}
		if !found {
			return ErrNotFound
		}
		return nil
	})
}

// PutMemoAgentInput carries Agent API inputs for saving a private meeting memo.
type PutMemoAgentInput struct {
	OwnerAccountID       string
	TenantID             string
	OwnerActorID         string
	CaptureID            string
	MemoMarkdown         string
	ExpectedStateVersion string
	OperationID          string
}

// PutMemoAgent saves the owner-private memo inside a single locked transaction
// combining advisory lock serialization, optional idempotency replay/save,
// expected_state_version verification, and atomic SQL CAS.
func (s *Service) PutMemoAgent(ctx context.Context, input PutMemoAgentInput) (Memo, error) {
	if !s.canBeginTx() || !ValidCaptureID(input.CaptureID) ||
		strings.TrimSpace(input.OwnerAccountID) == "" ||
		utf8.RuneCountInString(input.MemoMarkdown) > MaxMemoRunes {
		return Memo{}, fmt.Errorf("%w: invalid meeting memo input", ErrInvalidInput)
	}
	if input.ExpectedStateVersion != "" {
		if _, _, ok := ParseMemoStateVersion(input.ExpectedStateVersion); !ok {
			return Memo{}, fmt.Errorf("%w: invalid expected_state_version for meeting memo", ErrInvalidInput)
		}
	}

	var saved Memo
	err := s.runTx(ctx, func(tx pgx.Tx) error {
		var (
			idemKey idempotency.Key
			reqHash []byte
		)
		if input.OperationID != "" {
			idemKey = idempotency.AccountKey(input.OwnerAccountID, MeetingWorkspaceAgentIdempotencyOperation(input.TenantID), input.OperationID)
			reqHash = idempotency.HashRequest(struct {
				Action               string `json:"action"`
				TenantID             string `json:"tenant_id"`
				OwnerActorID         string `json:"owner_actor_id"`
				CaptureID            string `json:"capture_id"`
				MemoMarkdown         string `json:"memo_markdown"`
				ExpectedStateVersion string `json:"expected_state_version,omitempty"`
			}{
				Action:               "memo_set",
				TenantID:             input.TenantID,
				OwnerActorID:         input.OwnerActorID,
				CaptureID:            input.CaptureID,
				MemoMarkdown:         input.MemoMarkdown,
				ExpectedStateVersion: input.ExpectedStateVersion,
			})
			if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
				return err
			}
			if replay, found, err := idempotency.Lookup(ctx, tx, idemKey, reqHash); errors.Is(err, idempotency.ErrConflict) {
				return ErrIdempotencyConflict
			} else if err != nil {
				return err
			} else if found {
				if err := json.Unmarshal(replay.Body, &saved); err != nil {
					return fmt.Errorf("decode meeting memo replay: %w", err)
				}
				return nil
			}
		}

		q := store.New(tx)
		if err := q.AcquireAdvisoryTransactionLock(ctx, MutationLockKey(input.TenantID, input.OwnerActorID, input.CaptureID)); err != nil {
			return err
		}
		if _, err := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CaptureSessionID: input.CaptureID,
		}); errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		} else if err != nil {
			return fmt.Errorf("authorize meeting capture: %w", err)
		}

		current := Memo{CaptureSessionID: input.CaptureID, MemoMarkdown: "", Version: 0}
		if row, err := q.GetMeetingMemo(ctx, store.GetMeetingMemoParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CaptureSessionID: input.CaptureID,
		}); err == nil {
			current = memoFromRow(row)
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("read meeting memo: %w", err)
		}

		if input.ExpectedStateVersion != "" {
			liveVersion := MemoStateVersion(current)
			if subtle.ConstantTimeCompare([]byte(input.ExpectedStateVersion), []byte(liveVersion)) != 1 {
				return ErrMemoConflict
			}
		}

		if current.Version > 0 && current.MemoMarkdown == input.MemoMarkdown {
			saved = current
		} else if current.Version == 0 {
			row, err := q.InsertMeetingMemoInitial(ctx, store.InsertMeetingMemoInitialParams{
				TenantID:         input.TenantID,
				OwnerActorID:     input.OwnerActorID,
				CaptureSessionID: input.CaptureID,
				MemoMarkdown:     input.MemoMarkdown,
			})
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrMemoConflict
			}
			if err != nil {
				return fmt.Errorf("insert meeting memo: %w", err)
			}
			saved = memoFromRow(row)
			if strings.TrimSpace(input.MemoMarkdown) != "" {
				if err := q.MarkMeetingSummaryMemoFused(ctx, store.MarkMeetingSummaryMemoFusedParams{
					TenantID:             input.TenantID,
					OwnerActorID:         input.OwnerActorID,
					CaptureSessionID:     input.CaptureID,
					LastSummaryMemoFused: true,
				}); err != nil {
					return fmt.Errorf("mark meeting memo taint: %w", err)
				}
			}
		} else {
			row, err := q.UpdateMeetingMemoCAS(ctx, store.UpdateMeetingMemoCASParams{
				TenantID:         input.TenantID,
				OwnerActorID:     input.OwnerActorID,
				CaptureSessionID: input.CaptureID,
				MemoMarkdown:     input.MemoMarkdown,
				ExpectedVersion:  int32(current.Version),
			})
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrMemoConflict
			}
			if err != nil {
				return fmt.Errorf("update meeting memo: %w", err)
			}
			saved = memoFromRow(row)
			if strings.TrimSpace(input.MemoMarkdown) != "" {
				if err := q.MarkMeetingSummaryMemoFused(ctx, store.MarkMeetingSummaryMemoFusedParams{
					TenantID:             input.TenantID,
					OwnerActorID:         input.OwnerActorID,
					CaptureSessionID:     input.CaptureID,
					LastSummaryMemoFused: true,
				}); err != nil {
					return fmt.Errorf("mark meeting memo taint: %w", err)
				}
			}
		}

		if input.OperationID != "" {
			body, err := json.Marshal(saved)
			if err != nil {
				return fmt.Errorf("encode meeting memo replay: %w", err)
			}
			if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
				ResourceID: input.CaptureID,
				Status:     http.StatusOK,
				Body:       body,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return Memo{}, err
	}
	return saved, nil
}

// ApplyTranscriptEditAgentInput carries Agent API inputs for applying a
// non-destructive transcript revision edit.
type ApplyTranscriptEditAgentInput struct {
	OwnerAccountID       string
	TenantID             string
	OwnerActorID         string
	CaptureID            string
	Edit                 TranscriptEditInput
	ExpectedStateVersion string
	OperationID          string
}

// ApplyTranscriptEditAgent applies one transcript edit inside a single locked
// transaction combining advisory lock serialization, idempotency replay/save,
// expected_state_version verification, and atomic SQL CAS.
func (s *Service) ApplyTranscriptEditAgent(
	ctx context.Context,
	input ApplyTranscriptEditAgentInput,
) (TranscriptWorkspace, error) {
	if !s.canBeginTx() || !ValidCaptureID(input.CaptureID) || strings.TrimSpace(input.OwnerAccountID) == "" {
		return TranscriptWorkspace{}, fmt.Errorf("%w: invalid transcript edit input", ErrInvalidInput)
	}
	if input.ExpectedStateVersion != "" {
		if _, _, ok := ParseTranscriptStateVersion(input.ExpectedStateVersion); !ok {
			return TranscriptWorkspace{}, fmt.Errorf("%w: invalid expected_state_version for meeting transcript", ErrInvalidInput)
		}
	}

	var workspace TranscriptWorkspace
	err := s.runTx(ctx, func(tx pgx.Tx) error {
		var (
			idemKey idempotency.Key
			reqHash []byte
		)
		if input.OperationID != "" {
			idemKey = idempotency.AccountKey(input.OwnerAccountID, MeetingWorkspaceAgentIdempotencyOperation(input.TenantID), input.OperationID)
			reqHash = idempotency.HashRequest(struct {
				Action               string              `json:"action"`
				TenantID             string              `json:"tenant_id"`
				OwnerActorID         string              `json:"owner_actor_id"`
				CaptureID            string              `json:"capture_id"`
				Edit                 TranscriptEditInput `json:"edit"`
				ExpectedStateVersion string              `json:"expected_state_version,omitempty"`
			}{
				Action:               "transcript_edit",
				TenantID:             input.TenantID,
				OwnerActorID:         input.OwnerActorID,
				CaptureID:            input.CaptureID,
				Edit:                 input.Edit,
				ExpectedStateVersion: input.ExpectedStateVersion,
			})
			if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
				return err
			}
			if replay, found, err := idempotency.Lookup(ctx, tx, idemKey, reqHash); errors.Is(err, idempotency.ErrConflict) {
				return ErrIdempotencyConflict
			} else if err != nil {
				return err
			} else if found {
				if err := json.Unmarshal(replay.Body, &workspace); err != nil {
					return fmt.Errorf("decode transcript edit replay: %w", err)
				}
				return nil
			}
		}

		q := store.New(tx)
		if err := q.AcquireAdvisoryTransactionLock(ctx, MutationLockKey(input.TenantID, input.OwnerActorID, input.CaptureID)); err != nil {
			return err
		}
		capture, err := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CaptureSessionID: input.CaptureID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("authorize meeting capture: %w", err)
		}

		origRows, err := q.ListMeetingOriginalTranscriptSegments(ctx, input.CaptureID)
		if err != nil {
			return fmt.Errorf("list original transcript segments: %w", err)
		}
		var clipEnd *int64
		if capture.TranscriptEndOffsetMs.Valid {
			v := capture.TranscriptEndOffsetMs.Int64
			clipEnd = &v
		}
		original := SegmentsFromJoinedOriginal(origRows, clipEnd)

		revRow, revErr := q.GetMeetingTranscriptRevision(ctx, store.GetMeetingTranscriptRevisionParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CaptureSessionID: input.CaptureID,
		})
		if revErr != nil && !errors.Is(revErr, pgx.ErrNoRows) {
			return fmt.Errorf("read transcript revision: %w", revErr)
		}

		currentVersion := 0
		currentHasEdits := false
		var currentUpdatedAt *time.Time
		currentSegments := original
		if revErr == nil {
			currentVersion = int(revRow.Version)
			currentHasEdits = revRow.HasEdits
			if revRow.UpdatedAt.Valid {
				ts := revRow.UpdatedAt.Time.UTC()
				currentUpdatedAt = &ts
			}
			var decoded []StoredSegment
			if err := json.Unmarshal(revRow.Segments, &decoded); err != nil {
				return fmt.Errorf("decode transcript revision: %w", err)
			}
			currentSegments = OverlayMissingContinuationSegments(decoded, original)
		}

		if input.ExpectedStateVersion != "" {
			liveToken := TranscriptStateVersion(TranscriptWorkspace{
				RevisionVersion: currentVersion,
				UpdatedAt:       currentUpdatedAt,
			})
			if subtle.ConstantTimeCompare([]byte(input.ExpectedStateVersion), []byte(liveToken)) != 1 {
				return ErrTranscriptConflict
			}
		}

		if input.Edit.Operation == "reset_to_original" &&
			IsResetToOriginalNoOp(currentVersion, currentHasEdits, currentSegments, original) {
			workspace, err = s.buildTranscriptWorkspace(ctx, q, capture, input.TenantID, input.OwnerActorID)
			if err != nil {
				return err
			}
		} else {
			editInput := input.Edit
			editInput.ExpectedVersion = currentVersion
			nextSegments, hasEdits, editErr := ApplyTranscriptEdit(currentSegments, original, editInput)
			if editErr != nil {
				return editErr
			}
			encoded, err := EncodeTranscriptRevisionSegments(nextSegments)
			if err != nil {
				return err
			}

			if currentVersion == 0 {
				if _, err := q.InsertMeetingTranscriptRevisionInitial(ctx, store.InsertMeetingTranscriptRevisionInitialParams{
					TenantID:         input.TenantID,
					OwnerActorID:     input.OwnerActorID,
					CaptureSessionID: input.CaptureID,
					Segments:         encoded,
					HasEdits:         hasEdits,
				}); errors.Is(err, pgx.ErrNoRows) {
					return ErrTranscriptConflict
				} else if err != nil {
					return fmt.Errorf("insert transcript revision: %w", err)
				}
			} else {
				if _, err := q.UpdateMeetingTranscriptRevisionCAS(ctx, store.UpdateMeetingTranscriptRevisionCASParams{
					TenantID:         input.TenantID,
					OwnerActorID:     input.OwnerActorID,
					CaptureSessionID: input.CaptureID,
					Segments:         encoded,
					HasEdits:         hasEdits,
					ExpectedVersion:  int32(currentVersion),
				}); errors.Is(err, pgx.ErrNoRows) {
					return ErrTranscriptConflict
				} else if err != nil {
					return fmt.Errorf("update transcript revision: %w", err)
				}
			}

			workspace, err = s.buildTranscriptWorkspace(ctx, q, capture, input.TenantID, input.OwnerActorID)
			if err != nil {
				return err
			}
		}

		if input.OperationID != "" {
			body, err := json.Marshal(workspace)
			if err != nil {
				return fmt.Errorf("encode transcript edit replay: %w", err)
			}
			if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
				ResourceID: input.CaptureID,
				Status:     http.StatusOK,
				Body:       body,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return TranscriptWorkspace{}, err
	}
	return workspace, nil
}

// UpsertSpeakerAgentInput carries Agent API inputs for saving a per-meeting
// speaker binding with optional idempotency and expected_state_version check.
type UpsertSpeakerAgentInput struct {
	OwnerAccountID       string
	TenantID             string
	OwnerActorID         string
	CaptureID            string
	Speaker              UpsertSpeakerInput
	ExpectedStateVersion string
	OperationID          string
}

// UpsertSpeakerAgentResult holds the saved speaker binding, optional self
// speaker profile, and new deterministic state version.
type UpsertSpeakerAgentResult struct {
	Speaker            SpeakerBinding      `json:"speaker"`
	SelfSpeakerProfile *SelfSpeakerProfile `json:"self_speaker_profile,omitempty"`
	StateVersion       string              `json:"state_version"`
}

// UpsertSpeakerAgent saves one per-meeting speaker binding inside a single
// locked transaction with advisory lock serialization, idempotency replay/save,
// and expected_state_version verification.
func (s *Service) UpsertSpeakerAgent(
	ctx context.Context,
	input UpsertSpeakerAgentInput,
) (UpsertSpeakerAgentResult, error) {
	speakerID := strings.TrimSpace(input.Speaker.SpeakerID)
	displayName := strings.TrimSpace(input.Speaker.DisplayName)
	wikiContactID := strings.TrimSpace(input.Speaker.WikiContactID)
	contactDocID := strings.TrimSpace(input.Speaker.ContactDocumentID)
	if !s.canBeginTx() || !ValidCaptureID(input.CaptureID) ||
		strings.TrimSpace(input.OwnerAccountID) == "" ||
		!ValidSpeakerID(speakerID) || displayName == "" ||
		utf8.RuneCountInString(displayName) > MaxSpeakerDisplayNameRunes {
		return UpsertSpeakerAgentResult{}, fmt.Errorf("%w: invalid speaker_id or display_name", ErrInvalidInput)
	}
	if utf8.RuneCountInString(wikiContactID) > MaxWikiContactIDRunes ||
		utf8.RuneCountInString(contactDocID) > MaxContactDocumentIDRunes {
		return UpsertSpeakerAgentResult{}, fmt.Errorf("%w: wiki_contact_id or contact_document_id exceeds max length", ErrInvalidInput)
	}
	if contactDocID != "" && !openAPIIDPattern.MatchString(contactDocID) {
		return UpsertSpeakerAgentResult{}, fmt.Errorf("%w: invalid contact_document_id", ErrInvalidInput)
	}
	if input.ExpectedStateVersion != "" && !ValidSpeakerStateVersion(speakerID, input.ExpectedStateVersion) {
		return UpsertSpeakerAgentResult{}, fmt.Errorf("%w: invalid expected_state_version for speaker", ErrInvalidInput)
	}

	var out UpsertSpeakerAgentResult
	err := s.runTx(ctx, func(tx pgx.Tx) error {
		var (
			idemKey idempotency.Key
			reqHash []byte
		)
		if input.OperationID != "" {
			idemKey = idempotency.AccountKey(input.OwnerAccountID, MeetingWorkspaceAgentIdempotencyOperation(input.TenantID), input.OperationID)
			reqHash = idempotency.HashRequest(struct {
				Action               string `json:"action"`
				TenantID             string `json:"tenant_id"`
				OwnerActorID         string `json:"owner_actor_id"`
				CaptureID            string `json:"capture_id"`
				SpeakerID            string `json:"speaker_id"`
				DisplayName          string `json:"display_name"`
				WikiContactID        string `json:"wiki_contact_id,omitempty"`
				ContactDocumentID    string `json:"contact_document_id,omitempty"`
				IsSelf               bool   `json:"is_self"`
				SaveAsSelfProfile    *bool  `json:"save_as_self_profile,omitempty"`
				ExpectedStateVersion string `json:"expected_state_version,omitempty"`
			}{
				Action:               "speaker_set",
				TenantID:             input.TenantID,
				OwnerActorID:         input.OwnerActorID,
				CaptureID:            input.CaptureID,
				SpeakerID:            speakerID,
				DisplayName:          displayName,
				WikiContactID:        wikiContactID,
				ContactDocumentID:    contactDocID,
				IsSelf:               input.Speaker.IsSelf,
				SaveAsSelfProfile:    input.Speaker.SaveAsSelfProfile,
				ExpectedStateVersion: input.ExpectedStateVersion,
			})
			if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
				return err
			}
			if replay, found, err := idempotency.Lookup(ctx, tx, idemKey, reqHash); errors.Is(err, idempotency.ErrConflict) {
				return ErrIdempotencyConflict
			} else if err != nil {
				return err
			} else if found {
				if err := json.Unmarshal(replay.Body, &out); err != nil {
					return fmt.Errorf("decode speaker set replay: %w", err)
				}
				return nil
			}
		}

		q := store.New(tx)
		if err := q.AcquireAdvisoryTransactionLock(ctx, MutationLockKey(input.TenantID, input.OwnerActorID, input.CaptureID)); err != nil {
			return err
		}
		capture, err := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CaptureSessionID: input.CaptureID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("authorize meeting capture: %w", err)
		}
		if err := s.validateContactReferences(ctx, q, input.TenantID, input.OwnerActorID, wikiContactID, contactDocID); err != nil {
			return err
		}

		if input.ExpectedStateVersion != "" {
			existing, err := lookupSpeakerBindingTx(ctx, q, input.TenantID, input.OwnerActorID, input.CaptureID, speakerID)
			if err != nil {
				return err
			}
			liveToken := SpeakerStateVersion(speakerID, existing)
			if subtle.ConstantTimeCompare([]byte(input.ExpectedStateVersion), []byte(liveToken)) != 1 {
				return ErrVersionConflict
			}
		}

		if input.Speaker.IsSelf {
			if err := q.ClearMeetingSelfSpeaker(ctx, store.ClearMeetingSelfSpeakerParams{
				TenantID:         input.TenantID,
				OwnerActorID:     input.OwnerActorID,
				CaptureSessionID: input.CaptureID,
				KeepSpeakerID:    speakerID,
			}); err != nil {
				return fmt.Errorf("clear previous self speaker: %w", err)
			}
		}
		row, err := q.UpsertMeetingSpeakerBinding(ctx, store.UpsertMeetingSpeakerBindingParams{
			TenantID:          input.TenantID,
			OwnerActorID:      input.OwnerActorID,
			CaptureSessionID:  input.CaptureID,
			SpeakerID:         speakerID,
			DisplayName:       displayName,
			WikiContactID:     optionalText(wikiContactID),
			ContactDocumentID: optionalText(contactDocID),
			IsSelf:            input.Speaker.IsSelf,
		})
		if err != nil {
			return fmt.Errorf("upsert speaker binding: %w", err)
		}
		saveSelf := input.Speaker.IsSelf
		if input.Speaker.SaveAsSelfProfile != nil {
			saveSelf = *input.Speaker.SaveAsSelfProfile && input.Speaker.IsSelf
		}
		var updatedSelf *SelfSpeakerProfile
		if saveSelf {
			if err := q.AcquireAdvisoryTransactionLock(ctx, PreferencesLockKey(input.TenantID, input.OwnerActorID)); err != nil {
				return err
			}
			prefs, err := s.readPreferencesTx(ctx, q, input.TenantID, input.OwnerActorID)
			if err != nil {
				return err
			}
			profile := &SelfSpeakerProfile{
				DisplayName:      displayName,
				DefaultSpeakerID: speakerID,
				WikiContactID:    wikiContactID,
			}
			prefs.SelfSpeakerProfile = profile
			if _, err := s.savePreferencesTx(ctx, q, input.TenantID, input.OwnerActorID, prefs); err != nil {
				return err
			}
			updatedSelf = profile
		}
		segmentCount, err := countEffectiveSegmentsForSpeakerTx(ctx, q, capture, input.TenantID, input.OwnerActorID, speakerID)
		if err != nil {
			return err
		}
		ts := row.UpdatedAt.Time.UTC()
		binding := SpeakerBinding{
			SpeakerID:         row.SpeakerID,
			FallbackLabel:     fallbackSpeakerLabel(row.SpeakerID),
			DisplayName:       row.DisplayName,
			WikiContactID:     row.WikiContactID.String,
			ContactDocumentID: row.ContactDocumentID.String,
			IsSelf:            row.IsSelf,
			SegmentCount:      segmentCount,
			UpdatedAt:         &ts,
		}
		out = UpsertSpeakerAgentResult{
			Speaker:            binding,
			SelfSpeakerProfile: updatedSelf,
			StateVersion:       SpeakerStateVersion(speakerID, &binding),
		}

		if input.OperationID != "" {
			body, err := json.Marshal(out)
			if err != nil {
				return fmt.Errorf("encode speaker set replay: %w", err)
			}
			if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
				ResourceID: input.CaptureID + ":" + speakerID,
				Status:     http.StatusOK,
				Body:       body,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return UpsertSpeakerAgentResult{}, err
	}
	return out, nil
}

// DeleteSpeakerAgentInput carries Agent API inputs for removing one custom
// speaker binding.
type DeleteSpeakerAgentInput struct {
	OwnerAccountID       string
	TenantID             string
	OwnerActorID         string
	CaptureID            string
	SpeakerID            string
	ExpectedStateVersion string
	OperationID          string
}

// DeleteSpeakerAgent removes one custom speaker binding inside a single locked
// transaction with advisory lock serialization, idempotency replay/save, and
// expected_state_version verification.
func (s *Service) DeleteSpeakerAgent(ctx context.Context, input DeleteSpeakerAgentInput) (bool, error) {
	speakerID := strings.TrimSpace(input.SpeakerID)
	if !s.canBeginTx() || !ValidCaptureID(input.CaptureID) ||
		strings.TrimSpace(input.OwnerAccountID) == "" ||
		!ValidSpeakerID(speakerID) {
		return false, fmt.Errorf("%w: invalid capture_id or speaker_id", ErrInvalidInput)
	}
	if input.ExpectedStateVersion != "" && !ValidSpeakerStateVersion(speakerID, input.ExpectedStateVersion) {
		return false, fmt.Errorf("%w: invalid expected_state_version for speaker", ErrInvalidInput)
	}

	var deleted bool
	err := s.runTx(ctx, func(tx pgx.Tx) error {
		var (
			idemKey idempotency.Key
			reqHash []byte
		)
		if input.OperationID != "" {
			idemKey = idempotency.AccountKey(input.OwnerAccountID, MeetingWorkspaceAgentIdempotencyOperation(input.TenantID), input.OperationID)
			reqHash = idempotency.HashRequest(struct {
				Action               string `json:"action"`
				TenantID             string `json:"tenant_id"`
				OwnerActorID         string `json:"owner_actor_id"`
				CaptureID            string `json:"capture_id"`
				SpeakerID            string `json:"speaker_id"`
				ExpectedStateVersion string `json:"expected_state_version,omitempty"`
			}{
				Action:               "speaker_delete",
				TenantID:             input.TenantID,
				OwnerActorID:         input.OwnerActorID,
				CaptureID:            input.CaptureID,
				SpeakerID:            speakerID,
				ExpectedStateVersion: input.ExpectedStateVersion,
			})
			if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
				return err
			}
			if replay, found, err := idempotency.Lookup(ctx, tx, idemKey, reqHash); errors.Is(err, idempotency.ErrConflict) {
				return ErrIdempotencyConflict
			} else if err != nil {
				return err
			} else if found {
				var saved struct {
					Deleted bool `json:"deleted"`
				}
				if err := json.Unmarshal(replay.Body, &saved); err != nil {
					return fmt.Errorf("decode speaker delete replay: %w", err)
				}
				deleted = saved.Deleted
				return nil
			}
		}

		q := store.New(tx)
		if err := q.AcquireAdvisoryTransactionLock(ctx, MutationLockKey(input.TenantID, input.OwnerActorID, input.CaptureID)); err != nil {
			return err
		}
		if _, err := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CaptureSessionID: input.CaptureID,
		}); errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		} else if err != nil {
			return fmt.Errorf("authorize meeting capture: %w", err)
		}

		if input.ExpectedStateVersion != "" {
			existing, err := lookupSpeakerBindingTx(ctx, q, input.TenantID, input.OwnerActorID, input.CaptureID, speakerID)
			if err != nil {
				return err
			}
			liveToken := SpeakerStateVersion(speakerID, existing)
			if subtle.ConstantTimeCompare([]byte(input.ExpectedStateVersion), []byte(liveToken)) != 1 {
				return ErrVersionConflict
			}
		}

		if _, err := q.DeleteMeetingSpeakerBinding(ctx, store.DeleteMeetingSpeakerBindingParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CaptureSessionID: input.CaptureID,
			SpeakerID:        speakerID,
		}); errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		} else if err != nil {
			return err
		}
		deleted = true

		if input.OperationID != "" {
			body, err := json.Marshal(struct {
				Deleted bool `json:"deleted"`
			}{Deleted: true})
			if err != nil {
				return fmt.Errorf("encode speaker delete replay: %w", err)
			}
			if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
				ResourceID: input.CaptureID + ":" + speakerID,
				Status:     http.StatusOK,
				Body:       body,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return false, err
	}
	return deleted, nil
}

func lookupSpeakerBindingTx(
	ctx context.Context,
	q *store.Queries,
	tenantID, ownerActorID, captureID, speakerID string,
) (*SpeakerBinding, error) {
	rows, err := q.ListMeetingSpeakerBindings(ctx, store.ListMeetingSpeakerBindingsParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: captureID,
	})
	if err != nil {
		return nil, fmt.Errorf("list speaker bindings: %w", err)
	}
	for _, row := range rows {
		if row.SpeakerID != speakerID {
			continue
		}
		var updatedAt *time.Time
		if row.UpdatedAt.Valid {
			ts := row.UpdatedAt.Time.UTC()
			updatedAt = &ts
		}
		binding := SpeakerBinding{
			SpeakerID:         row.SpeakerID,
			FallbackLabel:     fallbackSpeakerLabel(row.SpeakerID),
			DisplayName:       row.DisplayName,
			WikiContactID:     row.WikiContactID.String,
			ContactDocumentID: row.ContactDocumentID.String,
			IsSelf:            row.IsSelf,
			UpdatedAt:         updatedAt,
		}
		return &binding, nil
	}
	return nil, nil
}

func countEffectiveSegmentsForSpeakerTx(
	ctx context.Context,
	q *store.Queries,
	capture store.AuthorizeMeetingWorkspaceCaptureRow,
	tenantID, ownerActorID, speakerID string,
) (int, error) {
	var segments []StoredSegment
	revRow, revErr := q.GetMeetingTranscriptRevision(ctx, store.GetMeetingTranscriptRevisionParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: capture.ID,
	})
	if revErr == nil {
		if err := json.Unmarshal(revRow.Segments, &segments); err != nil {
			return 0, fmt.Errorf("decode transcript revision for speaker count: %w", err)
		}
	} else if errors.Is(revErr, pgx.ErrNoRows) {
		origRows, err := q.ListMeetingOriginalTranscriptSegments(ctx, capture.ID)
		if err != nil {
			return 0, fmt.Errorf("list original transcript segments for speaker count: %w", err)
		}
		var clipEnd *int64
		if capture.TranscriptEndOffsetMs.Valid {
			v := capture.TranscriptEndOffsetMs.Int64
			clipEnd = &v
		}
		segments = SegmentsFromJoinedOriginal(origRows, clipEnd)
	} else {
		return 0, fmt.Errorf("read transcript revision for speaker count: %w", revErr)
	}
	count := 0
	for _, seg := range segments {
		if seg.SpeakerID == speakerID {
			count++
		}
	}
	return count, nil
}
