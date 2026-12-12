// Package lookaround implements proactive read-only Look Around sweep
// scheduling, health tracking, and the Suggestions Queue for Agents.
package lookaround

import "errors"

var (
	// ErrInvalid indicates invalid Look Around configuration, URL, or suggestion input.
	ErrInvalid = errors.New("invalid look around request")
	// ErrNotFound indicates the requested Agent or suggestion does not exist in scope.
	ErrNotFound = errors.New("look around resource not found")
	// ErrForbidden indicates the caller lacks permission to modify the target Agent's Look Around state.
	ErrForbidden = errors.New("look around operation forbidden")
	// ErrConflict indicates a state transition or concurrent sweep conflict.
	ErrConflict = errors.New("look around state conflict")
	// ErrComputerOffline indicates the Agent's bound Local Computer is offline
	// or unavailable for a Look Around sweep.
	ErrComputerOffline = errors.New("bound local computer is offline")
	// ErrQuotaLimited indicates the sweep hit a transient provider quota or rate
	// limit and should cool down without incrementing consecutive_failures.
	ErrQuotaLimited = errors.New("look around sweep quota or rate limited")
)
