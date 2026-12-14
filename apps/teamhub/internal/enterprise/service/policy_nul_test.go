package service

import (
	"testing"
)

func TestValidateSecurityPolicyNoNULBytes(t *testing.T) {
	t.Parallel()

	clean := SecurityPolicy{
		AllowedModelProviders: []string{"openai"},
		AllowedEgressCIDRs:    []string{"10.0.0.0/8"},
		AllowedMCPServers:     []string{"github"},
		LockedFields:          []string{"privacy_mode"},
		CustomRules: map[string]any{
			"privacy_org_regex_rules": []any{
				map[string]any{"id": "r1", "name": "Corp", "pattern": `ACME-\d{4}`, "category": "CORP_ID"},
			},
		},
	}
	if err := validateSecurityPolicyNoNULBytes(clean); err != nil {
		t.Fatalf("clean policy rejected: %v", err)
	}

	badNested := clean
	badNested.CustomRules = map[string]any{
		"nested": map[string]any{
			"note": "bad\x00value",
		},
	}
	if err := validateSecurityPolicyNoNULBytes(badNested); err == nil {
		t.Fatal("expected error for nested NUL string in custom_rules")
	}

	badKey := clean
	badKey.CustomRules = map[string]any{"bad\x00key": "ok"}
	if err := validateSecurityPolicyNoNULBytes(badKey); err == nil {
		t.Fatal("expected error for NUL key in custom_rules")
	}

	badProvider := clean
	badProvider.AllowedModelProviders = []string{"open\x00ai"}
	if err := validateSecurityPolicyNoNULBytes(badProvider); err == nil {
		t.Fatal("expected error for NUL in allowed_model_providers")
	}
}
