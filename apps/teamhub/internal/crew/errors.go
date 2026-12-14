// Package crew implements Another Me's built-in helper crew diagnosis,
// mixable templates, read-only dry-run rehearsal, human-confirmed grouping and
// scenario division of labor, conflict-safe undo, and retrospective review.
package crew

import (
	"errors"
	"fmt"
	"strings"
)

var (
	// ErrInvalid reports malformed or out-of-bounds Crew request input.
	ErrInvalid = errors.New("crew request is invalid")
	// ErrForbidden reports unauthorized cross-user or non-owner access.
	ErrForbidden = errors.New("crew operation is forbidden")
	// ErrNotFound reports a missing or hidden Crew resource.
	ErrNotFound = errors.New("crew resource was not found")
	// ErrSuggestionNotFound reports a missing or inaccessible suggestion.
	ErrSuggestionNotFound = errors.New("crew suggestion was not found")
	// ErrRevisionNotFound reports a missing or inaccessible revision.
	ErrRevisionNotFound = errors.New("crew revision was not found")
	// ErrScenarioNotFound reports a missing, deleted, or inaccessible scenario.
	ErrScenarioNotFound = errors.New("crew scenario was not found")
	// ErrObservationNotFound reports a missing or inaccessible task observation.
	ErrObservationNotFound = errors.New("crew observation was not found")
	// ErrVersionConflict reports an expected_crew_version CAS mismatch.
	ErrVersionConflict = errors.New("crew state changed; reload preview before confirming")
	// ErrSuggestionExpired reports a suggestion whose validity window elapsed.
	ErrSuggestionExpired = errors.New("crew suggestion expired; run a fresh diagnosis")
	// ErrSuggestionStale reports a suggestion that can no longer be applied.
	ErrSuggestionStale = errors.New("crew suggestion is no longer applicable")
	// ErrHelperArchived reports a referenced Helper that is archived and unavailable.
	ErrHelperArchived = errors.New("referenced helper is archived and unavailable")
	// ErrHelperUnavailable reports a referenced Helper that is revoked, missing, or not Sponsor-owned General.
	ErrHelperUnavailable = errors.New("referenced helper is unavailable for crew assignment")
	// ErrUndoConflict reports later modifications to entities touched by a revision.
	ErrUndoConflict = errors.New("cannot undo revision without overwriting later crew changes")
	// ErrRevisionAlreadyUndone reports an undo attempt on an already-undone revision.
	ErrRevisionAlreadyUndone = errors.New("crew revision was already undone")
	// ErrIdempotencyConflict reports reusing an Idempotency-Key with different input.
	ErrIdempotencyConflict = errors.New("idempotency key was reused with different input")
	// ErrModelUnconfigured reports that Another Me's model call backend is not configured.
	ErrModelUnconfigured = errors.New("crew diagnosis model is not configured")
	// ErrComputerOffline reports that the owner's Local Computer is offline.
	ErrComputerOffline = errors.New("owner local computer is offline")
	// ErrRuntimeUnavailable reports that the owner's Agent Runtime is not ready.
	ErrRuntimeUnavailable = errors.New("owner agent runtime is unavailable")
	// ErrDiagnosisTimeout reports that crew diagnosis exceeded its execution deadline.
	ErrDiagnosisTimeout = fmt.Errorf("%w: crew diagnosis timed out", ErrRuntimeUnavailable)
	// ErrDiagnosisCancelled reports that an in-flight crew diagnosis was explicitly cancelled.
	ErrDiagnosisCancelled = errors.New("crew diagnosis was cancelled")
	// ErrInvalidModelOutput reports model output failing schema or evidence-citation checks.
	ErrInvalidModelOutput = errors.New("crew diagnosis model output failed validation")
)

// ConflictDetailError wraps a sentinel conflict error with human-safe entity detail.
type ConflictDetailError struct {
	Err    error
	Detail string
}

// Error returns a concise explanation of the conflict.
func (e *ConflictDetailError) Error() string {
	if e == nil {
		return ""
	}
	if strings.TrimSpace(e.Detail) == "" {
		return e.Err.Error()
	}
	return fmt.Sprintf("%s: %s", e.Err.Error(), e.Detail)
}

// Unwrap exposes the underlying sentinel error for errors.Is checks.
func (e *ConflictDetailError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Err
}

func wrapConflict(base error, detail string) error {
	return &ConflictDetailError{Err: base, Detail: strings.TrimSpace(detail)}
}
