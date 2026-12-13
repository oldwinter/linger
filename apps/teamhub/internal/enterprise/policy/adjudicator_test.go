package policy

import (
	"errors"
	"testing"

	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

func TestEgressAllowlistMatcherAndNetaddrBridge(t *testing.T) {
	org := OrgSecurityPolicy{
		Version:              "v1",
		NetworkMode:          NetworkModeLANAllowlist,
		AllowedEgressDomains: []string{"*.corp.local", "idp.internal.example", "192.168.10.0/24", "10.20.1.5", "fd00:1234::/48"},
		PrivacyMinMode:       PrivacyModeStandard,
		MCPPolicyMode:        MCPPolicyModeUnrestricted,
		ModelSourcePolicy:    ModelSourceAny,
	}
	eff := MergeEffectivePolicy(org, DefaultPersonalSecurityPolicy())

	allowedTargets := []string{
		"127.0.0.1",
		"::1",
		"localhost",
		"macstudio.corp.local",
		"a.b.corp.local",
		"idp.internal.example",
		"192.168.10.50",
		"10.20.1.5",
		"fd00:1234::99",
	}
	for _, target := range allowedTargets {
		dec := EvaluateEgressTarget(eff, target)
		if !dec.Allowed {
			t.Errorf("EvaluateEgressTarget(%q) = denied (%s), want allowed", target, dec.Reason)
		}
	}

	blockedTargets := []string{
		"corp.local",               // apex does not match *.corp.local
		"evilcorp.local",           // suffix spoofing
		"api.openai.com",           // unallowlisted public domain
		"8.8.8.8",                  // public IP
		"192.168.99.99",            // private IP outside 192.168.10.0/24
		"169.254.169.254",          // cloud IMDS
		"fe80::1",                  // IPv6 link-local
		"metadata.google.internal", // cloud metadata hostname
	}
	for _, target := range blockedTargets {
		dec := EvaluateEgressTarget(eff, target)
		if dec.Allowed {
			t.Errorf("EvaluateEgressTarget(%q) = allowed (%s), want denied", target, dec.Reason)
		}
	}

	// Verify ToNetaddrPolicy produces a matching secguard-go/netaddr policy.
	netPolicy, err := ToNetaddrPolicy(eff)
	if err != nil {
		t.Fatalf("ToNetaddrPolicy: %v", err)
	}
	if err := netPolicy.CheckHost("macstudio.corp.local"); err != nil {
		t.Errorf("netaddr CheckHost(macstudio.corp.local) = %v, want nil", err)
	}
	if err := netPolicy.CheckHost("192.168.10.50"); err != nil {
		t.Errorf("netaddr CheckHost(192.168.10.50) = %v, want nil", err)
	}
	if err := netPolicy.CheckHost("169.254.169.254"); !errors.Is(err, netaddr.ErrDisallowedIP) {
		t.Errorf("netaddr CheckHost(169.254.169.254) = %v, want ErrDisallowedIP", err)
	}
	if err := netPolicy.CheckHost("8.8.8.8"); !errors.Is(err, netaddr.ErrEnterpriseEgressBlocked) {
		t.Errorf("netaddr CheckHost(8.8.8.8) = %v, want ErrEnterpriseEgressBlocked", err)
	}
}

func TestParseAllowlistEntryRejectsUnsafeInputs(t *testing.T) {
	badEntries := []string{
		"",
		"*",
		"*.local",
		"a.*.corp.local",
		"8.8.8.8",
		"8.8.8.0/24",
		"0.0.0.0/0",
		"169.254.169.254",
		"169.254.0.0/16",
		"fe80::1",
		"fe80::/10",
		"metadata.google.internal",
		"100.100.100.200",
		"fd00:ec2::254",
	}
	for _, raw := range badEntries {
		if _, err := ParseAllowlistEntry(raw); err == nil {
			t.Errorf("ParseAllowlistEntry(%q) succeeded, want error", raw)
		}
	}
}

func TestMCPAndModelSourceAdjudicators(t *testing.T) {
	// MCP disabled.
	disabledEff := MergeEffectivePolicy(StrictAirgapOrgSecurityPolicy(), DefaultPersonalSecurityPolicy())
	if dec := EvaluateMCPServer(disabledEff, "corp-wiki"); dec.Allowed {
		t.Errorf("disabled MCP allowed corp-wiki: %+v", dec)
	}

	// MCP allowlist_only.
	allowlistOrg := DefaultOrgSecurityPolicy()
	allowlistOrg.MCPPolicyMode = MCPPolicyModeAllowlistOnly
	allowlistOrg.MCPAllowedServers = []string{"corp-wiki", "corp-git"}
	allowlistEff := MergeEffectivePolicy(allowlistOrg, DefaultPersonalSecurityPolicy())
	if dec := EvaluateMCPServer(allowlistEff, "CORP-WIKI"); !dec.Allowed {
		t.Errorf("allowlisted MCP server denied: %+v", dec)
	}
	if dec := EvaluateMCPServer(allowlistEff, "rogue-mcp"); dec.Allowed {
		t.Errorf("unallowlisted MCP server allowed: %+v", dec)
	}

	// Model source: pool_only blocks cloud and local, allows inference_pool.
	if dec := EvaluateModelSource(disabledEff, ModelSourceKindCloud); dec.Allowed {
		t.Errorf("pool_only allowed cloud: %+v", dec)
	}
	if dec := EvaluateModelSource(disabledEff, ModelSourceKindLocal); dec.Allowed {
		t.Errorf("pool_only allowed local: %+v", dec)
	}
	if dec := EvaluateModelSource(disabledEff, ModelSourceKindInferencePool); !dec.Allowed {
		t.Errorf("pool_only denied inference_pool: %+v", dec)
	}

	// Model source: local_and_pool_only blocks cloud, allows local and inference_pool.
	localAndPoolOrg := DefaultOrgSecurityPolicy()
	localAndPoolOrg.ModelSourcePolicy = ModelSourceLocalAndPoolOnly
	localAndPoolEff := MergeEffectivePolicy(localAndPoolOrg, DefaultPersonalSecurityPolicy())
	if dec := EvaluateModelSource(localAndPoolEff, ModelSourceKindCloud); dec.Allowed {
		t.Errorf("local_and_pool_only allowed cloud: %+v", dec)
	}
	if dec := EvaluateModelSource(localAndPoolEff, ModelSourceKindLocal); !dec.Allowed {
		t.Errorf("local_and_pool_only denied local: %+v", dec)
	}
	if dec := EvaluateModelSource(localAndPoolEff, ModelSourceKindInferencePool); !dec.Allowed {
		t.Errorf("local_and_pool_only denied inference_pool: %+v", dec)
	}

	// Strict airgap blocks cloud even when ModelSourcePolicy is configured as any.
	airgapAnyOrg := DefaultOrgSecurityPolicy()
	airgapAnyOrg.NetworkMode = NetworkModeStrictAirgap
	airgapAnyOrg.ModelSourcePolicy = ModelSourceAny
	airgapAnyEff := MergeEffectivePolicy(airgapAnyOrg, DefaultPersonalSecurityPolicy())
	if dec := EvaluateModelSource(airgapAnyEff, ModelSourceKindCloud); dec.Allowed {
		t.Errorf("strict_airgap allowed cloud model: %+v", dec)
	}
	if dec := EvaluateCapability(airgapAnyEff, CapabilityWebSearch); dec.Allowed {
		t.Errorf("strict_airgap allowed web search: %+v", dec)
	}
	if dec := EvaluateCapability(airgapAnyEff, CapabilityCloudOverride); dec.Allowed {
		t.Errorf("strict_airgap allowed cloud override: %+v", dec)
	}
}
