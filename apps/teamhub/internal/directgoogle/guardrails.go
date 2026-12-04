package directgoogle

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// ToolTier mirrors LingerX's 4-tier connected-app write guardrail hierarchy
// (apps/teamhub/internal/agentconnectedapps/access.go). Direct Google OAuth
// never downgrades any Google operation below Composio's security tier.
type ToolTier string

// Canonical 4-tier connected-app risk classifications.
const (
	// TierConfirmStrict always holds the call for an explicit Sponsor
	// confirmation card and never permits "Always allow", regardless of
	// write_policy.
	TierConfirmStrict ToolTier = "confirm_strict"
	// TierWorkspaceWrite holds non-destructive workspace mutations under "auto"
	// or "always_ask", running immediately only under "always_allow".
	TierWorkspaceWrite ToolTier = "workspace_write"
	// TierDirectWrite runs immediately for safe private preparatory writes
	// (such as saving a Gmail draft without sending) unless write_policy is
	// "always_ask".
	TierDirectWrite ToolTier = "direct_write"
	// TierReadOnly runs immediately for verified read-only operations.
	TierReadOnly ToolTier = "read_only"
)

// GuardrailDecision captures the exact server-side admission outcome for one
// Direct Google OAuth tool invocation.
type GuardrailDecision struct {
	ToolSlug          string                 `json:"tool_slug"`
	AuthMode          httpapi.GoogleAuthMode `json:"auth_mode"`
	Tier              ToolTier               `json:"tier"`
	Hold              bool                   `json:"hold"`
	CanRemember       bool                   `json:"can_remember"`
	RequiresDraftLock bool                   `json:"requires_draft_lock"`
	Reason            string                 `json:"reason"`
}

// DraftSnapshot is the canonical content representation of an outbound email
// draft locked by SHA-256 digest before posting a Sponsor confirmation card.
type DraftSnapshot struct {
	DraftID           string   `json:"draft_id"`
	To                []string `json:"to"`
	Cc                []string `json:"cc,omitempty"`
	Bcc               []string `json:"bcc,omitempty"`
	Subject           string   `json:"subject"`
	BodyText          string   `json:"body_text"`
	BodyHTML          string   `json:"body_html,omitempty"`
	AttachmentDigests []string `json:"attachment_digests,omitempty"`
}

// PreparedConfirmation represents a Direct Google OAuth write held for explicit
// Sponsor approval with tamper-evident SHA-256 action and draft locking.
type PreparedConfirmation struct {
	ConnectionID string                 `json:"connection_id"`
	AuthMode     httpapi.GoogleAuthMode `json:"auth_mode"`
	ToolSlug     string                 `json:"tool_slug"`
	Tier         ToolTier               `json:"tier"`
	CanRemember  bool                   `json:"can_remember"`
	ActionDigest string                 `json:"action_digest"`
	DraftDigest  string                 `json:"draft_digest,omitempty"`
	Arguments    map[string]any         `json:"arguments"`
}

var (
	directReadOnlyTools = map[string]bool{
		"GMAIL_FETCH_EMAILS":                       true,
		"GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID":        true,
		"GMAIL_FETCH_MESSAGE_BY_THREAD_ID":         true,
		"GMAIL_GET_ATTACHMENT":                     true,
		"GMAIL_GET_DRAFT":                          true,
		"GMAIL_GET_MESSAGE":                        true,
		"GMAIL_GET_PROFILE":                        true,
		"GMAIL_LIST_MESSAGES":                      true,
		"GMAIL_SEARCH":                             true,
		"GOOGLECALENDAR_EVENTS_GET":                true,
		"GOOGLECALENDAR_EVENTS_LIST":               true,
		"GOOGLECALENDAR_FREE_BUSY_QUERY":           true,
		"GOOGLECALENDAR_GET_CALENDAR":              true,
		"GOOGLECALENDAR_GET_EVENT":                 true,
		"GOOGLECALENDAR_LIST_CALENDARS":            true,
		"GOOGLECALENDAR_LIST_EVENTS":               true,
		"GOOGLEDRIVE_DOWNLOAD_FILE":                true,
		"GOOGLEDRIVE_EXPORT_GOOGLE_WORKSPACE_FILE": true,
		"GOOGLEDRIVE_FIND_FILE":                    true,
		"GOOGLEDRIVE_GET_FILE":                     true,
		"GOOGLEDRIVE_GET_FILE_METADATA":            true,
		"GOOGLEDRIVE_LIST_FILES":                   true,
	}

	directSafeDraftTools = map[string]bool{
		"GMAIL_CREATE_EMAIL_DRAFT":  true,
		"GMAIL_UPDATE_DRAFT":        true,
		"GOOGLEDRIVE_CREATE_FOLDER": true,
	}

	// directStrictConfirmTools explicitly enforces TierConfirmStrict on ALL
	// outbound email sends, calendar mutations, and Drive sharing/upload/delete
	// operations in Direct Google OAuth mode.
	directStrictConfirmTools = map[string]bool{
		"GMAIL_SEND_EMAIL":              true,
		"GMAIL_SEND_DRAFT":              true,
		"GMAIL_REPLY_TO_THREAD":         true,
		"GMAIL_BATCH_MODIFY_MESSAGES":   true,
		"GOOGLECALENDAR_CREATE_EVENT":   true,
		"GOOGLECALENDAR_PATCH_EVENT":    true,
		"GOOGLECALENDAR_UPDATE_EVENT":   true,
		"GOOGLECALENDAR_DELETE_EVENT":   true,
		"GOOGLECALENDAR_BATCH_EVENTS":   true,
		"GOOGLEDRIVE_SHARE_FILE":        true,
		"GOOGLEDRIVE_CREATE_PERMISSION": true,
		"GOOGLEDRIVE_UPDATE_PERMISSION": true,
		"GOOGLEDRIVE_DELETE_PERMISSION": true,
		"GOOGLEDRIVE_DELETE_FILE":       true,
		"GOOGLEDRIVE_RESUMABLE_UPLOAD":  true,
		"GOOGLEDRIVE_UPLOAD_FILE":       true,
	}

	draftLockedSendTools = map[string]bool{
		"GMAIL_SEND_DRAFT": true,
	}
)

// GuardrailSummary returns the contract summary describing the strict
// server-side confirmation invariants enforced for Direct Google OAuth writes.
func GuardrailSummary() httpapi.GoogleDirectGuardrailSummary {
	return httpapi.GoogleDirectGuardrailSummary{
		SendEmailTier:           httpapi.GoogleDirectGuardrailSummarySendEmailTier(TierConfirmStrict),
		CalendarMutationTier:    httpapi.GoogleDirectGuardrailSummaryCalendarMutationTier(TierConfirmStrict),
		DriveShareTier:          httpapi.GoogleDirectGuardrailSummaryDriveShareTier(TierConfirmStrict),
		DraftSha256LockRequired: true,
		AlwaysAllowPermitted:    false,
	}
}

// ClassifyAction classifies one Google tool slug under Direct Google OAuth's
// 4-tier guardrail policy. Any unlisted or unknown slug fails closed to
// TierConfirmStrict.
func ClassifyAction(toolSlug string) ToolTier {
	slug := strings.ToUpper(strings.TrimSpace(toolSlug))
	switch {
	case directStrictConfirmTools[slug]:
		return TierConfirmStrict
	case directReadOnlyTools[slug]:
		return TierReadOnly
	case directSafeDraftTools[slug]:
		return TierDirectWrite
	default:
		// Fail closed: any unknown or unreviewed Google operation requires
		// explicit Sponsor confirmation.
		return TierConfirmStrict
	}
}

// EvaluateGuardrail combines the 4-tier action classification with the
// connection's write_policy ("auto", "always_allow", "always_ask").
// TierConfirmStrict ALWAYS holds for Sponsor confirmation with CanRemember=false
// even when write_policy is "always_allow".
func EvaluateGuardrail(toolSlug, writePolicy string) GuardrailDecision {
	slug := strings.ToUpper(strings.TrimSpace(toolSlug))
	policy := strings.TrimSpace(writePolicy)
	if policy == "" {
		policy = externalsource.WritePolicyAuto
	}
	tier := ClassifyAction(slug)
	decision := GuardrailDecision{
		ToolSlug:          slug,
		AuthMode:          AuthModeDirectOAuth,
		Tier:              tier,
		RequiresDraftLock: draftLockedSendTools[slug],
	}
	switch tier {
	case TierReadOnly:
		decision.Hold = false
		decision.CanRemember = false
		decision.Reason = "verified read-only Google operation"
	case TierDirectWrite:
		decision.Hold = policy == externalsource.WritePolicyAlwaysAsk
		decision.CanRemember = false
		if decision.Hold {
			decision.Reason = "connection write_policy is always_ask"
		} else {
			decision.Reason = "private preparatory draft/folder write"
		}
	case TierWorkspaceWrite:
		if policy != externalsource.WritePolicyAlwaysAllow {
			decision.Hold = true
			decision.CanRemember = policy == externalsource.WritePolicyAuto
			decision.Reason = "workspace mutation requires Sponsor confirmation"
		}
	default:
		decision.Tier = TierConfirmStrict
		decision.Hold = true
		decision.CanRemember = false
		decision.Reason = "outbound or mutating Google action requires strict Sponsor confirmation"
	}
	return decision
}

// ComputeDraftDigest produces a canonical "sha256:<hex>" digest pinning all
// recipients, subject, body content, and attachments of an email draft.
func ComputeDraftDigest(draft DraftSnapshot) string {
	canonical := DraftSnapshot{
		DraftID:           strings.TrimSpace(draft.DraftID),
		To:                normalizeStringList(draft.To),
		Cc:                normalizeStringList(draft.Cc),
		Bcc:               normalizeStringList(draft.Bcc),
		Subject:           draft.Subject,
		BodyText:          draft.BodyText,
		BodyHTML:          draft.BodyHTML,
		AttachmentDigests: normalizeStringList(draft.AttachmentDigests),
	}
	return digestJSON(canonical)
}

// VerifyDraftDigest checks that draft matches expectedDigest using constant-time
// comparison. Any mutation to recipients, subject, body, or attachments returns
// ErrDraftChanged so an edited draft is never silently sent.
func VerifyDraftDigest(draft DraftSnapshot, expectedDigest string) error {
	if strings.TrimSpace(expectedDigest) == "" {
		return fmt.Errorf("%w: missing draft digest lock", ErrDraftChanged)
	}
	actual := ComputeDraftDigest(draft)
	if subtle.ConstantTimeCompare([]byte(actual), []byte(expectedDigest)) != 1 {
		return ErrDraftChanged
	}
	return nil
}

// PrepareConfirmation constructs a tamper-evident PreparedConfirmation for a
// held Direct Google OAuth write. Draft-send calls require a non-nil draft
// snapshot so their SHA-256 lock is pinned into the confirmation record.
func PrepareConfirmation(connectionID, toolSlug, writePolicy string, arguments map[string]any, draft *DraftSnapshot) (PreparedConfirmation, GuardrailDecision, error) {
	decision := EvaluateGuardrail(toolSlug, writePolicy)
	if !decision.Hold {
		return PreparedConfirmation{}, decision, nil
	}
	if strings.TrimSpace(connectionID) == "" {
		return PreparedConfirmation{}, decision, fmt.Errorf("%w: connection_id is required", ErrInvalid)
	}
	if arguments == nil {
		arguments = map[string]any{}
	}
	var draftDigest string
	if decision.RequiresDraftLock {
		if draft == nil {
			return PreparedConfirmation{}, decision, fmt.Errorf("%w: draft snapshot is required to lock %s", ErrInvalid, decision.ToolSlug)
		}
		draftDigest = ComputeDraftDigest(*draft)
	}
	actionDigest, err := digestJSONStrict(map[string]any{
		"connection_id": connectionID,
		"auth_mode":     AuthModeDirectOAuth,
		"tool_slug":     decision.ToolSlug,
		"arguments":     arguments,
		"draft_digest":  draftDigest,
	})
	if err != nil {
		return PreparedConfirmation{}, decision, fmt.Errorf("%w: arguments cannot be serialized", ErrInvalid)
	}
	return PreparedConfirmation{
		ConnectionID: connectionID,
		AuthMode:     AuthModeDirectOAuth,
		ToolSlug:     decision.ToolSlug,
		Tier:         decision.Tier,
		CanRemember:  decision.CanRemember,
		ActionDigest: actionDigest,
		DraftDigest:  draftDigest,
		Arguments:    arguments,
	}, decision, nil
}

func verifyActionDigest(confirmed PreparedConfirmation) error {
	expectedAction, err := digestJSONStrict(map[string]any{
		"connection_id": confirmed.ConnectionID,
		"auth_mode":     confirmed.AuthMode,
		"tool_slug":     strings.ToUpper(strings.TrimSpace(confirmed.ToolSlug)),
		"arguments":     confirmed.Arguments,
		"draft_digest":  confirmed.DraftDigest,
	})
	if err != nil || subtle.ConstantTimeCompare([]byte(expectedAction), []byte(confirmed.ActionDigest)) != 1 {
		return ErrDigestMismatch
	}
	return nil
}

// VerifyConfirmedExecution re-verifies both the SHA-256 action digest and any
// draft content digest immediately before executing a Sponsor-approved write.
func VerifyConfirmedExecution(confirmed PreparedConfirmation, currentDraft *DraftSnapshot) error {
	if err := verifyActionDigest(confirmed); err != nil {
		return err
	}
	if confirmed.DraftDigest != "" || draftLockedSendTools[strings.ToUpper(strings.TrimSpace(confirmed.ToolSlug))] {
		if currentDraft == nil {
			return ErrDraftChanged
		}
		if err := VerifyDraftDigest(*currentDraft, confirmed.DraftDigest); err != nil {
			return err
		}
	}
	return nil
}

func digestJSON(v any) string {
	digest, _ := digestJSONStrict(v)
	return digest
}

func digestJSONStrict(v any) (string, error) {
	encoded, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(encoded)
	return "sha256:" + hex.EncodeToString(sum[:]), nil
}

func normalizeStringList(values []string) []string {
	if len(values) == 0 {
		return nil
	}
	out := make([]string, 0, len(values))
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	slices.Sort(out)
	return out
}
