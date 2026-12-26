package agentconnectedapps

import (
	"encoding/base64"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
)

func TestDescribeConfirmationBuildsCardFromTheCall(t *testing.T) {
	connection := externalsource.AgentToolConnection{AppKey: "slack", IdentityLabel: "Acme"}
	card, complete := describeConfirmation(connection, confirmationAction{ToolSlug: "SLACK_SEND_MESSAGE", Arguments: map[string]any{
		"channel": "C123", "markdown_text": "**Ship it**", "thread_ts": "1700.1",
	}})
	if !complete || card.Kind != "message" || card.Title != "Send a Slack message" || card.Message.Format != "markdown" ||
		card.Message.Body != "**Ship it**" ||
		card.Message.Destination != "Slack C123, thread 1700.1" || card.Account != "Acme" {
		t.Fatalf("slack card %+v message %+v complete=%v", card, card.Message, complete)
	}

	github := externalsource.AgentToolConnection{AppKey: "github", IdentityLabel: "@alice"}
	card, complete = describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_CREATE_AN_ISSUE_COMMENT", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "issue_number": float64(42), "body": "Looks good",
	}})
	if !complete || card.Kind != "message" || card.Title != "Comment on acme/api#42" || card.Message.Destination != "GitHub acme/api#42" ||
		card.Message.Body != "Looks good" || card.Message.Format != "markdown" {
		t.Fatalf("github comment card %+v message %+v complete=%v", card, card.Message, complete)
	}
	card, complete = describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_CREATE_AN_ISSUE", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "title": "Login fails", "body": "Steps",
	}})
	if !complete || card.Kind != "message" || card.Title != "Create an issue in acme/api" || card.Message.Subject != "Login fails" ||
		card.Message.Destination != "GitHub acme/api" || card.Message.Body != "Steps" {
		t.Fatalf("github issue card %+v message %+v complete=%v", card, card.Message, complete)
	}

	linear := externalsource.AgentToolConnection{AppKey: "linear", IdentityLabel: "Acme Linear"}
	card, complete = describeConfirmation(linear, confirmationAction{ToolSlug: "LINEAR_UPDATE_LINEAR_ISSUE", Arguments: map[string]any{
		"issue_id": "ENG-42", "title": "Fix race", "state_id": "done",
	}})
	if !complete || card.Title != "Update Linear issue ENG-42" || len(card.Fields) != 3 {
		t.Fatalf("linear update card %+v complete=%v", card, complete)
	}
}

func TestDescribeConfirmationGitHubStructuredLayoutsAndCompleteness(t *testing.T) {
	github := externalsource.AgentToolConnection{AppKey: "github", IdentityLabel: "@alice"}

	// Large PR body > 8000 runes still renders cleanly with structured fields.
	prCard, ok := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_CREATE_A_PULL_REQUEST", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "title": "Ship v2", "head": "feat/v2", "base": "main",
		"body": strings.Repeat("a", maxCardInput+500),
	}})
	if !ok || prCard.Title != "Create a pull request in acme/api" || len(prCard.Fields) < 4 {
		t.Fatalf("PR card=%+v ok=%v", prCard, ok)
	}

	// Commit with large file bodies (> 8000 chars) shows all paths, digests, previews, and author/committer.
	commitCard, ok := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_COMMIT_MULTIPLE_FILES", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "branch": "feat/docs", "message": "Update docs",
		"author":    map[string]any{"name": "Alice", "email": "alice@example.test"},
		"committer": map[string]any{"name": "Bot", "email": "bot@example.test"},
		"upserts": []any{
			map[string]any{"path": "docs/a.md", "content": strings.Repeat("x", maxCardInput+1000)},
			map[string]any{"path": "docs/b.md", "content": "small"},
		},
		"deletes": []any{map[string]any{"path": "docs/old.md"}},
	}})
	if !ok || commitCard.Input != "" || commitCard.Title != "Commit files in acme/api" {
		t.Fatalf("commit card=%+v ok=%v", commitCard, ok)
	}
	var sawDeletes, sawUpserts, sawAuthor, sawCommitter bool
	for _, field := range commitCard.Fields {
		if field.Label == "Deletes" && strings.Contains(field.Value, "docs/old.md") {
			sawDeletes = true
		}
		if field.Label == "Upserts" && strings.Contains(field.Value, "docs/a.md") && strings.Contains(field.Value, "docs/b.md") && strings.Contains(field.Value, "sha256 ") && strings.Contains(field.Value, "small") {
			sawUpserts = true
		}
		if field.Label == "Author" && strings.Contains(field.Value, "Alice <alice@example.test>") {
			sawAuthor = true
		}
		if field.Label == "Committer" && strings.Contains(field.Value, "Bot <bot@example.test>") {
			sawCommitter = true
		}
	}
	if !sawDeletes || !sawUpserts || !sawAuthor || !sawCommitter {
		t.Fatalf("expected Deletes, Upserts with digests/previews, Author, and Committer: %+v", commitCard.Fields)
	}

	// Same-byte-length commit edits MUST produce distinct Upserts fields (digest + preview).
	commitA, okCommitA := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_COMMIT_MULTIPLE_FILES", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "branch": "main", "message": "Edit",
		"upserts": []any{map[string]any{"path": "a.txt", "content": "hello"}},
	}})
	commitB, okCommitB := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_COMMIT_MULTIPLE_FILES", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "branch": "main", "message": "Edit",
		"upserts": []any{map[string]any{"path": "a.txt", "content": "world"}},
	}})
	if !okCommitA || !okCommitB || commitA.Fields[len(commitA.Fields)-1].Value == commitB.Fields[len(commitB.Fields)-1].Value {
		t.Fatalf("same-length commit previews should differ: A=%+v B=%+v", commitA.Fields, commitB.Fields)
	}

	// files[] parsing must fail closed on non-bool delete/deleted, unknown action, missing content,
	// or conflicting delete + action/content combinations.
	for name, badFile := range map[string]map[string]any{
		"string-delete":             {"path": "a.txt", "delete": "true", "content": "x"},
		"string-deleted":            {"path": "a.txt", "deleted": "true", "content": "x"},
		"unknown-action":            {"path": "a.txt", "action": "remove", "content": "x"},
		"missing-content":           {"path": "a.txt", "action": "upsert"},
		"delete-with-upsert-action": {"path": "a.txt", "delete": true, "action": "upsert"},
		"delete-with-content":       {"path": "a.txt", "delete": true, "content": "hidden"},
	} {
		fallback, okFallback := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_COMMIT_MULTIPLE_FILES", Arguments: map[string]any{
			"owner": "acme", "repo": "api", "branch": "main",
			"files": []any{badFile},
		}})
		if !okFallback || fallback.Title != "Run GITHUB_COMMIT_MULTIPLE_FILES" || fallback.Input == "" {
			t.Fatalf("%s: expected raw JSON fallback, got card=%+v ok=%v", name, fallback, okFallback)
		}
	}

	// Oversized path list (> maxCardValue) MUST fail closed (complete=false) instead of truncating paths.
	manyDeletes := make([]any, 0, 200)
	for i := range 200 {
		manyDeletes = append(manyDeletes, map[string]any{"path": "very/long/directory/structure/file_" + strings.Repeat("z", 30) + string(rune('a'+i%26))})
	}
	_, ok = describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_COMMIT_MULTIPLE_FILES", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "branch": "main", "message": "Bulk delete",
		"deletes": manyDeletes,
	}})
	if ok {
		t.Fatal("expected oversized delete list to fail completeness check instead of silently truncating")
	}

	// Single-file updates with different contents must never produce identical previews,
	// and author/committer must be rendered when supplied.
	fileA, okA := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "path": "README.md", "message": "Edit",
		"author":  map[string]any{"name": "Alice", "email": "alice@example.test"},
		"content": base64.StdEncoding.EncodeToString([]byte("version A")),
	}})
	fileB, okB := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "path": "README.md", "message": "Edit", "content": base64.StdEncoding.EncodeToString([]byte("version B")),
	}})
	if !okA || !okB || fileA.Fields[len(fileA.Fields)-1].Value == fileB.Fields[len(fileB.Fields)-1].Value {
		t.Fatalf("file previews should differ: A=%+v B=%+v", fileA.Fields, fileB.Fields)
	}
	var sawFileAuthor bool
	for _, field := range fileA.Fields {
		if field.Label == "Author" && strings.Contains(field.Value, "Alice <alice@example.test>") {
			sawFileAuthor = true
		}
	}
	if !sawFileAuthor {
		t.Fatalf("expected Author field on single-file update card: %+v", fileA.Fields)
	}

	// Create Tree fails closed when sha:null co-occurs with non-nil content.
	conflictingTree, okConflict := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_CREATE_A_TREE", Arguments: map[string]any{
		"owner": "acme", "repo": "api",
		"tree": []any{map[string]any{"path": "a.txt", "mode": "100644", "type": "blob", "sha": nil, "content": "hidden"}},
	}})
	if !okConflict || conflictingTree.Title != "Run GITHUB_CREATE_A_TREE" || !strings.Contains(conflictingTree.Input, "hidden") {
		t.Fatalf("expected raw JSON fallback on sha:null+content conflict: card=%+v ok=%v", conflictingTree, okConflict)
	}

	// Create Tree flags sha:null deletion, full blob SHA, inline content digest, and missing base_tree explicitly.
	blobSHA := "0123456789abcdef0123456789abcdef01234567"
	treeCard, ok := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_CREATE_A_TREE", Arguments: map[string]any{
		"owner": "acme", "repo": "api",
		"tree": []any{
			map[string]any{"path": "keep.txt", "mode": "100644", "type": "blob", "content": strings.Repeat("y", maxCardInput+200)},
			map[string]any{"path": ".github/workflows/ci.yml", "mode": "100644", "type": "blob", "sha": blobSHA},
			map[string]any{"path": "drop.txt", "mode": "100644", "type": "blob", "sha": nil},
		},
	}})
	if !ok || treeCard.Input != "" {
		t.Fatalf("tree card=%+v ok=%v", treeCard, ok)
	}
	var sawBaseWarning, sawDeleteMarker, sawBlobSHA, sawContentDigest bool
	for _, field := range treeCard.Fields {
		if field.Label == "Base tree" && strings.Contains(field.Value, "full tree replacement") {
			sawBaseWarning = true
		}
		if field.Label == "Entries" {
			if strings.Contains(field.Value, "[DELETE] drop.txt") {
				sawDeleteMarker = true
			}
			if strings.Contains(field.Value, "sha "+blobSHA) {
				sawBlobSHA = true
			}
			if strings.Contains(field.Value, "sha256 ") {
				sawContentDigest = true
			}
		}
	}
	if !sawBaseWarning || !sawDeleteMarker || !sawBlobSHA || !sawContentDigest {
		t.Fatalf("expected base_tree warning, [DELETE], full blob sha, and content digest in %+v", treeCard.Fields)
	}

	// force: true must be explicitly visible and distinct from force: false.
	forceTrueCard, okForce := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_COMMIT_MULTIPLE_FILES", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "branch": "main", "message": "Update config", "force": true,
		"upserts": []any{map[string]any{"path": "config.json", "content": "{}"}},
	}})
	if !okForce {
		t.Fatalf("force=true commit card should be complete: %+v", forceTrueCard)
	}
	var sawForce bool
	for _, field := range forceTrueCard.Fields {
		if field.Label == "Force" && strings.Contains(field.Value, "true") {
			sawForce = true
		}
	}
	if !sawForce {
		t.Fatalf("expected Force field on force=true commit card: %+v", forceTrueCard.Fields)
	}

	// Unrecognized semantic arguments fall back to full JSON (and refuse if oversized).
	unknownKeyCard, okUnknownSmall := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_COMMIT_MULTIPLE_FILES", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "branch": "main", "unexpected_flag": true,
		"upserts": []any{map[string]any{"path": "a.txt", "content": "hi"}},
	}})
	if !okUnknownSmall || unknownKeyCard.Title != "Run GITHUB_COMMIT_MULTIPLE_FILES" || !strings.Contains(unknownKeyCard.Input, "unexpected_flag") {
		t.Fatalf("expected full JSON fallback for unrecognized argument key: card=%+v ok=%v", unknownKeyCard, okUnknownSmall)
	}
	_, okUnknownLarge := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_COMMIT_MULTIPLE_FILES", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "branch": "main", "unexpected_flag": true,
		"upserts": []any{map[string]any{"path": "a.txt", "content": strings.Repeat("x", maxCardInput+100)}},
	}})
	if okUnknownLarge {
		t.Fatal("expected oversized commit with unrecognized argument key to fail completeness check")
	}
}

func TestGmailDraftMessagePrefersHTMLAndListsAttachments(t *testing.T) {
	encode := func(text string) string { return base64.RawURLEncoding.EncodeToString([]byte(text)) }
	message, err := gmailDraftMessage(map[string]any{"payload": map[string]any{
		"mimeType": "multipart/mixed",
		"headers": []any{
			map[string]any{"name": "To", "value": "Bob <bob@example.test>, carol@example.test"},
			map[string]any{"name": "Subject", "value": "Plan"},
		},
		"parts": []any{
			map[string]any{"mimeType": "text/plain", "body": map[string]any{"data": encode("Hello")}},
			map[string]any{"mimeType": "text/html", "body": map[string]any{"data": encode("<p>Hello</p>")}},
			map[string]any{"mimeType": "application/pdf", "filename": "plan.pdf", "body": map[string]any{"attachmentId": "a1"}},
		},
	}})
	if err != nil || message.Body != "<p>Hello</p>" || message.Format != "html" || len(message.To) != 2 ||
		message.Subject != "Plan" || len(message.Attachments) != 1 || message.Attachments[0] != "plan.pdf" {
		t.Fatalf("draft %+v err=%v", message, err)
	}
}

func TestDescribeConfirmationGitHubWorkspaceAndStrictWrites(t *testing.T) {
	t.Parallel()
	github := externalsource.AgentToolConnection{AppKey: "github", IdentityLabel: "@oldwinter"}
	sha := "0123456789abcdef0123456789abcdef01234567"

	branchCard, _ := describeConfirmation(github, confirmationAction{
		ToolSlug: "GITHUB_CREATE_A_REFERENCE",
		Arguments: map[string]any{
			"owner": "oldwinter",
			"repo":  "linger",
			"ref":   "refs/heads/feat/policy-681",
			"sha":   sha,
		},
	})
	if branchCard.Kind != "change" || branchCard.Title != "Create branch feat/policy-681 in oldwinter/linger" {
		t.Fatalf("branch card=%+v", branchCard)
	}
	if len(branchCard.Fields) != 3 ||
		branchCard.Fields[0].Label != "Repository" || branchCard.Fields[0].Value != "oldwinter/linger" ||
		branchCard.Fields[1].Label != "Reference" || branchCard.Fields[1].Value != "refs/heads/feat/policy-681" ||
		branchCard.Fields[2].Label != "Commit" || branchCard.Fields[2].Value != sha {
		t.Fatalf("branch card fields=%+v", branchCard.Fields)
	}

	tagCard, _ := describeConfirmation(github, confirmationAction{
		ToolSlug: "GITHUB_CREATE_A_REFERENCE",
		Arguments: map[string]any{
			"owner": "oldwinter",
			"repo":  "linger",
			"ref":   "refs/tags/v1.4.0",
			"sha":   sha,
		},
	})
	if tagCard.Title != "Create tag v1.4.0 in oldwinter/linger" {
		t.Fatalf("tag card title=%q", tagCard.Title)
	}

	prCard, _ := describeConfirmation(github, confirmationAction{
		ToolSlug: "GITHUB_CREATE_A_PULL_REQUEST",
		Arguments: map[string]any{
			"owner": "oldwinter",
			"repo":  "linger",
			"title": "Add global default write policy",
			"head":  "feat/policy-681",
			"base":  "main",
			"body":  "Closes #681",
		},
	})
	if prCard.Kind != "change" || prCard.Title != "Create a pull request in oldwinter/linger" {
		t.Fatalf("PR card=%+v", prCard)
	}
	if len(prCard.Fields) != 4 || prCard.Fields[2].Label != "Branches" || prCard.Fields[2].Value != "feat/policy-681 → main" {
		t.Fatalf("PR card fields=%+v", prCard.Fields)
	}

	fileCard, _ := describeConfirmation(github, confirmationAction{
		ToolSlug: "GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS",
		Arguments: map[string]any{
			"owner":   "oldwinter",
			"repo":    "linger",
			"path":    "README.md",
			"branch":  "feat/policy-681",
			"message": "docs: update readme",
		},
	})
	if fileCard.Title != "Update README.md in oldwinter/linger" || len(fileCard.Fields) != 4 {
		t.Fatalf("file card=%+v", fileCard)
	}

	mergeCard, _ := describeConfirmation(github, confirmationAction{
		ToolSlug: "GITHUB_MERGE_A_PULL_REQUEST",
		Arguments: map[string]any{
			"owner":        "oldwinter",
			"repo":         "linger",
			"pull_number":  float64(681),
			"merge_method": "squash",
		},
	})
	if mergeCard.Title != "Merge pull request oldwinter/linger#681" || len(mergeCard.Fields) != 3 {
		t.Fatalf("merge card=%+v", mergeCard)
	}

	deleteRefCard, _ := describeConfirmation(github, confirmationAction{
		ToolSlug: "GITHUB_DELETE_A_REFERENCE",
		Arguments: map[string]any{
			"owner": "oldwinter",
			"repo":  "linger",
			"ref":   "heads/old-branch",
		},
	})
	if deleteRefCard.Title != "Delete branch old-branch in oldwinter/linger" || len(deleteRefCard.Fields) != 2 {
		t.Fatalf("delete ref card=%+v", deleteRefCard)
	}

	deleteBranchCard, okDelBranch := describeConfirmation(github, confirmationAction{
		ToolSlug: "GITHUB_DELETE_BRANCH",
		Arguments: map[string]any{
			"owner":  "oldwinter",
			"repo":   "linger",
			"branch": "feat/old-branch",
		},
	})
	if !okDelBranch || deleteBranchCard.Title != "Delete branch feat/old-branch in oldwinter/linger" || len(deleteBranchCard.Fields) != 2 {
		t.Fatalf("delete branch card=%+v ok=%v", deleteBranchCard, okDelBranch)
	}

	// Commit with Composio max_retries renders cleanly even when file content exceeds maxCardInput.
	maxRetriesCard, okMaxRetries := describeConfirmation(github, confirmationAction{
		ToolSlug: "GITHUB_COMMIT_MULTIPLE_FILES",
		Arguments: map[string]any{
			"owner":       "oldwinter",
			"repo":        "linger",
			"branch":      "feat/lx-661",
			"max_retries": float64(3),
			"message":     "feat: update",
			"upserts": []any{
				map[string]any{"path": "docs/large.md", "content": strings.Repeat("x", maxCardInput+500)},
			},
		},
	})
	if !okMaxRetries || maxRetriesCard.Title != "Commit files in oldwinter/linger" || maxRetriesCard.Input != "" {
		t.Fatalf("max_retries commit card=%+v ok=%v", maxRetriesCard, okMaxRetries)
	}
	var sawMaxRetries bool
	for _, field := range maxRetriesCard.Fields {
		if field.Label == "Max retries" && field.Value == "3" {
			sawMaxRetries = true
		}
	}
	if !sawMaxRetries {
		t.Fatalf("expected Max retries field on commit card: %+v", maxRetriesCard.Fields)
	}

	// Invalid max_retries or mixed files + upserts must fail closed to raw JSON fallback.
	for name, badArgs := range map[string]map[string]any{
		"max_retries out of range": {
			"owner": "oldwinter", "repo": "linger", "branch": "feat/x", "max_retries": float64(99),
			"upserts": []any{map[string]any{"path": "a.txt", "content": "hi"}},
		},
		"mixed files and upserts": {
			"owner": "oldwinter", "repo": "linger", "branch": "feat/x",
			"upserts": []any{map[string]any{"path": "a.txt", "content": "hi"}},
			"files":   []any{map[string]any{"path": "b.txt", "content": "yo"}},
		},
	} {
		fallback, okFallback := describeConfirmation(github, confirmationAction{
			ToolSlug:  "GITHUB_COMMIT_MULTIPLE_FILES",
			Arguments: badArgs,
		})
		if !okFallback || fallback.Title != "Run GITHUB_COMMIT_MULTIPLE_FILES" || fallback.Input == "" {
			t.Fatalf("%s: expected raw JSON fallback, got card=%+v ok=%v", name, fallback, okFallback)
		}
	}

	commitCard, _ := describeConfirmation(github, confirmationAction{
		ToolSlug: "GITHUB_CREATE_A_COMMIT",
		Arguments: map[string]any{
			"owner":   "oldwinter",
			"repo":    "linger",
			"message": "feat: add policy\n\ndetails",
			"tree":    sha,
			"parents": []any{sha},
		},
	})
	if commitCard.Title != "Create git commit in oldwinter/linger: feat: add policy" || len(commitCard.Fields) != 4 {
		t.Fatalf("commit card=%+v", commitCard)
	}

	labelsCard, _ := describeConfirmation(github, confirmationAction{
		ToolSlug: "GITHUB_ADD_LABELS_TO_AN_ISSUE",
		Arguments: map[string]any{
			"owner":        "oldwinter",
			"repo":         "linger",
			"issue_number": float64(681),
			"labels":       []any{"enhancement", "severity:p1"},
		},
	})
	if labelsCard.Title != "Add labels to oldwinter/linger#681" || len(labelsCard.Fields) != 3 {
		t.Fatalf("labels card=%+v", labelsCard)
	}
}
