package sandbox

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestBuildPassportEnforcedAndNeverFakeGreen(t *testing.T) {
	t.Run("available_backend_without_policy_is_unverified", func(t *testing.T) {
		got := BuildPassport(Capabilities{Available: true, Backend: BackendSeatbelt}, nil, false, nil)
		if got.Enforced || got.DegradedReason != "enforcement_unverified" {
			t.Fatalf("probe alone cannot establish sandbox enforcement: %+v", got)
		}
	})

	t.Run("seatbelt_available_reports_enforced", func(t *testing.T) {
		got := BuildPassport(
			Capabilities{Available: true, Backend: BackendSeatbelt},
			&Policy{AllowNetworkOutbound: true},
			false,
			[]string{"oldwinter/linger"},
		)
		if !got.Enforced || got.Backend != string(BackendSeatbelt) {
			t.Fatalf("expected enforced seatbelt passport, got %+v", got)
		}
		if got.DegradedReason != "" {
			t.Fatalf("enforced passport must omit degraded_reason, got %q", got.DegradedReason)
		}
		if got.NetworkMode != string(NetworkModeOutboundAllowed) {
			t.Fatalf("network_mode = %q, want outbound_allowed", got.NetworkMode)
		}
		if len(got.GitGatewayRepos) != 1 || got.GitGatewayRepos[0] != "oldwinter/linger" {
			t.Fatalf("git_gateway_repos = %v, want [oldwinter/linger]", got.GitGatewayRepos)
		}
	})

	t.Run("unavailable_or_backend_none_never_fake_green", func(t *testing.T) {
		cases := []Capabilities{
			{Available: false, Backend: BackendSeatbelt, DegradedReason: "/Users/alice/sandbox-exec: operation not permitted"},
			{Available: true, Backend: BackendNone, DegradedReason: "unsupported OS"},
			{Available: false, Backend: BackendLandlock, DegradedReason: "landlock ABI unsupported on kernel 5.4"},
		}
		for _, caps := range cases {
			got := BuildPassport(caps, nil, false, nil)
			if got.Enforced {
				t.Fatalf("caps %+v must never produce enforced=true: %+v", caps, got)
			}
			if got.DegradedReason == "" {
				t.Fatalf("un-enforced passport must carry sanitized degraded_reason: %+v", got)
			}
			raw, err := json.Marshal(got)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(raw), "/Users/") || strings.Contains(string(raw), "alice") {
				t.Fatalf("host path leaked into passport JSON: %s", raw)
			}
		}
	})

	t.Run("airgap_and_read_only_sweep_modes", func(t *testing.T) {
		got := BuildPassport(
			Capabilities{Available: true, Backend: BackendSeatbelt},
			&Policy{ReadOnlySweep: true, AllowNetworkOutbound: true},
			true,
			nil,
		)
		if !got.ReadOnlySweep || got.NetworkMode != string(NetworkModeAirgapBlocked) {
			t.Fatalf("unexpected sweep/airgap passport: %+v", got)
		}
		if len(got.WritableScopeLabels) != 1 || got.WritableScopeLabels[0] != "operation_temp" {
			t.Fatalf("sweep writable labels = %v, want [operation_temp]", got.WritableScopeLabels)
		}
	})
}

func TestSanitizePassportBlocksHostPathsAndInvalidRepos(t *testing.T) {
	dirty := Passport{
		Backend:        "seatbelt",
		Enforced:       true,
		NetworkMode:    "loopback_only",
		DegradedReason: "/Users/secretuser/bin",
		WritableScopeLabels: []string{
			"workspace",
			"/Users/secretuser/project",
			`C:\Users\secretuser`,
			"../escape",
			"operation_temp",
		},
		DeniedCategories: []string{
			"ssh_keys",
			"/Users/secretuser/.ssh",
			"host_keychain",
		},
		GitGatewayRepos: []string{
			"oldwinter/linger",
			"../evil/repo",
			"simplexai-labs/*",
			"owner/repo/extra",
			"/Users/secretuser/repo",
			"bad repo/name",
		},
	}

	got := SanitizePassport(dirty)
	raw, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	encoded := string(raw)
	for _, canary := range []string{"secretuser", "/Users/", `C:\`, "../", "*"} {
		if strings.Contains(encoded, canary) {
			t.Fatalf("canary %q leaked into sanitized passport: %s", canary, encoded)
		}
	}
	if len(got.WritableScopeLabels) != 2 || got.WritableScopeLabels[0] != "workspace" || got.WritableScopeLabels[1] != "operation_temp" {
		t.Fatalf("unexpected writable labels: %v", got.WritableScopeLabels)
	}
	if len(got.GitGatewayRepos) != 1 || got.GitGatewayRepos[0] != "oldwinter/linger" {
		t.Fatalf("unexpected git_gateway_repos: %v", got.GitGatewayRepos)
	}
}

func TestSanitizePassportSymbolsMatchSchema(t *testing.T) {
	got := SanitizePassport(Passport{
		WritableScopeLabels: []string{"valid_label", "has-dash", "9bad", "UPPER", "also.valid"},
		DeniedCategories:    []string{"safe_category", "bad-value"},
	})
	if len(got.WritableScopeLabels) != 1 || got.WritableScopeLabels[0] != "valid_label" {
		t.Fatalf("sanitized writable symbols = %v, want only schema-safe symbol", got.WritableScopeLabels)
	}
	if len(got.DeniedCategories) != 1 || got.DeniedCategories[0] != "safe_category" {
		t.Fatalf("sanitized denied symbols = %v, want only schema-safe symbol", got.DeniedCategories)
	}
}
