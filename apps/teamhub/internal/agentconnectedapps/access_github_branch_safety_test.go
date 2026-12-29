package agentconnectedapps

import (
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
)

func TestGitHubWorkspaceWriteWhitelistAndFailClosedSafety(t *testing.T) {
	t.Parallel()
	validSHA1 := "0123456789abcdef0123456789abcdef01234567"
	validSHA256 := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	refTool := tool("GITHUB_CREATE_A_REFERENCE", "github")

	// Safe new branch creations under refs/heads/* classify as tierWorkspaceWrite.
	for name, args := range map[string]map[string]any{
		"feature branch sha1":   {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/fix-681", "sha": validSHA1},
		"feature branch sha256": {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/sha256-ref", "sha": validSHA256},
		"single char owner":     {"owner": "a", "repo": ".github", "ref": "refs/heads/chore/meta-config", "sha": validSHA1},
		"dotted repo name":      {"owner": "simplexai-labs", "repo": "linger.v2_beta-1", "ref": "refs/heads/release/prep", "sha": validSHA1},
		"explicit force false":  {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/chore/clean", "sha": validSHA1, "force": false},
		"explicit delete false": {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/fix/race", "sha": validSHA1, "delete": false},
		"both flags false":      {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/fix/both-false", "sha": validSHA1, "force": false, "delete": false},
	} {
		if got := classifyTool(refTool, args); got != tierWorkspaceWrite {
			t.Errorf("GITHUB_CREATE_A_REFERENCE (%s) = %v, want tierWorkspaceWrite", name, got)
		}
	}

	// Verify policy gating on safe GITHUB_CREATE_A_REFERENCE:
	// auto -> held with can_remember=true & readable card; always_allow -> runs; always_ask -> held without can_remember.
	safeRefArgs := map[string]any{
		"owner": "oldwinter",
		"repo":  "linger",
		"ref":   "refs/heads/feat/default-write-policy",
		"sha":   validSHA1,
	}
	pAuto, resAuto, err := executeForTestWithPolicy(t, refTool, externalsource.WritePolicyAuto, safeRefArgs)
	if err != nil || resAuto.Confirmation == nil || !resAuto.Confirmation.Card.CanRemember || len(pAuto.executed) != 0 {
		t.Fatalf("GITHUB_CREATE_A_REFERENCE under auto: res=%+v err=%v executed=%v", resAuto, err, pAuto.executed)
	}
	if resAuto.Confirmation.Card.Title != "Create branch feat/default-write-policy in oldwinter/linger" {
		t.Fatalf("unexpected confirmation card title: %q", resAuto.Confirmation.Card.Title)
	}
	pAllow, resAllow, err := executeForTestWithPolicy(t, refTool, externalsource.WritePolicyAlwaysAllow, safeRefArgs)
	if err != nil || resAllow.Confirmation != nil || len(pAllow.executed) != 1 || pAllow.executed[0] != "GITHUB_CREATE_A_REFERENCE" {
		t.Fatalf("GITHUB_CREATE_A_REFERENCE under always_allow: res=%+v err=%v executed=%v", resAllow, err, pAllow.executed)
	}
	pAsk, resAsk, err := executeForTestWithPolicy(t, refTool, externalsource.WritePolicyAlwaysAsk, safeRefArgs)
	if err != nil || resAsk.Confirmation == nil || resAsk.Confirmation.Card.CanRemember || len(pAsk.executed) != 0 {
		t.Fatalf("GITHUB_CREATE_A_REFERENCE under always_ask: res=%+v err=%v executed=%v", resAsk, err, pAsk.executed)
	}

	// Malformed, protected, tag, unknown-key, BiDi/control, or force/delete
	// GITHUB_CREATE_A_REFERENCE calls MUST fail closed to tierConfirmStrict even
	// under always_allow.
	unsafeRefCases := map[string]map[string]any{
		"nil args":                  nil,
		"empty args":                {},
		"missing owner":             {"repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1},
		"missing repo":              {"owner": "oldwinter", "ref": "refs/heads/feat/a", "sha": validSHA1},
		"owner with slash":          {"owner": "oldwinter/evil", "repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1},
		"owner single dot":          {"owner": ".", "repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1},
		"owner leading hyphen":      {"owner": "-oldwinter", "repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1},
		"owner trailing hyphen":     {"owner": "oldwinter-", "repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1},
		"owner percent encoded":     {"owner": "org%2fother", "repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1},
		"owner too long":            {"owner": strings.Repeat("a", 40), "repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1},
		"repo single dot":           {"owner": "oldwinter", "repo": ".", "ref": "refs/heads/feat/a", "sha": validSHA1},
		"repo traversal":            {"owner": "oldwinter", "repo": "..", "ref": "refs/heads/feat/a", "sha": validSHA1},
		"repo embedded dotdot":      {"owner": "oldwinter", "repo": "linger..evil", "ref": "refs/heads/feat/a", "sha": validSHA1},
		"repo query and fragment":   {"owner": "oldwinter", "repo": "linger?force=true#frag", "ref": "refs/heads/feat/a", "sha": validSHA1},
		"repo fragment only":        {"owner": "oldwinter", "repo": "linger#frag", "ref": "refs/heads/feat/a", "sha": validSHA1},
		"repo percent encoded":      {"owner": "oldwinter", "repo": "linger%2fother", "ref": "refs/heads/feat/a", "sha": validSHA1},
		"repo backslash":            {"owner": "oldwinter", "repo": "linger\\evil", "ref": "refs/heads/feat/a", "sha": validSHA1},
		"missing sha":               {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/a"},
		"short sha":                 {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/a", "sha": "deadbeef"},
		"non-hex sha":               {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/a", "sha": strings.Repeat("z", 40)},
		"missing ref":               {"owner": "oldwinter", "repo": "linger", "sha": validSHA1},
		"bare ref":                  {"owner": "oldwinter", "repo": "linger", "ref": "heads/feat/a", "sha": validSHA1},
		"release tag v1.2.3":        {"owner": "oldwinter", "repo": "linger", "ref": "refs/tags/v1.2.3", "sha": validSHA256},
		"release tag v9.9.9":        {"owner": "oldwinter", "repo": "linger", "ref": "refs/tags/v9.9.9", "sha": validSHA1},
		"pull ref":                  {"owner": "oldwinter", "repo": "linger", "ref": "refs/pull/42/head", "sha": validSHA1},
		"notes ref":                 {"owner": "oldwinter", "repo": "linger", "ref": "refs/notes/commits", "sha": validSHA1},
		"empty branch name":         {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/", "sha": validSHA1},
		"at sign branch":            {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/@", "sha": validSHA1},
		"protected main":            {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/main", "sha": validSHA1},
		"protected master":          {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/master", "sha": validSHA1},
		"protected MAIN upper":      {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/MAIN", "sha": validSHA1},
		"dotdot traversal":          {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/..main", "sha": validSHA1},
		"lock suffix":               {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat.lock", "sha": validSHA1},
		"lock suffix uppercase":     {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat.LOCK", "sha": validSHA1},
		"hidden component":          {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/.hidden", "sha": validSHA1},
		"double slash":              {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat//a", "sha": validSHA1},
		"reflog syntax":             {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat@{1}", "sha": validSHA1},
		"wildcard ref":              {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/*", "sha": validSHA1},
		"space in ref":              {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat a", "sha": validSHA1},
		"unicode nbsp in ref":       {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat\u00a0a", "sha": validSHA1},
		"unicode bidi rlo in ref":   {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/\u202eniam", "sha": validSHA1},
		"unicode zero width in ref": {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/\u200bstealth", "sha": validSHA1},
		"unicode c1 control in ref": {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/\u0085nextline", "sha": validSHA1},
		"invalid utf8 in ref":       {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/\xffbad", "sha": validSHA1},
		"leading space":             {"owner": "oldwinter", "repo": "linger", "ref": " refs/heads/feat/a", "sha": validSHA1},
		"force true":                {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1, "force": true},
		"force nil":                 {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1, "force": nil},
		"force non-bool":            {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1, "force": "true"},
		"delete true":               {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1, "delete": true},
		"delete nil":                {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1, "delete": nil},
		"uppercase Force flag":      {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1, "Force": true},
		"uppercase Force false":     {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1, "Force": false},
		"uppercase DELETE flag":     {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1, "DELETE": true},
		"unknown force_update key":  {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1, "force_update": true},
		"unknown extra key":         {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/a", "sha": validSHA1, "extra": "ignored"},
	}
	for name, args := range unsafeRefCases {
		if got := classifyTool(refTool, args); got != tierConfirmStrict {
			t.Errorf("unsafe GITHUB_CREATE_A_REFERENCE (%s) = %v, want tierConfirmStrict", name, got)
		}
		if args != nil {
			pStrict, resStrict, err := executeForTestWithPolicy(t, refTool, externalsource.WritePolicyAlwaysAllow, args)
			if err != nil || resStrict.Confirmation == nil || resStrict.Confirmation.Card.CanRemember || len(pStrict.executed) != 0 {
				t.Errorf("unsafe GITHUB_CREATE_A_REFERENCE (%s) under always_allow must stay strictly held: res=%+v err=%v executed=%v", name, resStrict, err, pStrict.executed)
			}
		}
	}

	// DestructiveHint=true always overrides safe arguments.
	destructiveRefTool := tool("GITHUB_CREATE_A_REFERENCE", "github")
	yes := true
	destructiveRefTool.Annotations = &composio.ToolAnnotations{DestructiveHint: &yes}
	if got := classifyTool(destructiveRefTool, safeRefArgs); got != tierConfirmStrict {
		t.Fatalf("GITHUB_CREATE_A_REFERENCE with DestructiveHint=true = %v, want tierConfirmStrict", got)
	}

	// Verified immutable git object creation tools classify as tierWorkspaceWrite.
	for _, slug := range []string{
		"GITHUB_CREATE_A_BLOB",
		"GITHUB_CREATE_A_TREE",
		"GITHUB_CREATE_A_COMMIT",
	} {
		gitObjTool := tool(slug, "github")
		if got := classifyTool(gitObjTool, map[string]any{"owner": "oldwinter", "repo": "linger"}); got != tierWorkspaceWrite {
			t.Errorf("classifyTool(%s) = %v, want tierWorkspaceWrite", slug, got)
		}
		pObjAuto, resObjAuto, err := executeForTestWithPolicy(t, gitObjTool, externalsource.WritePolicyAuto, map[string]any{"owner": "oldwinter", "repo": "linger"})
		if err != nil || resObjAuto.Confirmation == nil || !resObjAuto.Confirmation.Card.CanRemember || len(pObjAuto.executed) != 0 {
			t.Fatalf("%s under auto: res=%+v err=%v executed=%v", slug, resObjAuto, err, pObjAuto.executed)
		}
		pObjAllow, resObjAllow, err := executeForTestWithPolicy(t, gitObjTool, externalsource.WritePolicyAlwaysAllow, map[string]any{"owner": "oldwinter", "repo": "linger"})
		if err != nil || resObjAllow.Confirmation != nil || len(pObjAllow.executed) != 1 {
			t.Fatalf("%s under always_allow: res=%+v err=%v executed=%v", slug, resObjAllow, err, pObjAllow.executed)
		}
	}

	// Destructive, force-push, merge, release, permission, and unknown GitHub tools
	// MUST remain tierConfirmStrict and never bypass confirmation under always_allow.
	for _, slug := range []string{
		"GITHUB_UPDATE_A_REFERENCE",
		"GITHUB_DELETE_A_REFERENCE",
		"GITHUB_MERGE_A_PULL_REQUEST",
		"GITHUB_MERGE_A_BRANCH",
		"GITHUB_FORCE_PUSH_BRANCH",
		"GITHUB_CREATE_A_RELEASE",
		"GITHUB_DELETE_A_REPOSITORY",
		"GITHUB_UPDATE_A_REPOSITORY",
		"GITHUB_ADD_A_REPOSITORY_COLLABORATOR",
		"GITHUB_UNREVIEWED_MUTATION",
	} {
		strictTool := tool(slug, "github")
		if got := classifyTool(strictTool, map[string]any{"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/x", "sha": validSHA1}); got != tierConfirmStrict {
			t.Errorf("classifyTool(%s) = %v, want tierConfirmStrict", slug, got)
		}
		pStrict, resStrict, err := executeForTestWithPolicy(t, strictTool, externalsource.WritePolicyAlwaysAllow, map[string]any{
			"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/feat/x", "sha": validSHA1,
		})
		if err != nil || resStrict.Confirmation == nil || resStrict.Confirmation.Card.CanRemember || len(pStrict.executed) != 0 {
			t.Fatalf("%s under always_allow must remain strictly confirmed: res=%+v err=%v executed=%v", slug, resStrict, err, pStrict.executed)
		}
	}
}
