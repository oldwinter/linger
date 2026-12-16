package eventupgrade

import (
	"testing"
	"time"
)

func intPtr(v int) *int { return &v }

func TestAnalyzeGitHubPRCIPollingRequiresConnectedSource(t *testing.T) {
	t.Parallel()

	routine := RoutineSnapshot{
		ID:          "rt_gh_1",
		Name:        "Check PR 42",
		Instruction: "Check oldwinter/linger#42 CI status and review comments",
		Cadence:     CadenceSnapshot{Kind: "every_n_minutes", Timezone: "Asia/Shanghai", IntervalMinutes: intPtr(10)},
		Enabled:     true,
	}

	// Without any connected GitHub source, advisor stays quiet.
	if got := Analyze(routine, ConnectedSources{}); got != nil {
		t.Fatalf("expected nil suggestion when GitHub is not connected, got %+v", got)
	}

	// With an enabled GitHub webhook, advisor recommends real-time PR event trigger.
	sources := ConnectedSources{
		Webhooks: []ConnectedWebhook{{ID: "wh_0123456789abcdef", Name: "GitHub Main", Adapter: "github", Enabled: true}},
	}
	got := Analyze(routine, sources)
	if got == nil {
		t.Fatal("expected GitHub PR upgrade suggestion")
	}
	if got.ReasonCode != ReasonGitHubPRPolling {
		t.Fatalf("reason_code = %q, want %q", got.ReasonCode, ReasonGitHubPRPolling)
	}
	if got.WaitEventSource != "github" || got.WaitEventKey != "oldwinter/linger#42" {
		t.Fatalf("wait target = (%q, %q), want (github, oldwinter/linger#42)", got.WaitEventSource, got.WaitEventKey)
	}
	if got.EstimatedDailyRunsSaved != 144 {
		t.Fatalf("estimated_daily_runs_saved = %d, want 144", got.EstimatedDailyRunsSaved)
	}
	if got.RecommendedEventRule.Source != "github" || got.RecommendedEventRule.Subject != "oldwinter/linger#42" {
		t.Fatalf("unexpected wave 3A rule descriptor: %+v", got.RecommendedEventRule)
	}
}

func TestAnalyzeGitHubWorkflowRunAndRepoCLI(t *testing.T) {
	t.Parallel()

	sources := ConnectedSources{
		ExternalApps: []ConnectedExternalApp{{ID: "ec_1", Provider: "github", Status: "active"}},
	}

	ciRoutine := RoutineSnapshot{
		ID:              "rt_ci_1",
		Name:            "Watch CI run",
		Instruction:     "Inspect https://github.com/oldwinter/linger/actions/runs/987654321 and report failures",
		PrecheckCommand: "gh run view 987654321",
		Cadence:         CadenceSnapshot{Kind: "cron", Timezone: "UTC", CronExpression: "*/15 * * * *"},
		Enabled:         true,
	}
	gotCI := Analyze(ciRoutine, sources)
	if gotCI == nil || gotCI.ReasonCode != ReasonGitHubCIPolling {
		t.Fatalf("expected github_ci_polling, got %+v", gotCI)
	}
	if gotCI.WaitEventKey != "oldwinter/linger#run:987654321" {
		t.Fatalf("wait_event_key = %q", gotCI.WaitEventKey)
	}
	if gotCI.EstimatedDailyRunsSaved != 96 {
		t.Fatalf("estimated_daily_runs_saved = %d, want 96", gotCI.EstimatedDailyRunsSaved)
	}

	repoRoutine := RoutineSnapshot{
		ID:              "rt_repo_1",
		Name:            "PR inbox",
		PrecheckCommand: "gh pr list --repo oldwinter/linger",
		Instruction:     "Summarize open PRs",
		Cadence:         CadenceSnapshot{Kind: "every_n_minutes", Timezone: "UTC", IntervalMinutes: intPtr(60)},
		Enabled:         true,
	}
	gotRepo := Analyze(repoRoutine, sources)
	if gotRepo == nil || gotRepo.ReasonCode != ReasonGitHubRepoPolling {
		t.Fatalf("expected github_repo_polling, got %+v", gotRepo)
	}
	if gotRepo.WaitEventKey != "oldwinter/linger" || len(gotRepo.RecommendedEventRule.In) != 1 || gotRepo.RecommendedEventRule.In[0] != "oldwinter/linger" {
		t.Fatalf("unexpected repo suggestion: %+v", gotRepo)
	}
}

func TestAnalyzeWebhookRedactsRawIDAndMatchesByNameOrAdapter(t *testing.T) {
	t.Parallel()

	sources := ConnectedSources{
		Webhooks: []ConnectedWebhook{
			{ID: "wh_abcdef0123456789", Name: "Deploy Alerts", Adapter: "stripe", Enabled: true},
		},
	}
	routine := RoutineSnapshot{
		ID:          "rt_wh_1",
		Name:        "Poll Deploy Alerts",
		Instruction: "Check Deploy Alerts webhook deliveries for new failures",
		Cadence:     CadenceSnapshot{Kind: "every_n_minutes", Timezone: "UTC", IntervalMinutes: intPtr(30)},
		Enabled:     true,
	}
	got := Analyze(routine, sources)
	if got == nil || got.ReasonCode != ReasonWebhookSourcePolling {
		t.Fatalf("expected webhook_source_polling, got %+v", got)
	}
	if got.WaitEventSource != "webhook" || got.WaitEventKey != "hook:deploy-alerts" {
		t.Fatalf("unexpected webhook wait key: (%q, %q)", got.WaitEventSource, got.WaitEventKey)
	}
	if got.RecommendedEventRule.WebhookID != "" {
		t.Fatalf("raw webhook_id must not leak into advisor suggestion: %q", got.RecommendedEventRule.WebhookID)
	}
}

func TestAnalyzeConnectedExternalChannelAndApps(t *testing.T) {
	t.Parallel()

	sources := ConnectedSources{
		ExternalApps: []ConnectedExternalApp{
			{ID: "ec_slack", Provider: "slack", Status: "active", RemoteTeamName: "AcmeEng"},
			{ID: "ec_gmail", Provider: "gmail", Status: "expired"},
		},
		IMChannels: []ConnectedIMChannel{
			{ID: "im_1", Provider: "wechat", Enabled: true, RuntimeStatus: "connected"},
		},
	}

	slackRoutine := RoutineSnapshot{
		ID:          "rt_slack",
		Name:        "Slack triage",
		Instruction: "Poll Slack messages in AcmeEng every 20m",
		Cadence:     CadenceSnapshot{Kind: "every_n_minutes", Timezone: "UTC", IntervalMinutes: intPtr(20)},
		Enabled:     true,
	}
	gotSlack := Analyze(slackRoutine, sources)
	if gotSlack == nil || gotSlack.ReasonCode != ReasonConnectedChannelPoller || gotSlack.WaitEventKey != "slack" {
		t.Fatalf("expected slack channel upgrade suggestion, got %+v", gotSlack)
	}

	// Expired Gmail connection must NOT produce an upgrade suggestion.
	gmailRoutine := RoutineSnapshot{
		ID:          "rt_gmail",
		Name:        "Gmail check",
		Instruction: "Check Gmail inbox via teamhub mail",
		Cadence:     CadenceSnapshot{Kind: "every_n_minutes", Timezone: "UTC", IntervalMinutes: intPtr(30)},
		Enabled:     true,
	}
	if got := Analyze(gmailRoutine, sources); got != nil {
		t.Fatalf("expected nil suggestion for expired Gmail connection, got %+v", got)
	}

	if rule := gotSlack.RecommendedEventRule; rule.Source != "slack" || rule.Event != "mention" || rule.Subject != "" {
		t.Fatalf("unexpected Slack listener rule: %+v", rule)
	}
	for _, provider := range []string{"wechat", "telegram", "discord", "feishu"} {
		sources.IMChannels[0].Provider = provider
		routine := RoutineSnapshot{
			Name: provider, Instruction: "Poll new " + provider + " messages every 10 minutes",
			Cadence: CadenceSnapshot{Kind: "every_n_minutes", Timezone: "UTC", IntervalMinutes: intPtr(10)},
			Enabled: true,
		}
		if got := Analyze(routine, sources); got != nil {
			t.Errorf("unsupported %s listener suggested: %+v", provider, got)
		}
	}
}

func TestAnalyzeSkipsDismissedDisabledNonPollingAndAdaptsTarget(t *testing.T) {
	t.Parallel()

	sources := ConnectedSources{
		Webhooks: []ConnectedWebhook{{ID: "wh_1111222233334444", Name: "GH", Adapter: "github", Enabled: true}},
	}
	base := RoutineSnapshot{
		ID:          "rt_1",
		Name:        "Check PR",
		Instruction: "Check oldwinter/linger#7",
		Cadence:     CadenceSnapshot{Kind: "every_n_minutes", Timezone: "UTC", IntervalMinutes: intPtr(10)},
		Enabled:     true,
	}

	dismissed := base
	dismissed.EventUpgradeDismissed = true
	if got := Analyze(dismissed, sources); got != nil {
		t.Fatalf("dismissed routine should not suggest upgrade: %+v", got)
	}

	disabled := base
	disabled.Enabled = false
	if got := Analyze(disabled, sources); got != nil {
		t.Fatalf("disabled routine should not suggest upgrade: %+v", got)
	}

	onceWait := base
	onceWait.Cadence = CadenceSnapshot{Kind: "once_wait", Timezone: "UTC"}
	if got := Analyze(onceWait, sources); got != nil {
		t.Fatalf("once_wait routine should not suggest upgrade: %+v", got)
	}

	suggestion := Analyze(base, sources)
	if suggestion == nil {
		t.Fatal("expected suggestion for base routine")
	}
	now := time.Date(2026, 12, 15, 9, 0, 0, 0, time.UTC)
	compiled := DefaultAdapter.Compile(*suggestion, now)
	if compiled.WaitEventSource != "github" || compiled.WaitEventKey != "oldwinter/linger#7" {
		t.Fatalf("unexpected compiled target: %+v", compiled)
	}
	if !compiled.Deadline.Equal(now.Add(DefaultUpgradeWaitTTL)) {
		t.Fatalf("deadline = %v, want %v", compiled.Deadline, now.Add(DefaultUpgradeWaitTTL))
	}
}
