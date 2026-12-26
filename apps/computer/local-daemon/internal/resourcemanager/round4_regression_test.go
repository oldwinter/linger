package resourcemanager

import (
	"strings"
	"testing"
	"time"
)

func TestCommandSummaryRound4InterpreterSlotAndNodePrintRedaction(t *testing.T) {
	t.Parallel()
	svc := NewService(Dependencies{StateDirectory: t.TempDir(), DaemonPID: 500})

	cases := []struct {
		name        string
		proc        rawOSProcess
		mustNotLeak []string
		mustContain string
	}{
		{
			name: "node -p inline expression",
			proc: rawOSProcess{
				Name: "node",
				Args: []string{"node", "-p", `JSON.stringify("DEMO_VALUE")`},
			},
			mustNotLeak: []string{"DEMO_VALUE", "JSON.stringify"},
			mustContain: "node -p [REDACTED_SCRIPT]",
		},
		{
			name: "node --print inline expression",
			proc: rawOSProcess{
				Name: "node",
				Args: []string{"/usr/local/bin/node", "--print", "process.env.DEMO_VALUE", "EXTRA_DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE", "process.env", "EXTRA_DEMO_VALUE"},
			mustContain: "node --print [REDACTED_SCRIPT]",
		},
		{
			name: "node --print= attached inline expression",
			proc: rawOSProcess{
				Name: "node",
				Args: []string{"node", "--print=process.env.DEMO_VALUE", "TRAILING_DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE", "TRAILING_DEMO_VALUE"},
			mustContain: "node --print=[REDACTED_SCRIPT]",
		},
		{
			name: "node --eval= attached inline expression",
			proc: rawOSProcess{
				Name: "node",
				Args: []string{"node", "--eval=console.log('DEMO_VALUE')"},
			},
			mustNotLeak: []string{"DEMO_VALUE", "console.log"},
			mustContain: "node --eval=[REDACTED_SCRIPT]",
		},
		{
			name: "node -pe combined short flag",
			proc: rawOSProcess{
				Name: "node",
				Args: []string{"node", "-pe", "DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE"},
			mustContain: "node -pe [REDACTED_SCRIPT]",
		},
		{
			name: "node -ep combined short flag",
			proc: rawOSProcess{
				Name: "node",
				Args: []string{"node", "-ep", "DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE"},
			mustContain: "node -ep [REDACTED_SCRIPT]",
		},
		{
			name: "bun --print and deno eval",
			proc: rawOSProcess{
				Name: "bun",
				Args: []string{"bun", "--print", "DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE"},
			mustContain: "bun --print [REDACTED_SCRIPT]",
		},
		{
			name: "deno eval subcommand",
			proc: rawOSProcess{
				Name: "deno",
				Args: []string{"deno", "eval", `console.log("DEMO_VALUE")`},
			},
			mustNotLeak: []string{"DEMO_VALUE", "console.log"},
			mustContain: "deno eval [REDACTED_SCRIPT]",
		},
		{
			name: "ordinary arg named node must not disable curl sensitive flag redaction",
			proc: rawOSProcess{
				Name: "curl",
				Args: []string{"curl", "-o", "node", "-u", "alice:DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE", "alice:DEMO_VALUE"},
			mustContain: "curl -o node -u [REDACTED]",
		},
		{
			name: "ordinary arg named bash must not disable generic -p redaction",
			proc: rawOSProcess{
				Name: "curl",
				Args: []string{"curl", "-o", "bash", "-p", "DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE"},
			mustContain: "curl -o bash -p [REDACTED]",
		},
		{
			name: "env wrapper redacts sensitive assignment and preserves bash -p -c",
			proc: rawOSProcess{
				Name: "env",
				Args: []string{"/usr/bin/env", "SECRET_KEY=DEMO_VALUE", "bash", "-p", "-c", "echo DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE", "echo"},
			mustContain: "env SECRET_KEY=[REDACTED] bash -p -c [REDACTED_SCRIPT]",
		},
		{
			name: "env -i -u wrapper before node -p",
			proc: rawOSProcess{
				Name: "env",
				Args: []string{"env", "-i", "-u", "DEMO_VALUE", "node", "-p", "DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE"},
			mustContain: "env -i -u [REDACTED] node -p [REDACTED_SCRIPT]",
		},
		{
			name: "env -S split argv before node -p",
			proc: rawOSProcess{
				Name: "env",
				Args: []string{"env", "-S", "node", "-p", "DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE"},
			mustContain: "env -S node -p [REDACTED_SCRIPT]",
		},
		{
			name: "env -S combined string redacts entire value",
			proc: rawOSProcess{
				Name: "env",
				Args: []string{"env", "-S", "SECRET_KEY=DEMO_VALUE node -p DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE", "SECRET_KEY"},
			mustContain: "env -S [REDACTED_SCRIPT]",
		},
		{
			name: "timeout wrapper skips duration operand and resolves node",
			proc: rawOSProcess{
				Name: "timeout",
				Args: []string{"timeout", "30s", "node", "--print", "DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE"},
			mustContain: "timeout 30s node --print [REDACTED_SCRIPT]",
		},
		{
			name: "time -p wrapper does not consume wrapped shell token",
			proc: rawOSProcess{
				Name: "time",
				Args: []string{"time", "-p", "bash", "-c", "echo DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE"},
			mustContain: "time -p bash -c [REDACTED_SCRIPT]",
		},
		{
			name: "chained wrappers nohup nice python3 -u -c",
			proc: rawOSProcess{
				Name: "nohup",
				Args: []string{"nohup", "nice", "-n", "10", "python3", "-u", "-c", `print("DEMO_VALUE")`},
			},
			mustNotLeak: []string{"DEMO_VALUE", "print"},
			mustContain: "nohup nice -n 10 python3 -u",
		},
		{
			name: "ruby perl php osascript inline flags",
			proc: rawOSProcess{
				Name: "php",
				Args: []string{"php", "-r", `echo "DEMO_VALUE";`},
			},
			mustNotLeak: []string{"DEMO_VALUE", "echo"},
			mustContain: "php -r [REDACTED_SCRIPT]",
		},
		{
			name: "perl -pe inline script",
			proc: rawOSProcess{
				Name: "perl",
				Args: []string{"perl", "-pe", `s/x/DEMO_VALUE/g`},
			},
			mustNotLeak: []string{"DEMO_VALUE"},
			mustContain: "perl -pe [REDACTED_SCRIPT]",
		},
		{
			name: "osascript -e inline script",
			proc: rawOSProcess{
				Name: "osascript",
				Args: []string{"osascript", "-e", `return "DEMO_VALUE"`},
			},
			mustNotLeak: []string{"DEMO_VALUE"},
			mustContain: "osascript -e [REDACTED_SCRIPT]",
		},
		{
			name: "pwsh -Command multi-token script",
			proc: rawOSProcess{
				Name: "pwsh",
				Args: []string{"pwsh", "-Command", "Write-Output", "DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE", "Write-Output"},
			mustContain: "pwsh -Command [REDACTED_SCRIPT]",
		},
		{
			name: "pwsh -ec encoded command",
			proc: rawOSProcess{
				Name: "pwsh",
				Args: []string{"pwsh", "-ec", "DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE"},
			mustContain: "pwsh -ec [REDACTED_SCRIPT]",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := svc.sanitizeCommandSummary(tc.proc)
			for _, secret := range tc.mustNotLeak {
				if strings.Contains(got, secret) {
					t.Fatalf("summary %q leaked %q", got, secret)
				}
			}
			if !strings.Contains(got, tc.mustContain) {
				t.Fatalf("summary = %q, want substring %q", got, tc.mustContain)
			}
		})
	}

	// Verify collector_tree.go:110 never leaks node -p or curl -o node -u in ProcessNode.CommandSummary.
	now := time.Unix(1_700_020_000, 0)
	attributed := map[int]*attributedProcess{
		901: {
			raw: rawOSProcess{
				PID:         901,
				PPID:        500,
				StartTimeNS: now.Add(-5 * time.Second).UnixNano(),
				Name:        "node",
				Args:        []string{"node", "-p", `JSON.stringify("DEMO_VALUE")`},
			},
			category: CategoryActiveTasks,
		},
		902: {
			raw: rawOSProcess{
				PID:         902,
				PPID:        500,
				StartTimeNS: now.Add(-5 * time.Second).UnixNano(),
				Name:        "curl",
				Args:        []string{"curl", "-o", "node", "-u", "alice:DEMO_VALUE"},
			},
			category: CategoryActiveTasks,
		},
	}
	_, flat := svc.buildProcessTree(attributed, map[int]float64{}, now)
	for _, pid := range []int{901, 902} {
		node := flat[pid]
		if node == nil {
			t.Fatalf("missing node %d", pid)
		}
		if strings.Contains(node.CommandSummary, "DEMO_VALUE") {
			t.Fatalf("node %d CommandSummary leaked secret: %q", pid, node.CommandSummary)
		}
	}
}
