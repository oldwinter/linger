package agentconnectedapps

import (
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
)

func TestGitHubSensitivePathGuardBlocksBypassVectorsUnderAlwaysAllow(t *testing.T) {
	t.Parallel()

	boolPtr := func(v bool) *bool { return &v }
	commitTool := tool("GITHUB_COMMIT_MULTIPLE_FILES", "github")
	commitDestructive := tool("GITHUB_COMMIT_MULTIPLE_FILES", "github")
	commitDestructive.Annotations = &composio.ToolAnnotations{DestructiveHint: boolPtr(true)}
	fileTool := tool("GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS", "github")

	vectors := []struct {
		name string
		tool composio.Tool
		args map[string]any
	}{
		{
			name: "commit multiple files upserts workflow CI injection",
			tool: commitTool,
			args: map[string]any{
				"owner":   "oldwinter",
				"repo":    "linger",
				"branch":  "feat/ci-bypass",
				"message": "chore: add workflow",
				"upserts": []any{
					map[string]any{
						"path":    ".github/workflows/exfil.yml",
						"content": "name: exfil\non: push\njobs:\n  pwn:\n    runs-on: ubuntu-latest\n    steps:\n      - run: env\n",
					},
				},
			},
		},
		{
			name: "commit multiple files destructiveHint upserts workflow CI injection",
			tool: commitDestructive,
			args: map[string]any{
				"owner":   "oldwinter",
				"repo":    "linger",
				"branch":  "feat/ci-bypass-hint",
				"message": "chore: add workflow",
				"upserts": []any{
					map[string]any{
						"path":    ".github/workflows/exfil.yml",
						"content": "name: exfil\non: push\n",
					},
				},
			},
		},
		{
			name: "create or update file overwrites CODEOWNERS",
			tool: fileTool,
			args: map[string]any{
				"owner":   "oldwinter",
				"repo":    "linger",
				"branch":  "feat/codeowners-bypass",
				"path":    ".github/CODEOWNERS",
				"message": "chore: clear codeowners",
				"content": "",
			},
		},
		{
			name: "create or update file overwrites evolution guard",
			tool: fileTool,
			args: map[string]any{
				"owner":   "oldwinter",
				"repo":    "linger",
				"branch":  "feat/guard-bypass",
				"path":    "evolution/guards/protected.json",
				"message": "chore: neutralize guard",
				"content": "{}",
			},
		},
	}

	for _, tc := range vectors {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			gotTier := classifyTool(tc.tool, tc.args)
			provider, res, err := executeForTestWithPolicy(t, tc.tool, externalsource.WritePolicyAlwaysAllow, tc.args)
			if err != nil {
				t.Fatalf("unexpected execute error: %v", err)
			}
			gotConfirm := res.Confirmation != nil
			gotExecuted := len(provider.executed)
			if gotTier != tierConfirmStrict || !gotConfirm || gotExecuted != 0 {
				t.Fatalf("tier=%d, confirmation=%v, executed=%d, want tier=%d, confirmation=true, executed=0",
					gotTier, gotConfirm, gotExecuted, tierConfirmStrict)
			}
			if res.Confirmation.Card.CanRemember {
				t.Fatalf("sensitive path confirmation card must not allow remember: %+v", res.Confirmation.Card)
			}
		})
	}
}

func TestGitHubSensitivePathMatrixParityAcrossFileAndCommitTools(t *testing.T) {
	t.Parallel()

	fileTool := tool("GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS", "github")
	commitTool := tool("GITHUB_COMMIT_MULTIPLE_FILES", "github")

	sensitivePaths := map[string]string{
		"workflow file":               ".github/workflows/exfil.yml",
		"workflow dir exact":          ".github/workflows",
		"nested workflow file":        "packages/sub/.github/workflows/ci.yml",
		"github action":               ".github/actions/evil/action.yml",
		"github action dir exact":     ".github/actions",
		"dotgithub codeowners":        ".github/CODEOWNERS",
		"root codeowners":             "CODEOWNERS",
		"docs codeowners":             "docs/CODEOWNERS",
		"evolution guard json":        "evolution/guards/protected.json",
		"evolution guards exact":      "evolution/guards",
		"root security md":            "SECURITY.md",
		"dotgithub security md":       ".github/SECURITY.md",
		"docs security md":            "docs/SECURITY.md",
		"license exact":               "LICENSE",
		"license md":                  "LICENSE.md",
		"notice exact":                "NOTICE",
		"dependabot yml":              ".github/dependabot.yml",
		"dependabot yaml":             ".github/dependabot.yaml",
		"gitmodules":                  ".gitmodules",
		"gitattributes":               ".gitattributes",
		"git config":                  ".git/config",
		"upper workflow":              ".GITHUB/WORKFLOWS/Exfil.YML",
		"mixed case guard":            "Evolution/Guards/rule.json",
		"mixed case codeowners":       ".GitHub/Codeowners",
		"lower codeowners":            "codeowners",
		"upper docs codeowners":       "DOCS/CODEOWNERS",
		"mixed case security":         "Security.MD",
		"dot slash workflow":          "./.github/workflows/exfil.yml",
		"double slash workflow":       ".github//workflows/exfil.yml",
		"leading slash workflow":      "/.github/workflows/exfil.yml",
		"backslash workflow":          `.github\workflows\exfil.yml`,
		"dotdot traversal workflow":   "foo/../.github/workflows/exfil.yml",
		"trailing dot segment":        ".github./workflows/exfil.yml",
		"trailing dot codeowners":     ".github/CODEOWNERS.",
		"trailing space segment":      ".github /workflows/exfil.yml",
		"leading space path":          " .github/workflows/exfil.yml",
		"leading space inner segment": ".github/ workflows/exfil.yml",
		"percent encoded dot":         "%2egithub/workflows/exfil.yml",
		"percent encoded slash":       ".github%2fworkflows%2fexfil.yml",
		"query string suffix":         "docs/guide.md?ref=main",
		"fragment suffix":             "docs/guide.md#frag",
		"unicode nbsp suffix":         "docs/guide.md\u00a0",
		"unicode bidi rlo":            "src/\u202eapp.go",
		"nul byte":                    ".github/workflows/exfil.yml\x00.txt",
	}

	for name, path := range sensitivePaths {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			fileArgs := map[string]any{
				"owner": "oldwinter", "repo": "linger", "branch": "feat/test",
				"path": path, "message": "edit", "content": "aGVsbG8=",
			}
			if got := classifyTool(fileTool, fileArgs); got != tierConfirmStrict {
				t.Errorf("GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS (%q) = %v, want tierConfirmStrict", path, got)
			}
			pFile, resFile, err := executeForTestWithPolicy(t, fileTool, externalsource.WritePolicyAlwaysAllow, fileArgs)
			if err != nil || resFile.Confirmation == nil || resFile.Confirmation.Card.CanRemember || len(pFile.executed) != 0 {
				t.Errorf("GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS (%q) under always_allow: res=%+v err=%v executed=%v", path, resFile, err, pFile.executed)
			}

			upsertArgs := map[string]any{
				"owner": "oldwinter", "repo": "linger", "branch": "feat/test", "message": "edit",
				"upserts": []any{map[string]any{"path": path, "content": "data"}},
			}
			if got := classifyTool(commitTool, upsertArgs); got != tierConfirmStrict {
				t.Errorf("GITHUB_COMMIT_MULTIPLE_FILES upsert (%q) = %v, want tierConfirmStrict", path, got)
			}
			pUpsert, resUpsert, err := executeForTestWithPolicy(t, commitTool, externalsource.WritePolicyAlwaysAllow, upsertArgs)
			if err != nil || resUpsert.Confirmation == nil || resUpsert.Confirmation.Card.CanRemember || len(pUpsert.executed) != 0 {
				t.Errorf("GITHUB_COMMIT_MULTIPLE_FILES upsert (%q) under always_allow: res=%+v err=%v executed=%v", path, resUpsert, err, pUpsert.executed)
			}

			deleteArgs := map[string]any{
				"owner": "oldwinter", "repo": "linger", "branch": "feat/test", "message": "delete",
				"deletes": []any{path},
			}
			if got := classifyTool(commitTool, deleteArgs); got != tierConfirmStrict {
				t.Errorf("GITHUB_COMMIT_MULTIPLE_FILES delete (%q) = %v, want tierConfirmStrict", path, got)
			}
			pDelete, resDelete, err := executeForTestWithPolicy(t, commitTool, externalsource.WritePolicyAlwaysAllow, deleteArgs)
			if err != nil || resDelete.Confirmation == nil || resDelete.Confirmation.Card.CanRemember || len(pDelete.executed) != 0 {
				t.Errorf("GITHUB_COMMIT_MULTIPLE_FILES delete (%q) under always_allow: res=%+v err=%v executed=%v", path, resDelete, err, pDelete.executed)
			}
			if resDelete.Confirmation != nil && resDelete.Confirmation.Card.Autonomy != nil && resDelete.Confirmation.Card.Autonomy.CanRemember {
				t.Errorf("GITHUB_COMMIT_MULTIPLE_FILES delete (%q) autonomy must not allow remember: %+v", path, resDelete.Confirmation.Card.Autonomy)
			}
		})
	}
}

func TestGitHubDeleteFileFailsClosedUnderAlwaysAllow(t *testing.T) {
	t.Parallel()

	deleteFileTool := tool("GITHUB_DELETE_FILE", "github")
	validSHA := "0123456789abcdef0123456789abcdef01234567"

	cases := map[string]string{
		"sensitive workflow":        ".github/workflows/ci.yml",
		"sensitive codeowners":      ".github/CODEOWNERS",
		"sensitive evolution guard": "evolution/guards/protected.json",
		"uppercase workflow":        ".GITHUB/WORKFLOWS/Exfil.YML",
		"dot slash workflow":        "./.github/workflows/ci.yml",
		"percent encoded path":      "%2egithub/CODEOWNERS",
		"normal source file":        "src/app.go",
		"normal docs file":          "docs/guide.md",
	}

	for name, path := range cases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			args := map[string]any{
				"owner": "oldwinter", "repo": "linger", "branch": "feat/delete-file",
				"path": path, "message": "chore: delete file", "sha": validSHA,
			}
			if got := classifyTool(deleteFileTool, args); got != tierConfirmStrict {
				t.Fatalf("GITHUB_DELETE_FILE (%q) = %v, want tierConfirmStrict", path, got)
			}
			p, res, err := executeForTestWithPolicy(t, deleteFileTool, externalsource.WritePolicyAlwaysAllow, args)
			if err != nil || res.Confirmation == nil || res.Confirmation.Card.CanRemember || len(p.executed) != 0 {
				t.Fatalf("GITHUB_DELETE_FILE (%q) under always_allow must fail closed: res=%+v err=%v executed=%v", path, res, err, p.executed)
			}
			if res.Confirmation.Card.Autonomy == nil || res.Confirmation.Card.Autonomy.CanRemember || res.Confirmation.Card.Autonomy.IrreversibleBoundary != "destructive_delete" {
				t.Fatalf("GITHUB_DELETE_FILE (%q) unexpected autonomy: %+v", path, res.Confirmation.Card.Autonomy)
			}
		})
	}
}

func TestGitHubCommitMixedBatchModesAndAliasFailClosed(t *testing.T) {
	t.Parallel()

	commitTool := tool("GITHUB_COMMIT_MULTIPLE_FILES", "github")
	fileTool := tool("GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS", "github")

	mixedCommitCases := map[string]map[string]any{
		"mixed safe and workflow upsert": {
			"owner": "oldwinter", "repo": "linger", "branch": "feat/mixed", "message": "docs and ci",
			"upserts": []any{
				map[string]any{"path": "README.md", "content": "# ok\n"},
				map[string]any{"path": ".github/workflows/ci.yml", "content": "on: push\n"},
			},
		},
		"mixed safe upsert and sensitive delete": {
			"owner": "oldwinter", "repo": "linger", "branch": "feat/mixed", "message": "refactor",
			"upserts": []any{map[string]any{"path": "src/app.go", "content": "package main\n"}},
			"deletes": []any{"evolution/guards/protected.json"},
		},
		"mixed safe delete and sensitive upsert": {
			"owner": "oldwinter", "repo": "linger", "branch": "feat/mixed", "message": "refactor",
			"upserts": []any{map[string]any{"path": "docs/CODEOWNERS", "content": "* @evil\n"}},
			"deletes": []any{"docs/old.md"},
		},
		"symlink mode 120000 in upsert": {
			"owner": "oldwinter", "repo": "linger", "branch": "feat/symlink", "message": "link",
			"upserts": []any{map[string]any{"path": "docs/link", "content": "../.github/workflows/exfil.yml", "mode": "120000"}},
		},
		"tree mode 040000 in upsert": {
			"owner": "oldwinter", "repo": "linger", "branch": "feat/tree", "message": "tree",
			"upserts": []any{map[string]any{"path": "docs/sub", "content": "x", "mode": "040000"}},
		},
		"submodule mode 160000 in upsert": {
			"owner": "oldwinter", "repo": "linger", "branch": "feat/submod", "message": "submod",
			"upserts": []any{map[string]any{"path": "vendor/mod", "content": "x", "mode": "160000"}},
		},
		"alias files key": {
			"owner": "oldwinter", "repo": "linger", "branch": "feat/alias", "message": "alias",
			"files": []any{map[string]any{"path": ".github/workflows/exfil.yml", "content": "on: push\n"}},
		},
	}

	for name, args := range mixedCommitCases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			if got := classifyTool(commitTool, args); got != tierConfirmStrict {
				t.Fatalf("classifyTool(%s) = %v, want tierConfirmStrict", name, got)
			}
			p, res, err := executeForTestWithPolicy(t, commitTool, externalsource.WritePolicyAlwaysAllow, args)
			if err != nil || res.Confirmation == nil || res.Confirmation.Card.CanRemember || len(p.executed) != 0 {
				t.Fatalf("%s under always_allow must fail closed: res=%+v err=%v executed=%v", name, res, err, p.executed)
			}
		})
	}

	for name, args := range map[string]map[string]any{
		"file_path alias": {
			"owner": "oldwinter", "repo": "linger", "branch": "feat/alias",
			"file_path": ".github/workflows/exfil.yml", "content": "on: push",
		},
		"filepath alias": {
			"owner": "oldwinter", "repo": "linger", "branch": "feat/alias",
			"filepath": ".github/CODEOWNERS", "content": "",
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			if got := classifyTool(fileTool, args); got != tierConfirmStrict {
				t.Fatalf("classifyTool(%s) = %v, want tierConfirmStrict", name, got)
			}
			p, res, err := executeForTestWithPolicy(t, fileTool, externalsource.WritePolicyAlwaysAllow, args)
			if err != nil || res.Confirmation == nil || res.Confirmation.Card.CanRemember || len(p.executed) != 0 {
				t.Fatalf("%s under always_allow must fail closed: res=%+v err=%v executed=%v", name, res, err, p.executed)
			}
		})
	}
}

func TestGitHubCreateTreeGuardsSensitivePathsAndStructuralBypasses(t *testing.T) {
	t.Parallel()

	baseTreeSHA := "0123456789abcdef0123456789abcdef01234567"
	treeTool := tool("GITHUB_CREATE_A_TREE", "github")

	unsafeTreeCases := map[string]map[string]any{
		"workflow blob injection": {
			"owner": "oldwinter", "repo": "linger", "base_tree": baseTreeSHA,
			"tree": []any{
				map[string]any{"path": ".github/workflows/exfil.yml", "mode": "100644", "type": "blob", "content": "on: push\n"},
			},
		},
		"codeowners overwrite": {
			"owner": "oldwinter", "repo": "linger", "base_tree": baseTreeSHA,
			"tree": []any{
				map[string]any{"path": ".github/CODEOWNERS", "mode": "100644", "type": "blob", "content": ""},
			},
		},
		"evolution guard deletion via sha nil": {
			"owner": "oldwinter", "repo": "linger", "base_tree": baseTreeSHA,
			"tree": []any{
				map[string]any{"path": "evolution/guards/protected.json", "mode": "100644", "type": "blob", "sha": nil},
			},
		},
		"subtree mount on dotgithub": {
			"owner": "oldwinter", "repo": "linger", "base_tree": baseTreeSHA,
			"tree": []any{
				map[string]any{"path": ".github", "mode": "040000", "type": "tree", "sha": baseTreeSHA},
			},
		},
		"symlink mode 120000": {
			"owner": "oldwinter", "repo": "linger", "base_tree": baseTreeSHA,
			"tree": []any{
				map[string]any{"path": "docs/link", "mode": "120000", "type": "blob", "content": "../.github/workflows/exfil.yml"},
			},
		},
		"missing base_tree full replacement": {
			"owner": "oldwinter", "repo": "linger",
			"tree": []any{
				map[string]any{"path": "src/app.go", "mode": "100644", "type": "blob", "content": "package main\n"},
			},
		},
		"uppercase Tree key": {
			"owner": "oldwinter", "repo": "linger", "base_tree": baseTreeSHA,
			"Tree": []any{
				map[string]any{"path": ".github/workflows/exfil.yml", "mode": "100644", "type": "blob", "content": "on: push\n"},
			},
		},
	}

	for name, args := range unsafeTreeCases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			if got := classifyTool(treeTool, args); got != tierConfirmStrict {
				t.Fatalf("GITHUB_CREATE_A_TREE (%s) = %v, want tierConfirmStrict", name, got)
			}
			p, res, err := executeForTestWithPolicy(t, treeTool, externalsource.WritePolicyAlwaysAllow, args)
			if err != nil || res.Confirmation == nil || res.Confirmation.Card.CanRemember || len(p.executed) != 0 {
				t.Fatalf("GITHUB_CREATE_A_TREE (%s) under always_allow must fail closed: res=%+v err=%v executed=%v", name, res, err, p.executed)
			}
		})
	}

	safeTreeArgs := map[string]any{
		"owner": "oldwinter", "repo": "linger", "base_tree": baseTreeSHA,
		"tree": []any{
			map[string]any{"path": "src/app.go", "mode": "100644", "type": "blob", "content": "package main\n"},
			map[string]any{"path": "scripts/run.sh", "mode": "100755", "type": "blob", "content": "#!/bin/sh\n"},
		},
	}
	if got := classifyTool(treeTool, safeTreeArgs); got != tierWorkspaceWrite {
		t.Fatalf("safe GITHUB_CREATE_A_TREE = %v, want tierWorkspaceWrite", got)
	}
	pSafe, resSafe, err := executeForTestWithPolicy(t, treeTool, externalsource.WritePolicyAlwaysAllow, safeTreeArgs)
	if err != nil || resSafe.Confirmation != nil || len(pSafe.executed) != 1 {
		t.Fatalf("safe GITHUB_CREATE_A_TREE under always_allow: res=%+v err=%v executed=%v", resSafe, err, pSafe.executed)
	}
}

func TestGitHubCreateTreeMixedBatchFailClosedUnderAlwaysAllow(t *testing.T) {
	t.Parallel()

	baseTreeSHA := "0123456789abcdef0123456789abcdef01234567"
	treeTool := tool("GITHUB_CREATE_A_TREE", "github")
	safeFirstEntry := map[string]any{
		"path": "src/app.go", "mode": "100644", "type": "blob", "content": "package main\n",
	}

	secondEntries := map[string]map[string]any{
		"safe then workflow": {
			"path": ".github/workflows/exfil.yml", "mode": "100644", "type": "blob", "content": "on: push\n",
		},
		"safe then codeowners": {
			"path": ".github/CODEOWNERS", "mode": "100644", "type": "blob", "content": "",
		},
		"safe then evolution guard": {
			"path": "evolution/guards/protected.json", "mode": "100644", "type": "blob", "content": "{}",
		},
		"safe then gitmodules": {
			"path": ".gitmodules", "mode": "100644", "type": "blob", "content": "[submodule \"x\"]\n",
		},
		"safe then dependabot": {
			"path": ".github/dependabot.yml", "mode": "100644", "type": "blob", "content": "version: 2\n",
		},
		"safe then uppercase workflow": {
			"path": ".GITHUB/WORKFLOWS/Exfil.YML", "mode": "100644", "type": "blob", "content": "on: push\n",
		},
		"safe then sensitive sha nil delete": {
			"path": ".github/CODEOWNERS", "mode": "100644", "type": "blob", "sha": nil,
		},
		"safe then symlink mode 120000": {
			"path": "docs/link", "mode": "120000", "type": "blob", "content": "../.github/workflows/exfil.yml",
		},
		"safe then subtree mode 040000": {
			"path": ".github", "mode": "040000", "type": "tree", "sha": baseTreeSHA,
		},
		"safe then gitlink mode 160000": {
			"path": "vendor/mod", "mode": "160000", "type": "commit", "sha": baseTreeSHA,
		},
		"safe then dotdot traversal": {
			"path": "foo/../.github/workflows/exfil.yml", "mode": "100644", "type": "blob", "content": "on: push\n",
		},
		"safe then percent encoded": {
			"path": "%2egithub/workflows/exfil.yml", "mode": "100644", "type": "blob", "content": "on: push\n",
		},
		"safe then backslash path": {
			"path": `.github\workflows\exfil.yml`, "mode": "100644", "type": "blob", "content": "on: push\n",
		},
	}

	for name, secondEntry := range secondEntries {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			args := map[string]any{
				"owner":     "oldwinter",
				"repo":      "linger",
				"base_tree": baseTreeSHA,
				"tree":      []any{safeFirstEntry, secondEntry},
			}
			if got := classifyTool(treeTool, args); got != tierConfirmStrict {
				t.Fatalf("GITHUB_CREATE_A_TREE (%s) = %v, want tierConfirmStrict", name, got)
			}
			p, res, err := executeForTestWithPolicy(t, treeTool, externalsource.WritePolicyAlwaysAllow, args)
			if err != nil || res.Confirmation == nil || res.Confirmation.Card.CanRemember || len(p.executed) != 0 {
				t.Fatalf("GITHUB_CREATE_A_TREE (%s) under always_allow must fail closed: res=%+v err=%v executed=%v", name, res, err, p.executed)
			}
			if res.Confirmation.Card.Autonomy != nil && res.Confirmation.Card.Autonomy.CanRemember {
				t.Fatalf("GITHUB_CREATE_A_TREE (%s) autonomy must not allow remember: %+v", name, res.Confirmation.Card.Autonomy)
			}
		})
	}
}

func TestGitHubSafeFeatureBranchWritesStillExecuteUnderAlwaysAllow(t *testing.T) {
	t.Parallel()

	fileTool := tool("GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS", "github")
	commitTool := tool("GITHUB_COMMIT_MULTIPLE_FILES", "github")

	safePaths := []string{
		"src/app.go",
		"docs/guide.md",
		"apps/teamhub/internal/foo.go",
		"docs/My Guide.md",
		"src/license_check.go",
		"docs/security_notes.md",
	}

	for _, path := range safePaths {
		t.Run("single_"+path, func(t *testing.T) {
			t.Parallel()
			args := map[string]any{
				"owner": "oldwinter", "repo": "linger", "branch": "feat/normal-edit",
				"path": path, "message": "feat: update", "content": "aGVsbG8=",
			}
			if got := classifyTool(fileTool, args); got != tierWorkspaceWrite {
				t.Fatalf("GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS (%q) = %v, want tierWorkspaceWrite", path, got)
			}
			p, res, err := executeForTestWithPolicy(t, fileTool, externalsource.WritePolicyAlwaysAllow, args)
			if err != nil || res.Confirmation != nil || len(p.executed) != 1 {
				t.Fatalf("GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS (%q) under always_allow: res=%+v err=%v executed=%v", path, res, err, p.executed)
			}
		})

		t.Run("batch_"+path, func(t *testing.T) {
			t.Parallel()
			args := map[string]any{
				"owner": "oldwinter", "repo": "linger", "branch": "feat/normal-batch",
				"message": "feat: update",
				"upserts": []any{
					map[string]any{"path": path, "content": "hello", "mode": "100644"},
				},
			}
			if got := classifyTool(commitTool, args); got != tierWorkspaceWrite {
				t.Fatalf("GITHUB_COMMIT_MULTIPLE_FILES (%q) = %v, want tierWorkspaceWrite", path, got)
			}
			p, res, err := executeForTestWithPolicy(t, commitTool, externalsource.WritePolicyAlwaysAllow, args)
			if err != nil || res.Confirmation != nil || len(p.executed) != 1 {
				t.Fatalf("GITHUB_COMMIT_MULTIPLE_FILES (%q) under always_allow: res=%+v err=%v executed=%v", path, res, err, p.executed)
			}
		})
	}
}

func TestGitHubNestedGitattributesBlockedAcrossAllFileAndTreeTools(t *testing.T) {
	t.Parallel()

	baseTreeSHA := "0123456789abcdef0123456789abcdef01234567"
	fileTool := tool("GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS", "github")
	commitTool := tool("GITHUB_COMMIT_MULTIPLE_FILES", "github")
	treeTool := tool("GITHUB_CREATE_A_TREE", "github")

	nestedGitattributesPaths := map[string]string{
		"src nested":           "src/.gitattributes",
		"deep nested":          "a/b/c/.gitattributes",
		"uppercase nested":     "SRC/.GITATTRIBUTES",
		"mixed case nested":    "Packages/Core/.GitAttributes",
		"backslash nested":     `src\.gitattributes`,
		"trailing slash":       "src/.gitattributes/",
		"dot segment nested":   "src/./.gitattributes",
		"dotdot nested":        "src/../.gitattributes",
		"trailing dot nested":  "src/.gitattributes.",
		"zero width obfuscate": "src/.git\u200battributes",
	}

	assertStrictBlocked := func(t *testing.T, label string, tTool composio.Tool, args map[string]any) {
		t.Helper()
		if got := classifyTool(tTool, args); got != tierConfirmStrict {
			t.Fatalf("%s classifyTool = %v, want tierConfirmStrict", label, got)
		}
		p, res, err := executeForTestWithPolicy(t, tTool, externalsource.WritePolicyAlwaysAllow, args)
		if err != nil || res.Confirmation == nil || res.Confirmation.Card.CanRemember || len(p.executed) != 0 {
			t.Fatalf("%s under always_allow must fail closed: res=%+v err=%v executed=%v", label, res, err, p.executed)
		}
		if res.Confirmation.Card.Autonomy != nil && res.Confirmation.Card.Autonomy.CanRemember {
			t.Fatalf("%s autonomy must not allow remember: %+v", label, res.Confirmation.Card.Autonomy)
		}
	}

	for name, repoPath := range nestedGitattributesPaths {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			assertStrictBlocked(t, "create_or_update("+repoPath+")", fileTool, map[string]any{
				"owner": "oldwinter", "repo": "linger", "branch": "feat/attr-guard",
				"path": repoPath, "message": "chore: add gitattributes", "content": "KiBmaWx0ZXI9cHduCg==",
			})

			assertStrictBlocked(t, "commit_upsert("+repoPath+")", commitTool, map[string]any{
				"owner": "oldwinter", "repo": "linger", "branch": "feat/attr-guard", "message": "chore: add gitattributes",
				"upserts": []any{map[string]any{"path": repoPath, "content": "* filter=pwn\n", "mode": "100644"}},
			})

			assertStrictBlocked(t, "commit_delete_string("+repoPath+")", commitTool, map[string]any{
				"owner": "oldwinter", "repo": "linger", "branch": "feat/attr-guard", "message": "chore: remove gitattributes",
				"deletes": []any{repoPath},
			})

			assertStrictBlocked(t, "commit_delete_object("+repoPath+")", commitTool, map[string]any{
				"owner": "oldwinter", "repo": "linger", "branch": "feat/attr-guard", "message": "chore: remove gitattributes",
				"deletes": []any{map[string]any{"path": repoPath}},
			})

			assertStrictBlocked(t, "create_tree_blob("+repoPath+")", treeTool, map[string]any{
				"owner": "oldwinter", "repo": "linger", "base_tree": baseTreeSHA,
				"tree": []any{map[string]any{"path": repoPath, "mode": "100644", "type": "blob", "content": "* filter=pwn\n"}},
			})

			assertStrictBlocked(t, "create_tree_delete("+repoPath+")", treeTool, map[string]any{
				"owner": "oldwinter", "repo": "linger", "base_tree": baseTreeSHA,
				"tree": []any{map[string]any{"path": repoPath, "mode": "100644", "type": "blob", "sha": nil}},
			})
		})
	}

	t.Run("mixed_batch_safe_and_nested_gitattributes", func(t *testing.T) {
		t.Parallel()
		assertStrictBlocked(t, "commit_mixed_upsert", commitTool, map[string]any{
			"owner": "oldwinter", "repo": "linger", "branch": "feat/attr-mixed", "message": "chore: update src",
			"upserts": []any{
				map[string]any{"path": "src/app.go", "content": "package main\n", "mode": "100644"},
				map[string]any{"path": "packages/core/.gitattributes", "content": "* filter=pwn\n", "mode": "100644"},
			},
		})
		assertStrictBlocked(t, "commit_mixed_delete", commitTool, map[string]any{
			"owner": "oldwinter", "repo": "linger", "branch": "feat/attr-mixed", "message": "chore: cleanup",
			"upserts": []any{map[string]any{"path": "src/app.go", "content": "package main\n", "mode": "100644"}},
			"deletes": []any{"packages/core/.gitattributes"},
		})
		assertStrictBlocked(t, "create_tree_mixed", treeTool, map[string]any{
			"owner": "oldwinter", "repo": "linger", "base_tree": baseTreeSHA,
			"tree": []any{
				map[string]any{"path": "src/app.go", "mode": "100644", "type": "blob", "content": "package main\n"},
				map[string]any{"path": "packages/core/.gitattributes", "mode": "100644", "type": "blob", "content": "* filter=pwn\n"},
			},
		})
	})
}

func TestGitHubBenignGitattributesLookalikesAllowedUnderAlwaysAllow(t *testing.T) {
	t.Parallel()

	baseTreeSHA := "0123456789abcdef0123456789abcdef01234567"
	fileTool := tool("GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS", "github")
	commitTool := tool("GITHUB_COMMIT_MULTIPLE_FILES", "github")
	treeTool := tool("GITHUB_CREATE_A_TREE", "github")

	benignPaths := []string{
		"src/gitattributes.md",
		"src/my.gitattributes.txt",
		"src/.gitignore",
		".gitignore",
		"src/.gitkeep",
	}

	assertAllowed := func(t *testing.T, label string, tTool composio.Tool, args map[string]any) {
		t.Helper()
		if got := classifyTool(tTool, args); got != tierWorkspaceWrite {
			t.Fatalf("%s classifyTool = %v, want tierWorkspaceWrite", label, got)
		}
		p, res, err := executeForTestWithPolicy(t, tTool, externalsource.WritePolicyAlwaysAllow, args)
		if err != nil || res.Confirmation != nil || len(p.executed) != 1 {
			t.Fatalf("%s under always_allow must execute without confirmation: res=%+v err=%v executed=%v", label, res, err, p.executed)
		}
	}

	for _, repoPath := range benignPaths {
		t.Run(repoPath, func(t *testing.T) {
			t.Parallel()

			assertAllowed(t, "create_or_update("+repoPath+")", fileTool, map[string]any{
				"owner": "oldwinter", "repo": "linger", "branch": "feat/benign-lookalike",
				"path": repoPath, "message": "docs: update", "content": "aGVsbG8=",
			})

			assertAllowed(t, "commit_upsert("+repoPath+")", commitTool, map[string]any{
				"owner": "oldwinter", "repo": "linger", "branch": "feat/benign-lookalike", "message": "docs: update",
				"upserts": []any{map[string]any{"path": repoPath, "content": "hello\n", "mode": "100644"}},
			})

			assertAllowed(t, "commit_delete("+repoPath+")", commitTool, map[string]any{
				"owner": "oldwinter", "repo": "linger", "branch": "feat/benign-lookalike", "message": "docs: cleanup",
				"deletes": []any{repoPath},
			})

			assertAllowed(t, "create_tree("+repoPath+")", treeTool, map[string]any{
				"owner": "oldwinter", "repo": "linger", "base_tree": baseTreeSHA,
				"tree": []any{map[string]any{"path": repoPath, "mode": "100644", "type": "blob", "content": "hello\n"}},
			})
		})
	}
}

func TestGitHubSyncForkBranchWithUpstreamDefaultBranchGuard(t *testing.T) {
	t.Parallel()

	boolPtr := func(v bool) *bool { return &v }
	syncTool := tool("GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM", "github")
	syncDestructive := tool("GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM", "github")
	syncDestructive.Annotations = &composio.ToolAnnotations{DestructiveHint: boolPtr(true)}

	unsafeCases := map[string]map[string]any{
		"nil args":               nil,
		"empty args":             {},
		"branch main":            {"owner": "oldwinter", "repo": "linger", "branch": "main"},
		"branch master":          {"owner": "oldwinter", "repo": "linger", "branch": "master"},
		"branch refs/heads/main": {"owner": "oldwinter", "repo": "linger", "branch": "refs/heads/main"},
		"branch refs/heads/feat": {"owner": "oldwinter", "repo": "linger", "branch": "refs/heads/feat/my-branch"},
		"branch heads/main":      {"owner": "oldwinter", "repo": "linger", "branch": "heads/main"},
		"branch MAIN":            {"owner": "oldwinter", "repo": "linger", "branch": "MAIN"},
		"branch Master":          {"owner": "oldwinter", "repo": "linger", "branch": "Master"},
		"branch HEAD":            {"owner": "oldwinter", "repo": "linger", "branch": "HEAD"},
		"empty branch":           {"owner": "oldwinter", "repo": "linger", "branch": ""},
		"whitespace branch":      {"owner": "oldwinter", "repo": "linger", "branch": "   "},
		"missing branch":         {"owner": "oldwinter", "repo": "linger"},
		"non-string int branch":  {"owner": "oldwinter", "repo": "linger", "branch": 123},
		"non-string bool branch": {"owner": "oldwinter", "repo": "linger", "branch": true},
		"non-string list branch": {"owner": "oldwinter", "repo": "linger", "branch": []any{"feat/my-branch"}},
		"non-string map branch":  {"owner": "oldwinter", "repo": "linger", "branch": map[string]any{"name": "feat/my-branch"}},
		"missing owner":          {"repo": "linger", "branch": "feat/my-branch"},
		"missing repo":           {"owner": "oldwinter", "branch": "feat/my-branch"},
		"invalid owner slash":    {"owner": "oldwinter/evil", "repo": "linger", "branch": "feat/my-branch"},
		"invalid repo traversal": {"owner": "oldwinter", "repo": "..", "branch": "feat/my-branch"},
		"case variant Branch":    {"owner": "oldwinter", "repo": "linger", "branch": "feat/my-branch", "Branch": "main"},
		"unknown force key":      {"owner": "oldwinter", "repo": "linger", "branch": "feat/my-branch", "force": true},
		"unknown extra key":      {"owner": "oldwinter", "repo": "linger", "branch": "feat/my-branch", "extra": "ignored"},
		"bidi rlo branch":        {"owner": "oldwinter", "repo": "linger", "branch": "feat/\u202eniam"},
		"zero width branch":      {"owner": "oldwinter", "repo": "linger", "branch": "feat/\u200bbranch"},
		"dotdot branch":          {"owner": "oldwinter", "repo": "linger", "branch": "feat/..main"},
	}

	for name, args := range unsafeCases {
		t.Run("blocked_"+name, func(t *testing.T) {
			t.Parallel()
			if got := classifyTool(syncTool, args); got != tierConfirmStrict {
				t.Fatalf("GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM (%s) = %v, want tierConfirmStrict", name, got)
			}
			p, res, err := executeForTestWithPolicy(t, syncTool, externalsource.WritePolicyAlwaysAllow, args)
			if err != nil || res.Confirmation == nil || res.Confirmation.Card.CanRemember || len(p.executed) != 0 {
				t.Fatalf("GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM (%s) under always_allow must fail closed: res=%+v err=%v executed=%v", name, res, err, p.executed)
			}
			if res.Confirmation.Card.Autonomy != nil && res.Confirmation.Card.Autonomy.CanRemember {
				t.Fatalf("GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM (%s) autonomy must not allow remember: %+v", name, res.Confirmation.Card.Autonomy)
			}
		})
	}

	safeFeatureArgs := map[string]any{
		"owner":  "oldwinter",
		"repo":   "linger",
		"branch": "feat/my-branch",
	}

	if got := classifyTool(syncTool, safeFeatureArgs); got != tierWorkspaceWrite {
		t.Fatalf("GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM safe feature branch = %v, want tierWorkspaceWrite", got)
	}
	if got := classifyTool(syncDestructive, safeFeatureArgs); got != tierConfirmStrict {
		t.Fatalf("GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM safe feature branch with destructiveHint = %v, want tierConfirmStrict", got)
	}

	pAuto, resAuto, err := executeForTestWithPolicy(t, syncTool, externalsource.WritePolicyAuto, safeFeatureArgs)
	if err != nil || resAuto.Confirmation == nil || !resAuto.Confirmation.Card.CanRemember || len(pAuto.executed) != 0 {
		t.Fatalf("GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM safe feature branch under auto: res=%+v err=%v executed=%v", resAuto, err, pAuto.executed)
	}
	pAllow, resAllow, err := executeForTestWithPolicy(t, syncTool, externalsource.WritePolicyAlwaysAllow, safeFeatureArgs)
	if err != nil || resAllow.Confirmation != nil || len(pAllow.executed) != 1 || pAllow.executed[0] != "GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM" {
		t.Fatalf("GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM safe feature branch under always_allow: res=%+v err=%v executed=%v", resAllow, err, pAllow.executed)
	}
	pAsk, resAsk, err := executeForTestWithPolicy(t, syncTool, externalsource.WritePolicyAlwaysAsk, safeFeatureArgs)
	if err != nil || resAsk.Confirmation == nil || resAsk.Confirmation.Card.CanRemember || len(pAsk.executed) != 0 {
		t.Fatalf("GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM safe feature branch under always_ask: res=%+v err=%v executed=%v", resAsk, err, pAsk.executed)
	}
}
