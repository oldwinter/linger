package autoreview

import "testing"

func TestClassifyShellDispatchOptions(t *testing.T) {
	for _, cmd := range []string{
		"tar --checkpoint-action=exec=fixture", "bash -c true", "sed '1e' file",
		"go run .", "go test -exec fixture", "npm --config.script-shell=fixture",
		"ssh -o ProxyCommand=fixture host", "curl -K config",
	} {
		c := ClassifyAction(EvalRequest{Tool: "Bash", Command: cmd})
		if c.RiskTier != RiskHigh || c.DefaultDecision != DecisionAsk {
			t.Errorf("%q: got %+v, want high risk and review", cmd, c)
		}
	}
}

func TestClassifyShellIrreversibleBoundaries(t *testing.T) {
	for _, tc := range []struct {
		command  string
		boundary IrreversibleBoundary
	}{
		{"teamhub --json apps execute --toolSlug OUTLOOK_SEND_MAIL", BoundaryOutboundSend},
		{"echo hi && teamhub apps execute --toolSlug=OUTLOOK_SEND_MAIL;true", BoundaryOutboundSend},
		{"teamhub gdrive delete", BoundaryDestructiveDelete},
		{"teamhub gmail delete", BoundaryDestructiveDelete},
		{"teamhub outlook delete", BoundaryDestructiveDelete},
		{"security find-generic-password", BoundarySecurityPolicyMutation},
		{"defaults write", BoundarySecurityPolicyMutation},
		{"sqlite3 /fixture/TCC.db", BoundarySecurityPolicyMutation},
		{"launchctl bootstrap", BoundarySecurityPolicyMutation},
		{"cat /Users/fixture/Library/Keychains/fixture.keychain-db", BoundarySecurityPolicyMutation},
	} {
		c := ClassifyAction(EvalRequest{Tool: "Bash", Command: tc.command})
		if c.RiskTier != RiskIrreversible || c.IrreversibleBoundary != tc.boundary || c.DefaultDecision != DecisionAsk {
			t.Errorf("%q: got %+v, want irreversible %s and review", tc.command, c, tc.boundary)
		}
	}
}
