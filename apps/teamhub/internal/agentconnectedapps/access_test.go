package agentconnectedapps

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/permissionreview"
)

// recordingProvider serves one tool and records every execution.
type recordingProvider struct {
	fakeToolProvider
	tool     composio.Tool
	executed []string
}

func (provider *recordingProvider) GetTool(context.Context, string, string) (composio.Tool, error) {
	return provider.tool, nil
}

func (provider *recordingProvider) ExecuteTool(_ context.Context, _, _, slug, _ string, _ map[string]any) (composio.ToolExecution, error) {
	provider.executed = append(provider.executed, slug)
	return composio.ToolExecution{Successful: true, Data: map[string]any{"id": "sent"}}, nil
}

func executeForTestWithPolicy(t *testing.T, tTool composio.Tool, policy string, arguments map[string]any) (*recordingProvider, Result, error) {
	t.Helper()
	provider := &recordingProvider{tool: tTool}
	connection := externalsource.AgentToolConnection{
		ID: "connection-1", AppKey: tTool.Toolkit.Slug, ToolkitSlug: tTool.Toolkit.Slug, DisplayName: "Work",
		IdentityLabel: "alice@example.test", UpstreamConnectionID: "ca-1", UserID: "owner",
		WritePolicy: policy,
	}
	result, err := (&Service{provider: provider}).execute(t.Context(), ExecuteInput{
		ConnectionID: connection.ID, ToolSlug: tTool.Slug, ToolVersion: provider.tool.Version, Arguments: arguments,
	}, func(context.Context) (externalsource.AgentToolConnection, error) { return connection, nil })
	return provider, result, err
}

func executeForTest(t *testing.T, slug, toolkit string, arguments map[string]any) (*recordingProvider, Result, error) {
	t.Helper()
	return executeForTestWithPolicy(t, tool(slug, toolkit), externalsource.WritePolicyAuto, arguments)
}

// The host hook judges `teamhub apps execute` before the call reaches
// TeamHub. With the permission reviewer configured (as in .env.example) its
// model may allow a send; without one the hook allows every call. In both
// configurations the generic execute used to send the mail at once, without
// the card `teamhub gmail send` needs, so Execute must hold it either way.
func TestExecuteHoldsAGenericSendWhateverTheHostReviewerAllowed(t *testing.T) {
	configurations := map[string]func() (permissionreview.Outcome, error){
		// A stand-in for the judge model's verdict; the real review needs a
		// live Context in the database.
		"reviewer allows": func() (permissionreview.Outcome, error) {
			return permissionreview.Outcome{Decision: permissionreview.DecisionAllow}, nil
		},
		"no reviewer": func() (permissionreview.Outcome, error) {
			return (&permissionreview.Service{}).Review(t.Context(), permissionreview.ReviewInput{
				Action: permissionreview.Action{Tool: "Bash", Command: "teamhub apps execute --toolSlug GMAIL_SEND_EMAIL"},
			})
		},
	}
	for name, review := range configurations {
		outcome, err := review()
		if err != nil || outcome.Decision != permissionreview.DecisionAllow {
			t.Fatalf("%s: host review=%+v err=%v", name, outcome, err)
		}
		provider, held, err := executeForTest(t, "GMAIL_SEND_EMAIL", "gmail", map[string]any{
			"recipient_email": "bob@example.test", "subject": "Hi", "body": "Hello",
		})
		if err != nil || held.Confirmation == nil || len(provider.executed) != 0 {
			t.Fatalf("%s: GMAIL_SEND_EMAIL ran without confirmation: result=%+v err=%v executed=%v", name, held, err, provider.executed)
		}
	}
}

func TestExecuteHoldsAWriteForTheSponsorsCard(t *testing.T) {
	provider, held, err := executeForTest(t, "GMAIL_SEND_EMAIL", "gmail", map[string]any{
		"recipient_email": "bob@example.test", "subject": "Hi", "body": "Hello",
	})
	if err != nil || held.Confirmation == nil || held.Data != nil {
		t.Fatalf("result=%+v err=%v", held, err)
	}
	if card := held.Confirmation.Card; card.Title != "Send an email to bob@example.test" || card.Account != "alice@example.test" ||
		card.Message == nil || card.Message.Subject != "Hi" {
		t.Fatalf("card=%+v", card)
	}
	if held.Confirmation.Connection.ID != "connection-1" || len(held.Confirmation.Action) == 0 || held.Confirmation.Digest == "" {
		t.Fatalf("confirmation=%+v", held.Confirmation)
	}
	if len(provider.executed) != 0 {
		t.Fatalf("executed=%v", provider.executed)
	}
}

func TestExecuteRunsReadsAndDirectWritesAtOnce(t *testing.T) {
	for _, slug := range []string{"GMAIL_FETCH_EMAILS", "GMAIL_CREATE_EMAIL_DRAFT"} {
		provider, ran, err := executeForTest(t, slug, "gmail", map[string]any{})
		if err != nil || ran.Confirmation != nil || len(provider.executed) != 1 || provider.executed[0] != slug {
			t.Fatalf("%s: result=%+v err=%v executed=%v", slug, ran, err, provider.executed)
		}
		if data, _ := ran.Data.(map[string]any); data["id"] != "sent" {
			t.Fatalf("%s: data=%+v", slug, ran.Data)
		}
	}
}

// Finding recent direct messages has no wrapped command; the generic execute
// lists them without a card for each read.
func TestExecuteRunsSlackDirectMessageReadsAtOnce(t *testing.T) {
	for _, slug := range []string{
		"SLACK_LIST_CONVERSATIONS", "SLACK_LIST_ALL_USERS", "SLACK_FIND_USERS",
		"SLACK_GET_UNREAD_MESSAGES_FROM_USER", "SLACK_LIST_UNREAD_CHANNEL_MESSAGES",
	} {
		provider, ran, err := executeForTest(t, slug, "slack", map[string]any{})
		if err != nil || ran.Confirmation != nil || len(provider.executed) != 1 {
			t.Fatalf("%s: result=%+v err=%v executed=%v", slug, ran, err, provider.executed)
		}
	}
}

func TestExecuteHoldsAToolTeamHubDoesNotKnow(t *testing.T) {
	provider, held, err := executeForTest(t, "GITHUB_STAR_A_REPOSITORY_FOR_THE_AUTHENTICATED_USER", "github", map[string]any{"owner": "acme", "repo": "api"})
	if err != nil || held.Confirmation == nil || len(provider.executed) != 0 {
		t.Fatalf("result=%+v err=%v executed=%v", held, err, provider.executed)
	}
	if card := held.Confirmation.Card; card.Title != "Run GITHUB_STAR_A_REPOSITORY_FOR_THE_AUTHENTICATED_USER" || card.Kind != "change" || card.Input == "" {
		t.Fatalf("card=%+v", card)
	}
}

// The reads `teamhub github` makes run at once; before they were listed, a
// profile Task reading the delegated account got a card for every read.
func TestExecuteRunsGitHubReadsAtOnce(t *testing.T) {
	for _, slug := range []string{
		"GITHUB_GET_THE_AUTHENTICATED_USER", "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER",
		"GITHUB_GET_A_REPOSITORY", "GITHUB_GET_A_REPOSITORY_README", "GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS",
		"GITHUB_GET_AN_ISSUE", "GITHUB_LIST_ISSUE_COMMENTS", "GITHUB_GET_A_PULL_REQUEST", "GITHUB_LIST_PULL_REQUESTS_FILES",
	} {
		provider, ran, err := executeForTest(t, slug, "github", map[string]any{})
		if err != nil || ran.Confirmation != nil || len(provider.executed) != 1 {
			t.Fatalf("%s: result=%+v err=%v executed=%v", slug, ran, err, provider.executed)
		}
	}
}

// Linear has no wrapped command, so Agents read it through the generic
// execute; each listed read runs without a card.
func TestExecuteRunsLinearReadsAtOnce(t *testing.T) {
	for _, slug := range []string{
		"LINEAR_LIST_LINEAR_PROJECTS", "LINEAR_LIST_LINEAR_ISSUES", "LINEAR_LIST_LINEAR_USERS",
		"LINEAR_GET_LINEAR_ISSUE", "LINEAR_SEARCH_ISSUES", "LINEAR_LIST_LINEAR_TEAMS",
	} {
		provider, ran, err := executeForTest(t, slug, "linear", map[string]any{})
		if err != nil || ran.Confirmation != nil || len(provider.executed) != 1 {
			t.Fatalf("%s: result=%+v err=%v executed=%v", slug, ran, err, provider.executed)
		}
	}
}

func TestExecuteRunsAReadOnlyLinearGraphQLDocumentAtOnce(t *testing.T) {
	for name, document := range map[string]string{
		"introspection": `query { __type(name: "Team") { fields { name } } }`,
		"shorthand":     `{ viewer { id name } }`,
		"named with variables and a fragment": `
			query Members($team: String!) { team(id: $team) { members { nodes { ...person } } } }
			fragment person on User { id displayName active }`,
		"mutation only inside a string": `query { searchIssues(term: "mutation { issueDelete }") { nodes { id } } }`,
		"two queries":                   `query A { viewer { id } } query B { teams { nodes { id } } }`,
	} {
		provider, ran, err := executeForTest(t, linearGraphQLTool, "linear", map[string]any{"query_or_mutation": document, "variables": map[string]any{}})
		if err != nil || ran.Confirmation != nil || len(provider.executed) != 1 {
			t.Fatalf("%s: result=%+v err=%v executed=%v", name, ran, err, provider.executed)
		}
	}
}

func TestExecuteHoldsALinearGraphQLDocumentThatMayWrite(t *testing.T) {
	for name, arguments := range map[string]map[string]any{
		"mutation":           {"query_or_mutation": `mutation { commentCreate(input: {issueId: "WHI-1", body: "hi"}) { success } }`},
		"query and mutation": {"query_or_mutation": `query A { viewer { id } } mutation B { issueArchive(id: "WHI-1") { success } }`},
		"subscription":       {"query_or_mutation": `subscription { issueUpdated { id } }`},
		"commented keyword":  {"query_or_mutation": "# query\nmutation { issueArchive(id: \"WHI-1\") { success } }"},
		"unparseable":        {"query_or_mutation": `query { viewer { id }`},
		"fragment only":      {"query_or_mutation": `fragment person on User { id }`},
		"not a string":       {"query_or_mutation": map[string]any{"query": "{ viewer { id } }"}},
		"missing document":   {"query": `{ viewer { id } }`},
	} {
		provider, held, err := executeForTest(t, linearGraphQLTool, "linear", arguments)
		if err != nil || held.Confirmation == nil || len(provider.executed) != 0 {
			t.Fatalf("%s: result=%+v err=%v executed=%v", name, held, err, provider.executed)
		}
	}
}

func TestExecuteHoldsLinearWritesForTheSponsorsCard(t *testing.T) {
	for _, slug := range []string{"LINEAR_CREATE_LINEAR_ISSUE", "LINEAR_CREATE_LINEAR_COMMENT", "LINEAR_UPDATE_ISSUE"} {
		provider, held, err := executeForTest(t, slug, "linear", map[string]any{"issue_id": "WHI-1", "body": "hi"})
		if err != nil || held.Confirmation == nil || len(provider.executed) != 0 {
			t.Fatalf("%s: result=%+v err=%v executed=%v", slug, held, err, provider.executed)
		}
	}
}

// cardTools are the final writes of the CLI's "confirm" commands. The
// generic execute and the wrapped commands must both hold them.
var cardTools = []string{
	"GMAIL_SEND_EMAIL", "GMAIL_SEND_DRAFT", "GMAIL_REPLY_TO_THREAD",
	"OUTLOOK_SEND_EMAIL", "OUTLOOK_SEND_DRAFT",
	"SLACK_SEND_MESSAGE", "SLACK_UPLOAD_OR_CREATE_A_FILE_IN_SLACK",
	"NOTION_UPDATE_PAGE_MARKDOWN",
	"GITHUB_CREATE_AN_ISSUE", "GITHUB_CREATE_AN_ISSUE_COMMENT",
}

// Creating or appending to a Notion page adds content that page history can
// undo, so it runs at once on auto; an edit replaces content and still waits
// for the card.
func TestAccessRunsAdditiveNotionWritesAtOnce(t *testing.T) {
	for _, slug := range []string{"NOTION_CREATE_NOTION_PAGE", "NOTION_ADD_MULTIPLE_PAGE_CONTENT"} {
		if classifyTool(tool(slug, "notion"), nil) != tierDirectWrite {
			t.Errorf("%s must classify as tierDirectWrite", slug)
		}
	}
	if classifyTool(tool("NOTION_UPDATE_PAGE_MARKDOWN", "notion"), nil) != tierWorkspaceWrite {
		t.Error("NOTION_UPDATE_PAGE_MARKDOWN replaces content and must classify as tierWorkspaceWrite")
	}
}

func TestAccessListsKeepConfirmedWritesHeld(t *testing.T) {
	for _, slug := range cardTools {
		tier := classifyTool(tool(slug, "gmail"), nil)
		if tier != tierConfirmStrict && tier != tierWorkspaceWrite {
			t.Errorf("%s must wait for confirmation, got tier=%v", slug, tier)
		}
	}
	for slug := range readTools {
		if directWriteTools[slug] {
			t.Errorf("%s is both a read and a direct write", slug)
		}
	}
	for _, slug := range []string{"GMAIL_GET_DRAFT", "OUTLOOK_GET_MESSAGE", "OUTLOOK_LIST_OUTLOOK_ATTACHMENTS"} {
		if classifyTool(tool(slug, "gmail"), nil) != tierReadOnly {
			t.Errorf("%s reads a draft for its card and must run at once", slug)
		}
	}
}

func TestAccessRunsDiscordReadsAndHoldsDiscordSends(t *testing.T) {
	for _, slug := range []string{"DISCORDBOT_GET_CONNECTED_GUILD", "DISCORDBOT_LIST_MESSAGES", "DISCORDBOT_LIST_PINNED_MESSAGES"} {
		if classifyTool(tool(slug, "discordbot"), nil) != tierReadOnly {
			t.Errorf("%s only reads the connected guild and must run at once", slug)
		}
	}
	if classifyTool(tool("DISCORDBOT_CREATE_MESSAGE", "discordbot"), nil) != tierConfirmStrict {
		t.Error("DISCORDBOT_CREATE_MESSAGE posts to Discord and must be tierConfirmStrict")
	}
}

func TestExecuteRunsOutlookCalendarReadsAndDirectWritesAtOnce(t *testing.T) {
	readSlugs := []string{
		"OUTLOOK_LIST_CALENDARS",
		"OUTLOOK_GET_MAILBOX_SETTINGS",
		"OUTLOOK_GET_CALENDAR_VIEW",
		"OUTLOOK_LIST_EVENTS",
		"OUTLOOK_GET_EVENT",
		"OUTLOOK_GET_CALENDAR_EVENT",
		"OUTLOOK_GET_CALENDAR_SCHEDULE",
	}
	for _, slug := range readSlugs {
		if classifyTool(tool(slug, "outlook"), nil) != tierReadOnly {
			t.Errorf("%s must be classified as tierReadOnly", slug)
		}
		provider, ran, err := executeForTest(t, slug, "outlook", map[string]any{})
		if err != nil || ran.Confirmation != nil || len(provider.executed) != 1 {
			t.Fatalf("%s: result=%+v err=%v executed=%v", slug, ran, err, provider.executed)
		}
	}
	workspaceWriteSlugs := []string{
		"OUTLOOK_CALENDAR_CREATE_EVENT",
		"OUTLOOK_UPDATE_CALENDAR_EVENT",
		"OUTLOOK_UPDATE_CALENDAR_EVENT_IN_CALENDAR",
	}
	for _, slug := range workspaceWriteSlugs {
		if classifyTool(tool(slug, "outlook"), nil) != tierWorkspaceWrite {
			t.Errorf("%s must be classified as tierWorkspaceWrite", slug)
		}
		provider, held, err := executeForTest(t, slug, "outlook", map[string]any{})
		if err != nil || held.Confirmation == nil || !held.Confirmation.Card.CanRemember || len(provider.executed) != 0 {
			t.Fatalf("%s on auto: result=%+v err=%v executed=%v", slug, held, err, provider.executed)
		}
		providerAllow, ran, err := executeForTestWithPolicy(t, tool(slug, "outlook"), externalsource.WritePolicyAlwaysAllow, map[string]any{})
		if err != nil || ran.Confirmation != nil || len(providerAllow.executed) != 1 {
			t.Fatalf("%s on always_allow: result=%+v err=%v executed=%v", slug, ran, err, providerAllow.executed)
		}
	}
	strictSlugs := []string{
		"OUTLOOK_CANCEL_EVENT",
		"OUTLOOK_CANCEL_CALENDAR_EVENT",
		"OUTLOOK_DELETE_CALENDAR_EVENT",
		"OUTLOOK_DELETE_CALENDAR_EVENT_FROM_SPECIFIC_CALENDAR",
		"OUTLOOK_MOVE_MESSAGE",
	}
	for _, slug := range strictSlugs {
		if classifyTool(tool(slug, "outlook"), nil) != tierConfirmStrict {
			t.Errorf("%s must be classified as tierConfirmStrict", slug)
		}
		provider, held, err := executeForTestWithPolicy(t, tool(slug, "outlook"), externalsource.WritePolicyAlwaysAllow, map[string]any{})
		if err != nil || held.Confirmation == nil || held.Confirmation.Card.CanRemember || len(provider.executed) != 0 {
			t.Fatalf("%s on always_allow must stay strictly confirmed: result=%+v err=%v executed=%v", slug, held, err, provider.executed)
		}
	}
}

func TestClassifyToolAnnotationsVerbsAndWritePolicies(t *testing.T) {
	boolPtr := func(v bool) *bool { return &v }

	// Unlisted tools without explicit readOnlyHint fail closed to
	// tierConfirmStrict rather than guessing read-only safety from leading verbs.
	for _, tc := range []struct {
		slug, toolkit string
		want          toolTier
	}{
		{"GITHUB_TEST_THE_PUSH_REPOSITORY_WEBHOOK", "github", tierConfirmStrict},
		{"LINEAR_LIST_WORKFLOW_STATES", "linear", tierConfirmStrict},
		{"GITHUB_LIST_REPOSITORY_BRANCHES", "github", tierConfirmStrict},
		{"NOTION_QUERY_DATABASE", "notion", tierConfirmStrict},
		{"GITHUB_GET_REPOSITORY_CONTENT", "github", tierConfirmStrict},
		{"LINEAR_FIND_OR_CREATE_ISSUE", "linear", tierWorkspaceWrite},
		{"LINEAR_CREATE_ISSUE", "linear", tierWorkspaceWrite},
		{"LINEAR_DELETE_ISSUE", "linear", tierConfirmStrict},
		{"GITHUB_MERGE_A_PULL_REQUEST", "github", tierConfirmStrict},
		{"GITHUB_FORCE_PUSH_BRANCH", "github", tierConfirmStrict},
		{"GMAIL_SEND_EMAIL", "gmail", tierConfirmStrict},
		{"GMAIL_BATCH_MODIFY_MESSAGES", "gmail", tierConfirmStrict},
		{"GOOGLECALENDAR_DELETE_EVENT", "googlecalendar", tierConfirmStrict},
		{"GOOGLEDRIVE_RESUMABLE_UPLOAD", "googledrive", tierConfirmStrict},
		{"OUTLOOK_CANCEL_EVENT", "outlook", tierConfirmStrict},
		{"OUTLOOK_MOVE_MESSAGE", "outlook", tierConfirmStrict},
		{"SLACK_SEND_MESSAGE", "slack", tierConfirmStrict},
		{"SLACK_CHAT_POST_MESSAGE", "slack", tierConfirmStrict},
		{"SLACK_UPLOAD_OR_CREATE_A_FILE_IN_SLACK", "slack", tierConfirmStrict},
		{"TWITTER_CREATE_TWEET", "twitter", tierConfirmStrict},
		{"CUSTOM_SEND_WEBHOOK", "custom", tierConfirmStrict},
		{"CUSTOM_PUBLISH_RELEASE", "custom", tierConfirmStrict},
		{"GITHUB_STAR_A_REPOSITORY_FOR_THE_AUTHENTICATED_USER", "github", tierConfirmStrict},
		{"STRIPE_CREATE_REFUND", "stripe", tierConfirmStrict},
	} {
		if got := classifyTool(tool(tc.slug, tc.toolkit), nil); got != tc.want {
			t.Errorf("classifyTool(%s) = %v, want %v", tc.slug, got, tc.want)
		}
	}

	// Paid async generation and visible reactions require workspace-write
	// confirmation rather than directWriteTools bypass.
	for _, tc := range []struct {
		slug, toolkit string
	}{
		{"FAL_AI_SUBMIT_ASYNC_JOB", "falai"},
		{"HIGGSFIELD_MCP_GENERATE_IMAGE", "higgsfield"},
		{"HIGGSFIELD_MCP_GENERATE_VIDEO", "higgsfield"},
		{"SLACK_ADD_REACTION_TO_AN_ITEM", "slack"},
	} {
		if got := classifyTool(tool(tc.slug, tc.toolkit), nil); got != tierWorkspaceWrite {
			t.Errorf("classifyTool(%s) = %v, want tierWorkspaceWrite", tc.slug, got)
		}
	}

	// GOOGLECALENDAR_BATCH_EVENTS fails closed to tierConfirmStrict whenever
	// operations are missing, empty, malformed, or include any DELETE.
	batchTool := tool("GOOGLECALENDAR_BATCH_EVENTS", "googlecalendar")
	for name, args := range map[string]map[string]any{
		"nil args":     nil,
		"empty ops":    {"operations": []any{}},
		"malformed op": {"operations": []any{"bad"}},
		"missing verb": {"operations": []any{map[string]any{"path": "/events"}}},
		"with delete": {
			"operations": []any{
				map[string]any{"method": "POST"},
				map[string]any{"method": "delete"},
			},
		},
		"dual key operations plus requests delete": {
			"operations": []any{
				map[string]any{"method": "POST"},
			},
			"requests": []any{
				map[string]any{"method": "DELETE", "event_id": "evt_1"},
			},
		},
		"dual key benign operations plus requests": {
			"operations": []any{
				map[string]any{"method": "POST"},
			},
			"requests": []any{
				map[string]any{"method": "PATCH"},
			},
		},
		"case variant key": {
			"operations": []any{map[string]any{"method": "POST"}},
			"Requests":   []any{map[string]any{"method": "DELETE"}},
		},
		"unknown top-level key": {
			"operations": []any{map[string]any{"method": "POST"}},
			"extra":      true,
		},
		"non-bool fail_fast": {
			"operations": []any{map[string]any{"method": "POST"}},
			"fail_fast":  "yes",
		},
		"case variant method key": {
			"operations": []any{
				map[string]any{"method": "POST", "Method": "DELETE"},
			},
		},
		"method override key": {
			"operations": []any{
				map[string]any{"method": "POST", "http_method": "DELETE"},
			},
		},
		"unknown http verb": {
			"operations": []any{
				map[string]any{"method": "PURGE"},
			},
		},
	} {
		if got := classifyTool(batchTool, args); got != tierConfirmStrict {
			t.Errorf("GOOGLECALENDAR_BATCH_EVENTS (%s) = %v, want tierConfirmStrict", name, got)
		}
	}
	for name, args := range map[string]map[string]any{
		"operations non-delete": {
			"operations": []any{
				map[string]any{"method": "POST"},
				map[string]any{"method": "PATCH"},
			},
			"fail_fast": true,
		},
		"requests non-delete": {
			"requests": []any{
				map[string]any{"method": "POST"},
			},
		},
	} {
		if got := classifyTool(batchTool, args); got != tierWorkspaceWrite {
			t.Errorf("GOOGLECALENDAR_BATCH_EVENTS (%s) = %v, want tierWorkspaceWrite", name, got)
		}
	}

	// Composio annotations: readOnlyHint promotes an unknown verb to read-only,
	// while destructiveHint=true always overrides readOnlyHint=true.
	annotatedRead := tool("LINEAR_INTROSPECT_SCHEMA", "linear")
	annotatedRead.Annotations = &composio.ToolAnnotations{ReadOnlyHint: boolPtr(true)}
	if got := classifyTool(annotatedRead, nil); got != tierReadOnly {
		t.Fatalf("readOnlyHint tool = %v, want tierReadOnly", got)
	}
	destructiveOverride := tool("LINEAR_INTROSPECT_SCHEMA", "linear")
	destructiveOverride.Annotations = &composio.ToolAnnotations{
		ReadOnlyHint:    boolPtr(true),
		DestructiveHint: boolPtr(true),
	}
	if got := classifyTool(destructiveOverride, nil); got != tierConfirmStrict {
		t.Fatalf("destructive override = %v, want tierConfirmStrict", got)
	}

	// Policy gating on workspace writes: auto -> card with can_remember=true;
	// always_allow -> runs immediately; always_ask -> card with can_remember=false.
	issueTool := tool("LINEAR_CREATE_ISSUE", "linear")
	issueArgs := map[string]any{"team_id": "ENG", "title": "Fix bug", "description": "Details"}
	pAuto, resAuto, err := executeForTestWithPolicy(t, issueTool, externalsource.WritePolicyAuto, issueArgs)
	if err != nil || resAuto.Confirmation == nil || !resAuto.Confirmation.Card.CanRemember || len(pAuto.executed) != 0 {
		t.Fatalf("auto workspace write: res=%+v err=%v executed=%v", resAuto, err, pAuto.executed)
	}
	if resAuto.Confirmation.Card.Title != "Create Linear issue: Fix bug" {
		t.Fatalf("unexpected Linear card title: %q", resAuto.Confirmation.Card.Title)
	}
	pAllow, resAllow, err := executeForTestWithPolicy(t, issueTool, externalsource.WritePolicyAlwaysAllow, issueArgs)
	if err != nil || resAllow.Confirmation != nil || len(pAllow.executed) != 1 {
		t.Fatalf("always_allow workspace write: res=%+v err=%v executed=%v", resAllow, err, pAllow.executed)
	}
	pAsk, resAsk, err := executeForTestWithPolicy(t, issueTool, externalsource.WritePolicyAlwaysAsk, issueArgs)
	if err != nil || resAsk.Confirmation == nil || resAsk.Confirmation.Card.CanRemember || len(pAsk.executed) != 0 {
		t.Fatalf("always_ask workspace write: res=%+v err=%v executed=%v", resAsk, err, pAsk.executed)
	}

	// Strict confirm tools NEVER run automatically and NEVER offer can_remember,
	// even when write_policy is always_allow.
	sendTool := tool("GMAIL_SEND_EMAIL", "gmail")
	pStrict, resStrict, err := executeForTestWithPolicy(t, sendTool, externalsource.WritePolicyAlwaysAllow, map[string]any{
		"recipient_email": "bob@example.test", "subject": "Hi", "body": "Hello",
	})
	if err != nil || resStrict.Confirmation == nil || resStrict.Confirmation.Card.CanRemember || len(pStrict.executed) != 0 {
		t.Fatalf("strict confirm under always_allow: res=%+v err=%v executed=%v", resStrict, err, pStrict.executed)
	}

	// Unlisted tools with read-like leading verbs (such as TEST triggering a
	// webhook delivery) never auto-run, even under always_allow.
	webhookTool := tool("GITHUB_TEST_THE_PUSH_REPOSITORY_WEBHOOK", "github")
	pWebhook, resWebhook, err := executeForTestWithPolicy(t, webhookTool, externalsource.WritePolicyAlwaysAllow, map[string]any{
		"owner": "acme", "repo": "api", "hook_id": 1,
	})
	if err != nil || resWebhook.Confirmation == nil || resWebhook.Confirmation.Card.CanRemember || len(pWebhook.executed) != 0 {
		t.Fatalf("unlisted webhook test tool under always_allow: res=%+v err=%v executed=%v", resWebhook, err, pWebhook.executed)
	}

	// Direct writes are held under always_ask without remember.
	draftTool := tool("GMAIL_CREATE_EMAIL_DRAFT", "gmail")
	pDraftAsk, resDraftAsk, err := executeForTestWithPolicy(t, draftTool, externalsource.WritePolicyAlwaysAsk, map[string]any{})
	if err != nil || resDraftAsk.Confirmation == nil || resDraftAsk.Confirmation.Card.CanRemember || len(pDraftAsk.executed) != 0 {
		t.Fatalf("direct write under always_ask: res=%+v err=%v executed=%v", resDraftAsk, err, pDraftAsk.executed)
	}
}

func TestExecuteRefusesAnUnknownCallTooLargeForItsCard(t *testing.T) {
	provider, held, err := executeForTest(t, "GITHUB_STAR_A_REPOSITORY_FOR_THE_AUTHENTICATED_USER", "github", map[string]any{"repo": strings.Repeat("x", maxCardInput)})
	var domain *Error
	if !errors.As(err, &domain) || domain.Code != "invalid_input" || held.Confirmation != nil || len(provider.executed) != 0 {
		t.Fatalf("result=%+v err=%v executed=%v", held, err, provider.executed)
	}
}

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

func TestClassifyGitHubGraphQLCommitTreeAndReviewers(t *testing.T) {
	t.Parallel()
	boolPtr := func(v bool) *bool { return &v }

	// GITHUB_RUN_GRAPH_QL_QUERY and LINEAR_RUN_QUERY_OR_MUTATION: pure AST
	// queries classify as tierReadOnly even when the generic GraphQL executor
	// carries a coarse tool-level destructiveHint=true.
	pureQueries := map[string]string{
		"shorthand":   "{ viewer { login } }",
		"named":       "query Viewer { viewer { login } }",
		"fragment":    "query V { viewer { ...U } } fragment U on User { login }",
		"two queries": "query A { viewer { login } } query B { rateLimit { remaining } }",
	}
	for _, gqlSpec := range []struct {
		slug, toolkit, argKey string
	}{
		{githubGraphQLTool, "github", "query"},
		{linearGraphQLTool, "linear", "query_or_mutation"},
	} {
		plainTool := tool(gqlSpec.slug, gqlSpec.toolkit)
		destructiveTool := tool(gqlSpec.slug, gqlSpec.toolkit)
		destructiveTool.Annotations = &composio.ToolAnnotations{DestructiveHint: boolPtr(true)}
		for name, query := range pureQueries {
			args := map[string]any{gqlSpec.argKey: query}
			if got := classifyTool(plainTool, args); got != tierReadOnly {
				t.Errorf("%s (%s) = %v, want tierReadOnly", gqlSpec.slug, name, got)
			}
			if got := classifyTool(destructiveTool, args); got != tierReadOnly {
				t.Errorf("%s (%s, destructiveHint=true) = %v, want tierReadOnly", gqlSpec.slug, name, got)
			}
			provider, ran, err := executeForTestWithPolicy(t, destructiveTool, externalsource.WritePolicyAlwaysAsk, args)
			if err != nil || ran.Confirmation != nil || len(provider.executed) != 1 {
				t.Fatalf("%s (%s, destructiveHint=true) should execute read-only query immediately: res=%+v err=%v executed=%v", gqlSpec.slug, name, ran, err, provider.executed)
			}
		}

		// Any mutation, subscription, mixed document, fragment-only, empty,
		// non-string, missing, or invalid GraphQL document MUST fail closed to
		// tierConfirmStrict even when readOnlyHint=true.
		readHintTool := tool(gqlSpec.slug, gqlSpec.toolkit)
		readHintTool.Annotations = &composio.ToolAnnotations{ReadOnlyHint: boolPtr(true)}
		unsafeDocs := map[string]map[string]any{
			"mutation":      {gqlSpec.argKey: `mutation { closeIssue(input:{issueId:"1"}) { clientMutationId } }`},
			"subscription":  {gqlSpec.argKey: `subscription { issueUpdated { id } }`},
			"mixed":         {gqlSpec.argKey: `query Q { viewer { login } } mutation M { closeIssue(input:{issueId:"1"}) { clientMutationId } }`},
			"fragment only": {gqlSpec.argKey: `fragment U on User { login }`},
			"empty string":  {gqlSpec.argKey: ""},
			"whitespace":    {gqlSpec.argKey: "   \n\t  "},
			"non-string":    {gqlSpec.argKey: map[string]any{"query": "{ viewer { login } }"}},
			"missing key":   {},
			"invalid":       {gqlSpec.argKey: "not valid graphql {{{"},
		}
		for name, args := range unsafeDocs {
			if got := classifyTool(readHintTool, args); got != tierConfirmStrict {
				t.Errorf("%s (%s, readOnlyHint=true) = %v, want tierConfirmStrict", gqlSpec.slug, name, got)
			}
			if got := classifyTool(destructiveTool, args); got != tierConfirmStrict {
				t.Errorf("%s (%s, destructiveHint=true) = %v, want tierConfirmStrict", gqlSpec.slug, name, got)
			}
		}
	}

	// GITHUB_COMMIT_MULTIPLE_FILES: argument-aware classification (coarse
	// tool-level destructiveHint=true is overridden by strict argument checks,
	// matching GraphQL handling).
	commitTool := tool("GITHUB_COMMIT_MULTIPLE_FILES", "github")
	commitDestructive := tool("GITHUB_COMMIT_MULTIPLE_FILES", "github")
	commitDestructive.Annotations = &composio.ToolAnnotations{DestructiveHint: boolPtr(true)}

	safeCommitCases := map[string]map[string]any{
		"pure upsert on feature branch": {
			"owner": "acme", "repo": "api", "branch": "feat/a", "message": "Add doc",
			"upserts": []any{map[string]any{"path": "docs/a.md", "content": "hello"}},
		},
		"upsert with max_retries and base_branch main": {
			"owner": "acme", "repo": "api", "branch": "feat/b", "base_branch": "main",
			"max_retries": float64(3), "force": false, "message": "Update",
			"upserts": []any{map[string]any{"path": "src/app.ts", "content": "export const x = 1;"}},
		},
		"upsert plus ordinary file delete on feature branch": {
			"owner": "acme", "repo": "api", "branch": "refactor/cleanup", "max_retries": 2,
			"upserts": []any{map[string]any{"path": "src/new.ts", "content": "new"}},
			"deletes": []any{"src/old.ts", map[string]any{"path": "docs/deprecated.md"}},
		},
		"ordinary delete only on feature branch": {
			"owner": "acme", "repo": "api", "branch": "chore/prune-old",
			"deletes": []any{"docs/obsolete.md"},
		},
	}
	for name, args := range safeCommitCases {
		if got := classifyTool(commitTool, args); got != tierWorkspaceWrite {
			t.Errorf("GITHUB_COMMIT_MULTIPLE_FILES (%s) = %v, want tierWorkspaceWrite", name, got)
		}
		if got := classifyTool(commitDestructive, args); got != tierWorkspaceWrite {
			t.Errorf("GITHUB_COMMIT_MULTIPLE_FILES (%s, destructiveHint=true) = %v, want tierWorkspaceWrite", name, got)
		}
		pAuto, resAuto, err := executeForTestWithPolicy(t, commitDestructive, externalsource.WritePolicyAuto, args)
		if err != nil || resAuto.Confirmation == nil || !resAuto.Confirmation.Card.CanRemember || len(pAuto.executed) != 0 {
			t.Fatalf("GITHUB_COMMIT_MULTIPLE_FILES (%s) under auto: res=%+v err=%v executed=%v", name, resAuto, err, pAuto.executed)
		}
		pAllow, resAllow, err := executeForTestWithPolicy(t, commitDestructive, externalsource.WritePolicyAlwaysAllow, args)
		if err != nil || resAllow.Confirmation != nil || len(pAllow.executed) != 1 {
			t.Fatalf("GITHUB_COMMIT_MULTIPLE_FILES (%s) under always_allow: res=%+v err=%v executed=%v", name, resAllow, err, pAllow.executed)
		}
	}

	unsafeCommitCases := map[string]map[string]any{
		"missing branch": {
			"owner": "acme", "repo": "api",
			"upserts": []any{map[string]any{"path": "a.txt", "content": "ok"}},
		},
		"branch main": {
			"owner": "acme", "repo": "api", "branch": "main",
			"upserts": []any{map[string]any{"path": "a.txt", "content": "ok"}},
		},
		"branch MAIN uppercase": {
			"owner": "acme", "repo": "api", "branch": "MAIN",
			"upserts": []any{map[string]any{"path": "a.txt", "content": "ok"}},
		},
		"branch master": {
			"owner": "acme", "repo": "api", "branch": "master",
			"upserts": []any{map[string]any{"path": "a.txt", "content": "ok"}},
		},
		"branch HEAD": {
			"owner": "acme", "repo": "api", "branch": "HEAD",
			"upserts": []any{map[string]any{"path": "a.txt", "content": "ok"}},
		},
		"branch refs/tags": {
			"owner": "acme", "repo": "api", "branch": "refs/tags/v1.0.0",
			"upserts": []any{map[string]any{"path": "a.txt", "content": "ok"}},
		},
		"branch tags prefix": {
			"owner": "acme", "repo": "api", "branch": "tags/v1.0.0",
			"upserts": []any{map[string]any{"path": "a.txt", "content": "ok"}},
		},
		"branch leading hyphen": {
			"owner": "acme", "repo": "api", "branch": "-evil",
			"upserts": []any{map[string]any{"path": "a.txt", "content": "ok"}},
		},
		"branch bidi rlo": {
			"owner": "acme", "repo": "api", "branch": "feat/\u202eniam",
			"upserts": []any{map[string]any{"path": "a.txt", "content": "ok"}},
		},
		"force true": {
			"owner": "acme", "repo": "api", "branch": "feat/a", "force": true,
			"upserts": []any{map[string]any{"path": "a.txt", "content": "ok"}},
		},
		"max_retries negative": {
			"owner": "acme", "repo": "api", "branch": "feat/a", "max_retries": -1,
			"upserts": []any{map[string]any{"path": "a.txt", "content": "ok"}},
		},
		"max_retries too large": {
			"owner": "acme", "repo": "api", "branch": "feat/a", "max_retries": 11,
			"upserts": []any{map[string]any{"path": "a.txt", "content": "ok"}},
		},
		"max_retries fractional": {
			"owner": "acme", "repo": "api", "branch": "feat/a", "max_retries": 1.5,
			"upserts": []any{map[string]any{"path": "a.txt", "content": "ok"}},
		},
		"max_retries string": {
			"owner": "acme", "repo": "api", "branch": "feat/a", "max_retries": "3",
			"upserts": []any{map[string]any{"path": "a.txt", "content": "ok"}},
		},
		"max_retries bool": {
			"owner": "acme", "repo": "api", "branch": "feat/a", "max_retries": true,
			"upserts": []any{map[string]any{"path": "a.txt", "content": "ok"}},
		},
		"delete workflow file": {
			"owner": "acme", "repo": "api", "branch": "feat/a",
			"deletes": []any{".github/workflows/ci.yml"},
		},
		"delete workflow file uppercase trailing dot": {
			"owner": "acme", "repo": "api", "branch": "feat/a",
			"deletes": []any{".GITHUB./WORKFLOWS/deploy.yml"},
		},
		"delete github action": {
			"owner": "acme", "repo": "api", "branch": "feat/a",
			"deletes": []any{".github/actions/setup/action.yml"},
		},
		"delete CODEOWNERS": {
			"owner": "acme", "repo": "api", "branch": "feat/a",
			"deletes": []any{".github/CODEOWNERS"},
		},
		"delete root CODEOWNERS": {
			"owner": "acme", "repo": "api", "branch": "feat/a",
			"deletes": []any{"CODEOWNERS"},
		},
		"delete evolution guard": {
			"owner": "acme", "repo": "api", "branch": "feat/a",
			"deletes": []any{"evolution/guards/wave5-round41-security-lock-ratchet.mjs"},
		},
		"delete git metadata": {
			"owner": "acme", "repo": "api", "branch": "feat/a",
			"deletes": []any{".git/config"},
		},
		"delete LICENSE": {
			"owner": "acme", "repo": "api", "branch": "feat/a",
			"deletes": []any{"LICENSE"},
		},
		"delete NOTICE": {
			"owner": "acme", "repo": "api", "branch": "feat/a",
			"deletes": []any{"NOTICE"},
		},
		"delete SECURITY.md": {
			"owner": "acme", "repo": "api", "branch": "feat/a",
			"deletes": []any{"SECURITY.md"},
		},
		"delete traversal path": {
			"owner": "acme", "repo": "api", "branch": "feat/a",
			"deletes": []any{"../outside.txt"},
		},
		"upsert traversal path": {
			"owner": "acme", "repo": "api", "branch": "feat/a",
			"upserts": []any{map[string]any{"path": "a/../b.txt", "content": "ok"}},
		},
		"upsert absolute path": {
			"owner": "acme", "repo": "api", "branch": "feat/a",
			"upserts": []any{map[string]any{"path": "/etc/passwd", "content": "ok"}},
		},
		"upsert backslash path": {
			"owner": "acme", "repo": "api", "branch": "feat/a",
			"upserts": []any{map[string]any{"path": `dir\file.txt`, "content": "ok"}},
		},
		"upsert nul byte path": {
			"owner": "acme", "repo": "api", "branch": "feat/a",
			"upserts": []any{map[string]any{"path": "a/\x00b.txt", "content": "ok"}},
		},
		"unknown top-level key files": {
			"owner": "acme", "repo": "api", "branch": "feat/a",
			"files": []any{map[string]any{"path": "a.txt", "content": "ok"}},
		},
		"empty upserts": {
			"owner": "acme", "repo": "api", "branch": "feat/a", "upserts": []any{},
		},
	}
	for name, args := range unsafeCommitCases {
		if got := classifyTool(commitTool, args); got != tierConfirmStrict {
			t.Errorf("GITHUB_COMMIT_MULTIPLE_FILES (%s) = %v, want tierConfirmStrict", name, got)
		}
		if got := classifyTool(commitDestructive, args); got != tierConfirmStrict {
			t.Errorf("GITHUB_COMMIT_MULTIPLE_FILES (%s, destructiveHint=true) = %v, want tierConfirmStrict", name, got)
		}
	}

	// GITHUB_DELETE_A_REFERENCE and GITHUB_DELETE_BRANCH: non-default branches
	// qualify as tierWorkspaceWrite (even with destructiveHint=true); default
	// branches, tags, pull/notes refs, and unknown keys stay tierConfirmStrict.
	delRefTool := tool("GITHUB_DELETE_A_REFERENCE", "github")
	delRefTool.Annotations = &composio.ToolAnnotations{DestructiveHint: boolPtr(true)}
	for name, args := range map[string]map[string]any{
		"heads non-default":      {"owner": "oldwinter", "repo": "linger", "ref": "heads/feat/lx-661"},
		"refs/heads non-default": {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/fix/approval-tier"},
	} {
		if got := classifyTool(delRefTool, args); got != tierWorkspaceWrite {
			t.Errorf("GITHUB_DELETE_A_REFERENCE (%s) = %v, want tierWorkspaceWrite", name, got)
		}
		pAuto, resAuto, err := executeForTestWithPolicy(t, delRefTool, externalsource.WritePolicyAuto, args)
		if err != nil || resAuto.Confirmation == nil || !resAuto.Confirmation.Card.CanRemember || len(pAuto.executed) != 0 {
			t.Fatalf("GITHUB_DELETE_A_REFERENCE (%s) under auto: res=%+v err=%v executed=%v", name, resAuto, err, pAuto.executed)
		}
		if resAuto.Confirmation.Card.Autonomy == nil || resAuto.Confirmation.Card.Autonomy.IrreversibleBoundary != "" || resAuto.Confirmation.Card.Autonomy.RiskTier != "medium" {
			t.Fatalf("GITHUB_DELETE_A_REFERENCE (%s) unexpected autonomy: %+v", name, resAuto.Confirmation.Card.Autonomy)
		}
		pAllow, resAllow, err := executeForTestWithPolicy(t, delRefTool, externalsource.WritePolicyAlwaysAllow, args)
		if err != nil || resAllow.Confirmation != nil || len(pAllow.executed) != 1 {
			t.Fatalf("GITHUB_DELETE_A_REFERENCE (%s) under always_allow: res=%+v err=%v executed=%v", name, resAllow, err, pAllow.executed)
		}
	}
	for name, args := range map[string]map[string]any{
		"heads/main":         {"owner": "oldwinter", "repo": "linger", "ref": "heads/main"},
		"refs/heads/MAIN":    {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/MAIN"},
		"heads/master":       {"owner": "oldwinter", "repo": "linger", "ref": "heads/master"},
		"refs/heads/HEAD":    {"owner": "oldwinter", "repo": "linger", "ref": "refs/heads/HEAD"},
		"tags/v1.0.0":        {"owner": "oldwinter", "repo": "linger", "ref": "tags/v1.0.0"},
		"refs/tags/v1.0.0":   {"owner": "oldwinter", "repo": "linger", "ref": "refs/tags/v1.0.0"},
		"refs/pull/42/head":  {"owner": "oldwinter", "repo": "linger", "ref": "refs/pull/42/head"},
		"refs/notes/commits": {"owner": "oldwinter", "repo": "linger", "ref": "refs/notes/commits"},
		"bare branch":        {"owner": "oldwinter", "repo": "linger", "ref": "feat/x"},
		"extra key":          {"owner": "oldwinter", "repo": "linger", "ref": "heads/feat/x", "force": true},
	} {
		if got := classifyTool(delRefTool, args); got != tierConfirmStrict {
			t.Errorf("unsafe GITHUB_DELETE_A_REFERENCE (%s) = %v, want tierConfirmStrict", name, got)
		}
		pStrict, resStrict, err := executeForTestWithPolicy(t, delRefTool, externalsource.WritePolicyAlwaysAllow, args)
		if err != nil || resStrict.Confirmation == nil || resStrict.Confirmation.Card.CanRemember || len(pStrict.executed) != 0 {
			t.Fatalf("unsafe GITHUB_DELETE_A_REFERENCE (%s) under always_allow must stay held: res=%+v err=%v executed=%v", name, resStrict, err, pStrict.executed)
		}
		if resStrict.Confirmation.Card.Autonomy == nil || resStrict.Confirmation.Card.Autonomy.IrreversibleBoundary != "destructive_delete" {
			t.Fatalf("unsafe GITHUB_DELETE_A_REFERENCE (%s) must keep destructive_delete boundary: %+v", name, resStrict.Confirmation.Card.Autonomy)
		}
	}

	delBranchTool := tool("GITHUB_DELETE_BRANCH", "github")
	delBranchTool.Annotations = &composio.ToolAnnotations{DestructiveHint: boolPtr(true)}
	if got := classifyTool(delBranchTool, map[string]any{"owner": "oldwinter", "repo": "linger", "branch": "feat/cleanup"}); got != tierWorkspaceWrite {
		t.Fatalf("GITHUB_DELETE_BRANCH safe = %v, want tierWorkspaceWrite", got)
	}
	for name, args := range map[string]map[string]any{
		"main":         {"owner": "oldwinter", "repo": "linger", "branch": "main"},
		"master":       {"owner": "oldwinter", "repo": "linger", "branch": "MASTER"},
		"refs/tags/v1": {"owner": "oldwinter", "repo": "linger", "branch": "refs/tags/v1"},
		"extra key":    {"owner": "oldwinter", "repo": "linger", "branch": "feat/cleanup", "force": true},
	} {
		if got := classifyTool(delBranchTool, args); got != tierConfirmStrict {
			t.Errorf("unsafe GITHUB_DELETE_BRANCH (%s) = %v, want tierConfirmStrict", name, got)
		}
	}

	// GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS requires an explicit safe non-default branch.
	fileTool := tool("GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS", "github")
	if got := classifyTool(fileTool, map[string]any{
		"owner": "oldwinter", "repo": "linger", "path": "docs/guide.md", "branch": "feat/docs", "message": "docs: update", "content": "aGVsbG8=",
	}); got != tierWorkspaceWrite {
		t.Fatalf("GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS safe feature branch = %v, want tierWorkspaceWrite", got)
	}
	for name, args := range map[string]map[string]any{
		"omitted branch": {"owner": "oldwinter", "repo": "linger", "path": "docs/guide.md", "message": "docs", "content": "aGVsbG8="},
		"main branch":    {"owner": "oldwinter", "repo": "linger", "path": "docs/guide.md", "branch": "main", "message": "docs", "content": "aGVsbG8="},
		"MASTER branch":  {"owner": "oldwinter", "repo": "linger", "path": "docs/guide.md", "branch": "MASTER", "message": "docs", "content": "aGVsbG8="},
		"HEAD branch":    {"owner": "oldwinter", "repo": "linger", "path": "docs/guide.md", "branch": "HEAD", "message": "docs", "content": "aGVsbG8="},
		"traversal path": {"owner": "oldwinter", "repo": "linger", "path": "../escape.md", "branch": "feat/docs", "message": "docs", "content": "aGVsbG8="},
		"unknown key":    {"owner": "oldwinter", "repo": "linger", "path": "docs/guide.md", "branch": "feat/docs", "unexpected": true},
	} {
		if got := classifyTool(fileTool, args); got != tierConfirmStrict {
			t.Errorf("unsafe GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS (%s) = %v, want tierConfirmStrict", name, got)
		}
	}

	// GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM is a workspace write unless destructiveHint=true.
	if got := classifyTool(tool("GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM", "github"), nil); got != tierWorkspaceWrite {
		t.Errorf("GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM = %v, want tierWorkspaceWrite", got)
	}
	syncDestructive := tool("GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM", "github")
	syncDestructive.Annotations = &composio.ToolAnnotations{DestructiveHint: boolPtr(true)}
	if got := classifyTool(syncDestructive, nil); got != tierConfirmStrict {
		t.Errorf("GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM with destructiveHint = %v, want tierConfirmStrict", got)
	}

	// GITHUB_REQUEST_REVIEWERS_FOR_A_PULL_REQUEST stays strict.
	if got := classifyTool(tool("GITHUB_REQUEST_REVIEWERS_FOR_A_PULL_REQUEST", "github"), nil); got != tierConfirmStrict {
		t.Errorf("GITHUB_REQUEST_REVIEWERS_FOR_A_PULL_REQUEST = %v, want tierConfirmStrict", got)
	}

	// Discord readTools respects destructiveHint=true.
	discordDestructive := tool("DISCORDBOT_LIST_GUILD_SCHEDULED_EVENTS", "discordbot")
	discordDestructive.Annotations = &composio.ToolAnnotations{DestructiveHint: boolPtr(true)}
	if got := classifyTool(discordDestructive, map[string]any{"guild_id": "g1"}); got != tierConfirmStrict {
		t.Fatalf("DISCORDBOT_LIST_GUILD_SCHEDULED_EVENTS with destructiveHint = %v, want tierConfirmStrict", got)
	}
}
