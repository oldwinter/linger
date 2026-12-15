package permission

import "testing"

func TestIsProtectedWorkspacePath(t *testing.T) {
	protected := []string{
		".git/config",
		".Git/hooks/pre-commit",
		".GIT/HEAD",
		`.Git\hooks\pre-commit`,
		"sub/.git/config",
		".github/workflows/ci.yml",
		".GitHub/CODEOWNERS",
		".agents/hooks.json",
		".Agents/hooks.json",
		".claude/settings.json",
		".Claude/settings.local.json",
		".codex/config.toml",
		".Codex/rules.star",
		".gemini/settings.json",
		".cursor/mcp.json",
		".pi/config.json",
		".teamhub/state.json",
		".lingerx/config.json",
		".ssh/authorized_keys",
		".gnupg/secring.gpg",
		".aws/credentials",
		".kube/config",
		".docker/config.json",
		".azure/accessTokens.json",
		".config/gh/hosts.yml",
		".netrc",
		".env",
		".ENV",
		".env.local",
		".ENV.production",
		"services/api/.env.secret",
		".envrc",
		".mcp.json",
		".MCP.json",
		".npmrc",
		".gitconfig",
		".gitmodules",
		".husky/pre-commit",
		".vscode/tasks.json",
		".bashrc",
		".bash_profile",
		".zshrc",
		".zshenv",
		".profile",
		"agent",
		"agent/package.json",
		"Agent/package.json",
		"./agent/pyproject.toml",
		`agent\node_modules\foo`,
		".git/../escape.txt",
		"foo/../.git/config",
		".git./hooks/pre-commit",
		".mcp.json ",
		"notes/a\x00b",
	}
	for _, rel := range protected {
		if !IsProtectedWorkspacePath(rel) {
			t.Errorf("IsProtectedWorkspacePath(%q) = false, want true", rel)
		}
	}

	ordinary := []string{
		"",
		".",
		"README.md",
		"src/main.go",
		"apps/node-services/src/agent/runner.ts",
		"docs/agent-guide.md",
		"notes/report.md",
		"reports/weekly/report.md",
		".gitignore",
		".prettierrc",
		"my-env-file.txt",
		"src/dotenv.ts",
	}
	for _, rel := range ordinary {
		if IsProtectedWorkspacePath(rel) {
			t.Errorf("IsProtectedWorkspacePath(%q) = true, want false", rel)
		}
	}
}
