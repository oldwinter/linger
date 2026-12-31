// Package service assembles TeamHub's on-premises Enterprise capabilities:
// organization & RBAC membership management, atomic member offboarding,
// offline Ed25519 license evaluation, OIDC PKCE single sign-on, centrally
// enforced Org Policy Lock, SHA-256 hash-chained compliance auditing, and the
// LAN shared inference pool gateway.
package service

import (
	"errors"
	"fmt"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/inferencepool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
)

// Sentinel domain errors returned by enterprise services.
var (
	// ErrNotFound reports a missing organization, member, invitation, provider,
	// node, quota, token, or audit record.
	ErrNotFound = errors.New("enterprise resource not found")
	// ErrConflict reports a uniqueness conflict or invalid state transition.
	ErrConflict = errors.New("enterprise resource conflict")
	// ErrInvalidInput reports malformed caller input.
	ErrInvalidInput = errors.New("invalid enterprise request")
	// ErrForbidden reports an RBAC permission violation or scope denial.
	ErrForbidden = errors.New("enterprise operation forbidden")
	// ErrUnauthorized reports missing, revoked, or expired credentials.
	ErrUnauthorized = errors.New("enterprise authentication invalid or expired")
	// ErrSeatCapExceeded reports that adding or activating a member would exceed
	// the effective licensed or community seat cap.
	ErrSeatCapExceeded = errors.New("enterprise seat cap exceeded")
	// ErrLastOwnerProtected reports an attempt to demote, suspend, or offboard
	// the final active organization owner.
	ErrLastOwnerProtected = errors.New("cannot remove or demote the last active organization owner")
	// ErrLicenseExpiredReadOnly reports a mutation or inference request refused
	// because the deployment license is in expired_readonly mode.
	ErrLicenseExpiredReadOnly = errors.New("enterprise license expired; deployment is in read-only mode")
	// ErrModuleNotLicensed reports a feature gated by a module not enabled in
	// the active license.
	ErrModuleNotLicensed = errors.New("enterprise module is not licensed")
	// ErrInferenceNodeCapExceeded reports exceeding the licensed inference node cap.
	ErrInferenceNodeCapExceeded = license.ErrInferenceNodeCapExceeded
	// ErrSSOOnlyRequired reports a password login rejected because the
	// organization mandates SSO login.
	ErrSSOOnlyRequired = errors.New("organization requires SSO sign-in")
	// ErrMemberOffboarded reports an offboarded member attempting to authenticate.
	ErrMemberOffboarded = errors.New("member has been offboarded")
	// ErrMemberSuspended reports a suspended member attempting to authenticate.
	ErrMemberSuspended = errors.New("member account is suspended")
	// ErrInvalidInviteToken reports an unknown, expired, or consumed invitation token.
	ErrInvalidInviteToken = errors.New("invitation token is invalid, expired, or already used")
	// ErrSecretBoxUnavailable reports missing secret encryption configuration.
	ErrSecretBoxUnavailable = errors.New("enterprise secret encryption is unavailable")
	// ErrInvalidLicense reports a cryptographically or structurally invalid offline license.
	ErrInvalidLicense = errors.New("enterprise license envelope is invalid")
	// ErrOIDCStateInvalid reports a missing, expired, or already-consumed OIDC state.
	ErrOIDCStateInvalid = errors.New("OIDC login state is invalid or expired")
	// ErrOIDCCookieMismatch reports a missing or mismatched OIDC browser binding cookie.
	ErrOIDCCookieMismatch = errors.New("OIDC browser binding cookie mismatch")
	// ErrEmailDomainNotAllowed reports an SSO identity whose email domain is not permitted.
	ErrEmailDomainNotAllowed = errors.New("email domain is not allowed by SSO provider")
	// ErrEmailNotVerified reports an OIDC ID token whose email_verified claim is not true.
	ErrEmailNotVerified = errors.New("OIDC identity email is not verified")
	// ErrSSOAccountLinkDenied reports an attempt to silently rebind an existing
	// SSO subject or auto-link a privileged/pre-existing local account by email.
	ErrSSOAccountLinkDenied = errors.New("existing account cannot be linked automatically by SSO email")
	// ErrJITDisabled reports an unknown SSO user blocked because JIT provisioning is off.
	ErrJITDisabled = errors.New("just-in-time provisioning is disabled for this SSO provider")
	// ErrModelNotAllowed reports an inference request for a model disallowed by token or quota policy.
	ErrModelNotAllowed = errors.New("model is not permitted by inference token or quota policy")
	// ErrQuotaStoreUnavailable reports that persisted inference quota usage could
	// not be hydrated from storage, so the request failed closed.
	ErrQuotaStoreUnavailable = inferencepool.ErrQuotaStoreUnavailable
)

// PolicyViolationError wraps a policy.PolicyLockedError with human-readable
// context so HTTP handlers can consistently return HTTP 403 POLICY_LOCKED.
type PolicyViolationError struct {
	Field     string
	Reason    string
	OrgFloor  string
	Attempted string
	Err       error
}

// Error implements the error interface.
func (e *PolicyViolationError) Error() string {
	if e == nil {
		return policy.ErrorCodePolicyLocked
	}
	if e.Err != nil {
		return e.Err.Error()
	}
	return fmt.Sprintf("%s: field %q is locked by organization policy (%s)", policy.ErrorCodePolicyLocked, e.Field, e.Reason)
}

// Unwrap returns the wrapped error so errors.Is matches policy.ErrPolicyLocked.
func (e *PolicyViolationError) Unwrap() error {
	if e == nil {
		return nil
	}
	if e.Err != nil {
		return e.Err
	}
	return policy.ErrPolicyLocked
}

// Is allows errors.Is(err, policy.ErrPolicyLocked) to succeed.
func (e *PolicyViolationError) Is(target error) bool {
	return target == policy.ErrPolicyLocked
}
