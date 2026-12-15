package typedcard

import (
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	maxSecureFormFields = 12
	defaultSecurePrompt = "Enter sensitive fields to fill directly into the verified site."
)

var (
	secureFormVaultRefPattern = regexp.MustCompile(`^vault_[a-z0-9][a-z0-9_-]{1,63}$`)
	secureFormFieldIDPattern  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`)
	secureFormVaultFieldRE    = regexp.MustCompile(`^[a-z0-9_]{1,48}$`)
)

// SecureFormField defines one schema-only field rendered on an inline
// secure_form card. It never stores a value in TeamHub.
type SecureFormField struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	FieldType   string `json:"field_type"`
	Required    bool   `json:"required,omitempty"`
	BrowserRef  string `json:"browser_ref,omitempty"`
	VaultField  string `json:"vault_field,omitempty"`
	Placeholder string `json:"placeholder,omitempty"`
}

// SecureFormDecision asks the Local Computer owner to fill sensitive fields
// directly into TargetDomain via LingerX Desktop -> local-daemon without any
// plaintext touching TeamHub or the Agent.
type SecureFormDecision struct {
	Prompt              string
	ComputerID          string
	AgentID             string
	TargetDomain        string
	TargetURLOrigin     string
	VaultKind           string
	SuggestedVaultTitle string
	AllowSaveToVault    bool
	Fields              []SecureFormField
}

type secureFormView struct {
	Prompt              string            `json:"prompt"`
	ComputerID          string            `json:"computer_id"`
	AgentID             string            `json:"agent_id,omitempty"`
	TargetDomain        string            `json:"target_domain"`
	TargetURLOrigin     string            `json:"target_url_origin,omitempty"`
	VaultKind           string            `json:"vault_kind,omitempty"`
	SuggestedVaultTitle string            `json:"suggested_vault_title,omitempty"`
	AllowSaveToVault    bool              `json:"allow_save_to_vault"`
	Fields              []SecureFormField `json:"fields"`
}

func normalizeSecureFormDomain(raw string) (string, error) {
	trimmed := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(raw), "."))
	if trimmed == "" || len(trimmed) > 255 {
		return "", ErrInvalid
	}
	if ip := net.ParseIP(trimmed); ip != nil && ip.IsLoopback() {
		return ip.String(), nil
	}
	if strings.ContainsAny(trimmed, " \t\r\n/@:?#\\*") {
		return "", ErrInvalid
	}
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '.') {
			return "", ErrInvalid
		}
	}
	labels := strings.Split(trimmed, ".")
	for _, label := range labels {
		if !validSecureFormDomainLabel(label) {
			return "", ErrInvalid
		}
	}
	return trimmed, nil
}

func validSecureFormDomainLabel(label string) bool {
	return len(label) > 0 && len(label) <= 63 && label[0] != '-' && label[len(label)-1] != '-'
}

func validSecureFormText(value string, maxRunes int) bool {
	return utf8.ValidString(value) && !strings.ContainsRune(value, 0) && utf8.RuneCountInString(value) <= maxRunes
}

func isLoopbackSecureFormHost(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func normalizeSecureFormOrigin(raw string, targetDomain string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if !validSecureFormText(trimmed, 512) || len(trimmed) > 512 {
		return "", ErrInvalid
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.User != nil {
		return "", ErrInvalid
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return "", ErrInvalid
	}
	host := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(u.Hostname()), "."))
	if host == "" || host != targetDomain {
		return "", ErrInvalid
	}
	if scheme == "http" && !isLoopbackSecureFormHost(host) {
		return "", ErrInvalid
	}
	return scheme + "://" + u.Host, nil
}

func normalizeSecureFormFields(fields []SecureFormField) ([]SecureFormField, error) {
	if len(fields) == 0 || len(fields) > maxSecureFormFields {
		return nil, ErrInvalid
	}
	allowedTypes := []string{"username", "password", "totp", "email", "phone", "text", "secret"}
	seen := make(map[string]struct{}, len(fields))
	out := make([]SecureFormField, 0, len(fields))
	for _, field := range fields {
		id := strings.TrimSpace(field.ID)
		label := strings.TrimSpace(field.Label)
		fieldType := strings.ToLower(strings.TrimSpace(field.FieldType))
		browserRef := strings.TrimSpace(field.BrowserRef)
		vaultField := strings.ToLower(strings.TrimSpace(field.VaultField))
		placeholder := strings.TrimSpace(field.Placeholder)

		if !secureFormFieldIDPattern.MatchString(id) ||
			label == "" || !validSecureFormText(label, 120) ||
			!slices.Contains(allowedTypes, fieldType) ||
			!validSecureFormText(browserRef, 128) ||
			!validSecureFormText(placeholder, 160) {
			return nil, ErrInvalid
		}
		if vaultField != "" && !secureFormVaultFieldRE.MatchString(vaultField) {
			return nil, ErrInvalid
		}
		if _, dup := seen[id]; dup {
			return nil, ErrInvalid
		}
		seen[id] = struct{}{}
		out = append(out, SecureFormField{
			ID:          id,
			Label:       label,
			FieldType:   fieldType,
			Required:    field.Required,
			BrowserRef:  browserRef,
			VaultField:  vaultField,
			Placeholder: placeholder,
		})
	}
	return out, nil
}

func (command SecureFormDecision) draft() (decisionDraft, error) {
	if !browserConnectionComputerPattern.MatchString(command.ComputerID) {
		return decisionDraft{}, ErrInvalid
	}
	domain, err := normalizeSecureFormDomain(command.TargetDomain)
	if err != nil {
		return decisionDraft{}, ErrInvalid
	}
	origin, err := normalizeSecureFormOrigin(command.TargetURLOrigin, domain)
	if err != nil {
		return decisionDraft{}, ErrInvalid
	}
	fields, err := normalizeSecureFormFields(command.Fields)
	if err != nil {
		return decisionDraft{}, ErrInvalid
	}
	prompt := strings.TrimSpace(command.Prompt)
	if prompt == "" {
		prompt = fmt.Sprintf("Fill credentials for %s", domain)
	}
	if !validSecureFormText(prompt, 500) {
		return decisionDraft{}, ErrInvalid
	}
	vaultKind := strings.ToLower(strings.TrimSpace(command.VaultKind))
	if vaultKind != "" && !slices.Contains([]string{"login", "totp", "contact"}, vaultKind) {
		return decisionDraft{}, ErrInvalid
	}
	suggestedTitle := strings.TrimSpace(command.SuggestedVaultTitle)
	if !validSecureFormText(suggestedTitle, 120) {
		return decisionDraft{}, ErrInvalid
	}
	agentID := strings.TrimSpace(command.AgentID)
	if !validSecureFormText(agentID, 128) {
		return decisionDraft{}, ErrInvalid
	}
	view := secureFormView{
		Prompt:              prompt,
		ComputerID:          command.ComputerID,
		AgentID:             agentID,
		TargetDomain:        domain,
		TargetURLOrigin:     origin,
		VaultKind:           vaultKind,
		SuggestedVaultTitle: suggestedTitle,
		AllowSaveToVault:    command.AllowSaveToVault,
		Fields:              fields,
	}
	return decisionDraft{
		kind:       DecisionKindSecureForm,
		text:       prompt,
		request:    struct{}{},
		view:       view,
		lifetime:   connectionAuthorizationTTL,
		connection: true,
	}, nil
}

// normalizeSecureFormAnswer strictly validates that only a secret-free status
// (filled, page_changed_retry, or deny) and optional opaque saved_vault_ref are
// recorded on a secure_form card. Any comment, answers map, links, or uploads
// are rejected so form values can never enter TeamHub storage.
func normalizeSecureFormAnswer(command DecisionAnswerCommand) (decisionAnswer, string, error) {
	if command.Comment != "" || len(command.Answers) > 0 || command.ConnectionID != "" ||
		command.Remember || command.ApprovalScope != "" || len(command.Links) > 0 ||
		len(command.AttachmentUploadIDs) > 0 {
		return decisionAnswer{}, "", ErrInvalid
	}
	savedRef := strings.ToLower(strings.TrimSpace(command.SavedVaultRef))
	if savedRef != "" {
		if command.Decision != "filled" || !secureFormVaultRefPattern.MatchString(savedRef) {
			return decisionAnswer{}, "", ErrInvalid
		}
	}
	switch command.Decision {
	case "filled":
		return decisionAnswer{Decision: "filled", SavedVaultRef: savedRef}, "answered", nil
	case "page_changed_retry":
		return decisionAnswer{Decision: "page_changed_retry"}, "answered", nil
	case "deny":
		return decisionAnswer{Decision: "deny"}, "denied", nil
	default:
		return decisionAnswer{}, "", ErrInvalid
	}
}

func secureFormCardView(rawView json.RawMessage) (string, json.RawMessage, error) {
	var view secureFormView
	if err := json.Unmarshal(rawView, &view); err != nil {
		return "", nil, err
	}
	title := view.Prompt
	if strings.TrimSpace(title) == "" {
		title = defaultSecurePrompt
	}
	encoded, err := json.Marshal(struct {
		ComputerID          string            `json:"computer_id"`
		AgentID             string            `json:"agent_id,omitempty"`
		TargetDomain        string            `json:"target_domain"`
		TargetURLOrigin     string            `json:"target_url_origin,omitempty"`
		VaultKind           string            `json:"vault_kind,omitempty"`
		SuggestedVaultTitle string            `json:"suggested_vault_title,omitempty"`
		AllowSaveToVault    bool              `json:"allow_save_to_vault"`
		Fields              []SecureFormField `json:"fields"`
	}{
		ComputerID:          view.ComputerID,
		AgentID:             view.AgentID,
		TargetDomain:        view.TargetDomain,
		TargetURLOrigin:     view.TargetURLOrigin,
		VaultKind:           view.VaultKind,
		SuggestedVaultTitle: view.SuggestedVaultTitle,
		AllowSaveToVault:    view.AllowSaveToVault,
		Fields:              view.Fields,
	})
	if err != nil {
		return "", nil, err
	}
	return title, encoded, nil
}

func secureFormNoticeText(decisionID string, rawView json.RawMessage, status string, answer decisionAnswer, alterEgo bool) string {
	var view secureFormView
	_ = json.Unmarshal(rawView, &view)
	domain := view.TargetDomain
	if domain == "" {
		domain = "the target site"
	}
	subject := "the user"
	if alterEgo {
		subject = "The Sponsor"
	}
	prefix := "Human interaction " + decisionID + " "
	if alterEgo {
		prefix = ""
	}
	switch {
	case status == "answered" && answer.Decision == "filled":
		if answer.SavedVaultRef != "" {
			return fmt.Sprintf("%sresolved (status=filled, saved_vault_ref=%s): %s filled the secure form directly into %s and saved it to the Local Vault. Secret values are hidden from you; inspect the page and continue (use vault_fill with %s next time).",
				prefix, answer.SavedVaultRef, subject, domain, answer.SavedVaultRef)
		}
		return fmt.Sprintf("%sresolved (status=filled): %s filled the secure form directly into %s. Secret values were injected locally and are hidden from you; inspect the page and continue.",
			prefix, subject, domain)
	case status == "answered" && answer.Decision == "page_changed_retry":
		return fmt.Sprintf("%sresolved (status=page_changed_retry): %s submitted the secure form for %s, but the browser page changed before local injection. Navigate back to the form on %s and request again.",
			prefix, subject, domain, domain)
	case status == "expired":
		return fmt.Sprintf("%sexpired (status=expired): %s did not complete the secure form for %s in time.",
			prefix, subject, domain)
	default:
		return fmt.Sprintf("%sdeclined (status=denied): %s declined the secure form for %s. Do not ask for passwords or secrets in chat.",
			prefix, subject, domain)
	}
}
