package typedcard

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
)

func TestSecureFormDecisionDraftValidation(t *testing.T) {
	t.Parallel()

	valid := SecureFormDecision{
		Prompt:              "Sign in to ERP Production",
		ComputerID:          "comp_1234567890",
		AgentID:             "actor_agent_1",
		TargetDomain:        "ERP.Acme.com.",
		TargetURLOrigin:     "https://erp.acme.com:8443/login?next=/home",
		VaultKind:           "login",
		SuggestedVaultTitle: "ERP Production",
		AllowSaveToVault:    true,
		Fields: []SecureFormField{
			{ID: "username", Label: "Username", FieldType: "username", Required: true, VaultField: "username"},
			{ID: "password", Label: "Password", FieldType: "password", Required: true, BrowserRef: "e12", VaultField: "password"},
		},
	}

	draft, err := (DecisionCommand{SecureForm: &valid}).draft()
	if err != nil {
		t.Fatalf("expected valid secure_form draft, got err=%v", err)
	}
	if draft.kind != DecisionKindSecureForm || draft.text != "Sign in to ERP Production" || !draft.connection {
		t.Fatalf("unexpected draft metadata: %+v", draft)
	}
	view, ok := draft.view.(secureFormView)
	if !ok {
		t.Fatalf("expected secureFormView, got %T", draft.view)
	}
	if view.TargetDomain != "erp.acme.com" {
		t.Fatalf("expected normalized lowercase domain, got %q", view.TargetDomain)
	}
	if view.TargetURLOrigin != "https://erp.acme.com:8443" {
		t.Fatalf("expected origin stripped of path/query, got %q", view.TargetURLOrigin)
	}

	// Card view projection never drops required metadata.
	rawView, err := json.Marshal(view)
	if err != nil {
		t.Fatalf("marshal view: %v", err)
	}
	title, projected, err := secureFormCardView(rawView)
	if err != nil || title != "Sign in to ERP Production" || !strings.Contains(string(projected), `"target_domain":"erp.acme.com"`) {
		t.Fatalf("unexpected card view: title=%q projected=%s err=%v", title, projected, err)
	}

	// Reject malformed inputs, cross-origin mismatches, wildcards, and invalid fields.
	invalidCases := map[string]SecureFormDecision{
		"bad computer_id": {
			ComputerID:   "../bad",
			TargetDomain: "erp.acme.com",
			Fields:       valid.Fields,
		},
		"wildcard domain": {
			ComputerID:   "comp_123",
			TargetDomain: "*.acme.com",
			Fields:       valid.Fields,
		},
		"domain with scheme": {
			ComputerID:   "comp_123",
			TargetDomain: "https://erp.acme.com",
			Fields:       valid.Fields,
		},
		"origin host mismatch": {
			ComputerID:      "comp_123",
			TargetDomain:    "erp.acme.com",
			TargetURLOrigin: "https://evil.example.com",
			Fields:          valid.Fields,
		},
		"javascript origin": {
			ComputerID:      "comp_123",
			TargetDomain:    "erp.acme.com",
			TargetURLOrigin: "javascript:alert(1)",
			Fields:          valid.Fields,
		},
		"origin with userinfo": {
			ComputerID:      "comp_123",
			TargetDomain:    "erp.acme.com",
			TargetURLOrigin: "https://user:pass@erp.acme.com",
			Fields:          valid.Fields,
		},
		"non-loopback plaintext http origin": {
			ComputerID:      "comp_123",
			TargetDomain:    "bank.acme.com",
			TargetURLOrigin: "http://bank.acme.com/login",
			Fields:          valid.Fields,
		},
		"non-loopback plaintext http origin with port": {
			ComputerID:      "comp_123",
			TargetDomain:    "bank.acme.com",
			TargetURLOrigin: "http://bank.acme.com:8080/login",
			Fields:          valid.Fields,
		},
		"spoofed localhost subdomain plaintext http origin": {
			ComputerID:      "comp_123",
			TargetDomain:    "localhost.evil.com",
			TargetURLOrigin: "http://localhost.evil.com/login",
			Fields:          valid.Fields,
		},
		"empty fields": {
			ComputerID:   "comp_123",
			TargetDomain: "erp.acme.com",
			Fields:       nil,
		},
		"duplicate field id": {
			ComputerID:   "comp_123",
			TargetDomain: "erp.acme.com",
			Fields: []SecureFormField{
				{ID: "pw", Label: "Password", FieldType: "password"},
				{ID: "pw", Label: "Confirm", FieldType: "password"},
			},
		},
		"unknown field type": {
			ComputerID:   "comp_123",
			TargetDomain: "erp.acme.com",
			Fields:       []SecureFormField{{ID: "f1", Label: "F1", FieldType: "credit_card"}},
		},
		"invalid vault kind": {
			ComputerID:   "comp_123",
			TargetDomain: "erp.acme.com",
			VaultKind:    "ssh_key",
			Fields:       valid.Fields,
		},
		"nul byte in prompt": {
			ComputerID:   "comp_123",
			TargetDomain: "erp.acme.com",
			Prompt:       "Enter\x00code",
			Fields:       valid.Fields,
		},
		"nul byte in field label": {
			ComputerID:   "comp_123",
			TargetDomain: "erp.acme.com",
			Fields:       []SecureFormField{{ID: "otp", Label: "2FA\x00Code", FieldType: "totp"}},
		},
		"nul byte in placeholder": {
			ComputerID:   "comp_123",
			TargetDomain: "erp.acme.com",
			Fields:       []SecureFormField{{ID: "otp", Label: "2FA", FieldType: "totp", Placeholder: "123\x00456"}},
		},
		"nul byte in browser_ref": {
			ComputerID:   "comp_123",
			TargetDomain: "erp.acme.com",
			Fields:       []SecureFormField{{ID: "otp", Label: "2FA", FieldType: "totp", BrowserRef: "e12\x00x"}},
		},
		"nul byte in suggested_vault_title": {
			ComputerID:          "comp_123",
			TargetDomain:        "erp.acme.com",
			SuggestedVaultTitle: "ERP\x00Title",
			Fields:              valid.Fields,
		},
		"too many fields": {
			ComputerID:   "comp_123",
			TargetDomain: "erp.acme.com",
			Fields: func() []SecureFormField {
				list := make([]SecureFormField, 13)
				for i := range list {
					list[i] = SecureFormField{ID: "f" + string(rune('a'+i)), Label: "Field", FieldType: "text"}
				}
				return list
			}(),
		},
	}
	for name, tc := range invalidCases {
		if _, err := (DecisionCommand{SecureForm: &tc}).draft(); !errors.Is(err, ErrInvalid) {
			t.Errorf("case %q: expected ErrInvalid, got %v", name, err)
		}
	}

	// Loopback origins (localhost / 127.0.0.1 / ::1) remain permitted over http:// for local dev testing (#1545).
	for _, tc := range []struct {
		domain     string
		origin     string
		wantOrigin string
	}{
		{"localhost", "http://localhost:3000/login", "http://localhost:3000"},
		{"127.0.0.1", "http://127.0.0.1:4173/signin", "http://127.0.0.1:4173"},
		{"::1", "http://[::1]:8080/login", "http://[::1]:8080"},
	} {
		cmd := SecureFormDecision{
			ComputerID:      "comp_1234567890",
			TargetDomain:    tc.domain,
			TargetURLOrigin: tc.origin,
			Fields:          valid.Fields,
		}
		d, err := (DecisionCommand{SecureForm: &cmd}).draft()
		if err != nil {
			t.Fatalf("loopback http origin %q should be allowed, got err=%v", tc.origin, err)
		}
		v := d.view.(secureFormView)
		if v.TargetURLOrigin != tc.wantOrigin {
			t.Fatalf("loopback origin = %q, want %q", v.TargetURLOrigin, tc.wantOrigin)
		}
	}
}

func TestSecureFormAnswerBlocksPlaintextSmuggling(t *testing.T) {
	t.Parallel()

	// Valid secret-free outcomes.
	for _, tc := range []struct {
		name       string
		cmd        DecisionAnswerCommand
		wantStatus string
		wantRef    string
	}{
		{
			name:       "filled ephemeral",
			cmd:        DecisionAnswerCommand{Decision: "filled"},
			wantStatus: "answered",
		},
		{
			name:       "filled saved to vault",
			cmd:        DecisionAnswerCommand{Decision: "filled", SavedVaultRef: "VAULT_ERP_PROD"},
			wantStatus: "answered",
			wantRef:    "vault_erp_prod",
		},
		{
			name:       "page changed retry",
			cmd:        DecisionAnswerCommand{Decision: "page_changed_retry"},
			wantStatus: "answered",
		},
		{
			name:       "declined",
			cmd:        DecisionAnswerCommand{Decision: "deny"},
			wantStatus: "denied",
		},
	} {
		ans, status, err := normalizeDecisionAnswer(DecisionKindSecureForm, nil, tc.cmd)
		if err != nil {
			t.Fatalf("%s: unexpected err=%v", tc.name, err)
		}
		if status != tc.wantStatus || ans.SavedVaultRef != tc.wantRef {
			t.Fatalf("%s: got status=%q ans=%+v", tc.name, status, ans)
		}
	}

	// Hard zero-plaintext iron law: TeamHub MUST reject any attempt to carry
	// passwords, comments, freeform answers, links, or malformed vault_ref.
	smugglingCases := map[string]DecisionAnswerCommand{
		"secret in comment": {
			Decision: "filled",
			Comment:  "hunter2-password-999",
		},
		"secret in answers map": {
			Decision: "filled",
			Answers:  map[string]any{"password": "hunter2-password-999"},
		},
		"secret in links": {
			Decision: "filled",
			Links:    []string{"https://erp.acme.com/?pw=hunter2"},
		},
		"attachment upload smuggling": {
			Decision:            "filled",
			AttachmentUploadIDs: []string{"upload_1"},
		},
		"connection_id smuggling": {
			Decision:     "filled",
			ConnectionID: "conn_1",
		},
		"remember flag rejected": {
			Decision: "filled",
			Remember: true,
		},
		"approval_scope rejected": {
			Decision:      "filled",
			ApprovalScope: "always",
		},
		"arbitrary secret in saved_vault_ref": {
			Decision:      "filled",
			SavedVaultRef: "hunter2-not-a-vault-ref",
		},
		"saved_vault_ref on page_changed_retry": {
			Decision:      "page_changed_retry",
			SavedVaultRef: "vault_erp_prod",
		},
		"saved_vault_ref on deny": {
			Decision:      "deny",
			SavedVaultRef: "vault_erp_prod",
		},
		"approve not allowed on secure_form": {
			Decision: "approve",
		},
	}
	for name, cmd := range smugglingCases {
		if _, _, err := normalizeDecisionAnswer(DecisionKindSecureForm, nil, cmd); !errors.Is(err, ErrInvalid) {
			t.Errorf("case %q: expected ErrInvalid to block smuggling, got err=%v", name, err)
		}
	}
}

func TestSecureFormNoticeTextContainsOnlyStatusAndOpaqueRef(t *testing.T) {
	t.Parallel()

	rawView, _ := json.Marshal(secureFormView{
		Prompt:       "Sign in to ERP",
		ComputerID:   "comp_1",
		TargetDomain: "erp.acme.com",
	})
	cases := []struct {
		name     string
		status   string
		answer   string
		alterEgo pgtype.Text
		want     []string
	}{
		{
			name:   "filled ephemeral",
			status: "answered",
			answer: `{"decision":"filled"}`,
			want:   []string{"status=filled", "erp.acme.com", "hidden from you"},
		},
		{
			name:   "filled with saved vault ref",
			status: "answered",
			answer: `{"decision":"filled","saved_vault_ref":"vault_erp_prod"}`,
			want:   []string{"status=filled", "saved_vault_ref=vault_erp_prod", "vault_fill", "erp.acme.com"},
		},
		{
			name:   "page changed retry",
			status: "answered",
			answer: `{"decision":"page_changed_retry"}`,
			want:   []string{"status=page_changed_retry", "erp.acme.com"},
		},
		{
			name:     "declined in alter ego task",
			status:   "denied",
			answer:   `{"decision":"deny"}`,
			alterEgo: pgtype.Text{String: "task_1", Valid: true},
			want:     []string{"status=denied", "The Sponsor", "Do not ask for passwords or secrets in chat"},
		},
		{
			name:   "expired",
			status: "expired",
			answer: `{}`,
			want:   []string{"status=expired", "erp.acme.com"},
		},
	}
	for _, tc := range cases {
		rec := decisionRecord{
			Kind:           DecisionKindSecureForm,
			Status:         tc.status,
			View:           rawView,
			Answer:         []byte(tc.answer),
			AlterEgoTaskID: tc.alterEgo,
		}
		text, err := decisionNoticeText("decision_sf_1", rec)
		if err != nil {
			t.Fatalf("%s: err=%v", tc.name, err)
		}
		for _, needle := range tc.want {
			if !strings.Contains(text, needle) {
				t.Errorf("%s: notice %q missing %q", tc.name, text, needle)
			}
		}
		if tc.alterEgo.Valid && strings.HasPrefix(text, "Human interaction") {
			t.Errorf("%s: alter ego task notice should not prefix Human interaction: %q", tc.name, text)
		}
	}
}
