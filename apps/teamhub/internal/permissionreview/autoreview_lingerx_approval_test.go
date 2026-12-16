package permissionreview

import (
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestRememberedApprovalRequiresLiteralSafeArguments1512(t *testing.T) {
	t.Parallel()
	svc := Service{Cards: stubAutonomyCards{summary: typedcard.CategoryAutonomySummary{CleanApprovalStreak: 5, AutoAllowed: true}}}
	check := func(t *testing.T, input ReviewInput, wantRisk string) {
		t.Helper()
		input.AutoReview = &AutoReviewHint{Decision: "allow", RiskTier: "low", CanRemember: true}
		view, auto := svc.buildActionAutonomy(t.Context(), input, authority{tenantID: "tenant", sponsorActorID: "sponsor"})
		if auto || view.CanRemember || view.SuggestAutoAllow || view.RiskTier != wantRisk {
			t.Errorf("expected %s with approval disabled, got auto=%v view=%+v", wantRisk, auto, view)
		}
	}
	for _, cmd := range []string{
		"go test -e'x'ec=sh .", `go test -tool"exec"=sh .`, "go vet -vet'tool'=sh .",
		"npm test --script-'shell'=sh", "pnpm test --con'fig'.script-shell=sh", "npm test --onload-'script'=./evil.js",
		"make test --'file'=evil.mk", "git status --'exec-path'=.", "pytest -'c' evil.ini",
		"ls .e'n'v", "git status .g'i't/hooks/pre-commit",
		"pytest -vc evil.ini", "pytest -qp evil_plugin",
		"pnpm test --pnpmfile=local.cjs", "pnpm test --extra-bin-paths=bin",
		"npm test -- --resolver=./evil.js", "npm test -- --testEnvironment=local", "npm test -- --testRunner=local",
		"npm test -- --reporters local", "pnpm test -- --environment local", "yarn test --reporter=local",
		"go test -cpuprofile=Makefile .", "go test -coverprofile=evil.go .",
		"git branch -f main HEAD~5", "git branch --delete --force main",
	} {
		t.Run(cmd, func(t *testing.T) {
			check(t, ReviewInput{Action: Action{Surface: "shell", Command: cmd}}, "high")
		})
	}
	for _, file := range []string{
		".mcp.json", ".claude/settings.json", ".codex/config.toml", ".cursor/mcp.json", ".vscode/tasks.json",
		".husky/pre-commit", ".github/workflows/ci.yml", ".docker/config.json.", `nested\.GITHUB.\workflows\ci.yml`,
	} {
		t.Run(file, func(t *testing.T) {
			check(t, ReviewInput{Action: Action{Surface: "file_edit", Input: file}}, "irreversible")
			check(t, ReviewInput{Action: Action{Surface: "file_edit"}, Evidence: Evidence{Patch: "*** Move to: " + file}}, "irreversible")
		})
	}
	for _, cmd := range []string{"git branch", "git branch --show-current", "git branch -a -vv", "pytest -qv", "go test -race ./...", "npm test -- --runInBand"} {
		view, auto := svc.buildActionAutonomy(t.Context(), ReviewInput{Action: Action{Surface: "shell", Command: cmd}}, authority{})
		if !view.CanRemember || !auto {
			t.Errorf("safe invocation %q no longer eligible: %+v", cmd, view)
		}
	}
}
