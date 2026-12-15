package credentialvault

import (
	"fmt"
	"net/http"
	"regexp"
	"strings"
)

// EntryKind classifies the three supported Local Fill-Not-Reveal Vault entries.
type EntryKind string

// Supported Local Fill-Not-Reveal Vault entry kinds.
const (
	KindLogin   EntryKind = "login"
	KindTOTP    EntryKind = "totp"
	KindContact EntryKind = "contact"
)

// StorageBackend identifies how the 32-byte AES-256-GCM Vault Master Key is protected.
type StorageBackend string

// Storage backends protecting the Vault Master Key.
const (
	BackendSafeStorage StorageBackend = "safe_storage"
	BackendKeychain    StorageBackend = "keychain"
	BackendPrivateFS   StorageBackend = "privatefs"
	BackendUnavailable StorageBackend = "unavailable"
)

// VaultRefPattern validates opaque vault reference identifiers visible to Agents.
var VaultRefPattern = regexp.MustCompile(`^vault_[a-z0-9][a-z0-9_-]{1,63}$`)

// EntryMetadata contains ONLY non-secret metadata safe to display in list views
// and expose to Agent discovery tools (vault_list).
type EntryMetadata struct {
	VaultRef        string            `json:"vault_ref"`
	Kind            EntryKind         `json:"kind"`
	Title           string            `json:"title"`
	Domains         []string          `json:"domains"`
	Tags            []string          `json:"tags,omitempty"`
	AllowAgentRead  bool              `json:"allow_agent_read"`
	AvailableFields []string          `json:"available_fields"`
	Issuer          string            `json:"issuer,omitempty"`
	AccountLabel    string            `json:"account_label,omitempty"`
	TOTPDigits      int               `json:"totp_digits,omitempty"`
	TOTPPeriod      int               `json:"totp_period,omitempty"`
	TOTPAlgorithm   string            `json:"totp_algorithm,omitempty"`
	ContactFields   map[string]string `json:"contact_fields,omitempty"`
	CreatedAt       string            `json:"created_at"`
	UpdatedAt       string            `json:"updated_at"`
}

// SecretPayload holds the encrypted secret values of one vault entry on disk.
// String and GoString unconditionally redact all fields so logs never leak them.
type SecretPayload struct {
	Username      string            `json:"username,omitempty"`
	Password      string            `json:"password,omitempty"`
	TOTPSecret    string            `json:"totp_secret,omitempty"`
	ContactFields map[string]string `json:"contact_fields,omitempty"`
	Notes         string            `json:"notes,omitempty"`
}

// String redacts every secret field.
func (p SecretPayload) String() string { return "SecretPayload{" + RedactedPlaceholder + "}" }

// GoString redacts every secret field.
func (p SecretPayload) GoString() string { return p.String() }

// SaveEntryRequest creates or updates one credential vault entry via the
// owner-only local control socket.
type SaveEntryRequest struct {
	VaultRef       string            `json:"vault_ref,omitempty"`
	Kind           EntryKind         `json:"kind"`
	Title          string            `json:"title"`
	Domains        []string          `json:"domains"`
	Tags           []string          `json:"tags,omitempty"`
	AllowAgentRead bool              `json:"allow_agent_read,omitempty"`
	Username       string            `json:"username,omitempty"`
	Password       string            `json:"password,omitempty"`
	TOTPInput      string            `json:"totp_input,omitempty"`
	TOTPDigits     int               `json:"totp_digits,omitempty"`
	TOTPPeriod     int               `json:"totp_period,omitempty"`
	TOTPAlgorithm  string            `json:"totp_algorithm,omitempty"`
	Issuer         string            `json:"issuer,omitempty"`
	AccountLabel   string            `json:"account_label,omitempty"`
	ContactFields  map[string]string `json:"contact_fields,omitempty"`
	Notes          string            `json:"notes,omitempty"`
}

// String redacts sensitive input fields so request structs cannot leak in logs.
func (r SaveEntryRequest) String() string {
	return fmt.Sprintf("SaveEntryRequest{VaultRef:%q, Kind:%q, Title:%q, Domains:%d, Secret:%s}",
		r.VaultRef, r.Kind, r.Title, len(r.Domains), RedactedPlaceholder)
}

// RevealedSecret is returned ONLY over the owner-only local control socket when
// the user clicks Reveal in Desktop Settings › Privacy & Security › Local Secure Vault.
type RevealedSecret struct {
	VaultRef             string            `json:"vault_ref"`
	Kind                 EntryKind         `json:"kind"`
	Username             string            `json:"username,omitempty"`
	Password             string            `json:"password,omitempty"`
	TOTPSecret           string            `json:"totp_secret,omitempty"`
	TOTPCode             string            `json:"totp_code,omitempty"`
	TOTPRemainingSeconds int               `json:"totp_remaining_seconds,omitempty"`
	TOTPPeriod           int               `json:"totp_period,omitempty"`
	ContactFields        map[string]string `json:"contact_fields,omitempty"`
	Notes                string            `json:"notes,omitempty"`
}

// String redacts every revealed field.
func (r RevealedSecret) String() string {
	return fmt.Sprintf("RevealedSecret{VaultRef:%q, Kind:%q, Secret:%s}", r.VaultRef, r.Kind, RedactedPlaceholder)
}

// VaultStatus reports non-secret operational state of the local vault.
type VaultStatus struct {
	Available      bool           `json:"available"`
	StorageBackend StorageBackend `json:"storage_backend"`
	Locked         bool           `json:"locked"`
	EntryCount     int            `json:"entry_count"`
	DegradedReason string         `json:"degraded_reason,omitempty"`
}

// ListFilter scopes vault_list metadata queries.
type ListFilter struct {
	Domain                  string
	Kind                    EntryKind
	Tag                     string
	IncludeReadableContacts bool
}

// ResolvedFill holds ephemeral secret values resolved for immediate DOM
// injection on a verified domain. Callers MUST invoke Clear() in defer.
type ResolvedFill struct {
	VaultRef     string
	Kind         EntryKind
	VerifiedHost string
	Fields       map[string]*SecureBytes
}

// Clear overwrites and drops all resolved field buffers in memory.
func (r *ResolvedFill) Clear() {
	if r == nil {
		return
	}
	for k, v := range r.Fields {
		v.Clear()
		delete(r.Fields, k)
	}
}

// String redacts all field values.
func (r *ResolvedFill) String() string {
	if r == nil {
		return "<nil>"
	}
	return fmt.Sprintf("ResolvedFill{VaultRef:%q, Kind:%q, VerifiedHost:%q, FieldCount:%d}",
		r.VaultRef, r.Kind, r.VerifiedHost, len(r.Fields))
}

// SecureFormFieldInput carries one user-entered value from the local Desktop
// Inline Secure Form card straight to local-daemon DOM injection.
type SecureFormFieldInput struct {
	ID         string `json:"id"`
	Label      string `json:"label,omitempty"`
	FieldType  string `json:"field_type"`
	BrowserRef string `json:"browser_ref,omitempty"`
	VaultField string `json:"vault_field,omitempty"`
	Value      string `json:"value"`
}

// SecureFormFillRequest is submitted strictly over the owner-only local control
// socket (NEVER through TeamHub or an Agent).
type SecureFormFillRequest struct {
	DecisionID       string                 `json:"decision_id,omitempty"`
	AgentID          string                 `json:"agent_id,omitempty"`
	OperationID      string                 `json:"operation_id,omitempty"`
	TargetDomain     string                 `json:"target_domain"`
	ExpectedPageURL  string                 `json:"expected_page_url,omitempty"`
	ExistingVaultRef string                 `json:"existing_vault_ref,omitempty"`
	Fields           []SecureFormFieldInput `json:"fields,omitempty"`
	SaveToVault      bool                   `json:"save_to_vault"`
	VaultTitle       string                 `json:"vault_title,omitempty"`
	VaultKind        EntryKind              `json:"vault_kind,omitempty"`
	VaultTags        []string               `json:"vault_tags,omitempty"`
}

// String redacts submitted values unconditionally.
func (r SecureFormFillRequest) String() string {
	return fmt.Sprintf("SecureFormFillRequest{DecisionID:%q, TargetDomain:%q, Fields:%d, SaveToVault:%t, Values:%s}",
		r.DecisionID, r.TargetDomain, len(r.Fields), r.SaveToVault, RedactedPlaceholder)
}

// SecureFormFillResult is the secret-free status receipt returned to Desktop
// and forwarded as the card settlement status.
type SecureFormFillResult struct {
	Status        string `json:"status"`
	SavedVaultRef string `json:"saved_vault_ref,omitempty"`
	Reason        string `json:"reason,omitempty"`
}

// VaultError carries a typed, secret-free error code and HTTP status.
type VaultError struct {
	Code       string
	Message    string
	HTTPStatus int
}

func (e *VaultError) Error() string {
	if e == nil {
		return ""
	}
	if e.Code != "" {
		return e.Code + ": " + e.Message
	}
	return e.Message
}

func newVaultError(status int, code, msg string) *VaultError {
	if status == 0 {
		status = http.StatusBadRequest
	}
	return &VaultError{Code: code, Message: msg, HTTPStatus: status}
}

func normalizeTags(raw []string) []string {
	if len(raw) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, tag := range raw {
		t := strings.TrimSpace(tag)
		if t == "" || len(t) > 48 {
			continue
		}
		lower := strings.ToLower(t)
		if _, dup := seen[lower]; dup {
			continue
		}
		seen[lower] = struct{}{}
		out = append(out, t)
		if len(out) >= 16 {
			break
		}
	}
	return out
}
