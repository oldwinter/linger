package computercli

import (
	"context"
	"strings"
	"testing"
)

func TestRuntimeCheckSignInStepFollowsThePlatform(t *testing.T) {
	for _, goos := range []string{"linux", "windows"} {
		t.Run(goos, func(t *testing.T) {
			f := newFixture(t)
			f.deps.goos = goos
			f.deps.checkRuntime = func(_ context.Context, runtimeType string, _ runtimeRequest) (runtimeCheck, error) {
				return runtimeCheck{diagnostic: runtimeDiagnostic{
					Type: runtimeType, Status: "authentication_required", Available: true, Version: "0.171.0",
				}}, nil
			}
			f.run("runtime", "check", "codex")
			out := f.stdout.String()
			if goos == "windows" {
				contains(t, out, commandName(f.deps.environment)+" runtime login codex")
				return
			}
			contains(t, out, "Run codex login")
			if strings.Contains(out, "runtime login") {
				t.Fatalf("native step expected, got %q", out)
			}
		})
	}
}
