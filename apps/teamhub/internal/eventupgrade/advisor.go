// Package eventupgrade implements the fork-exclusive Schedule-to-Event Upgrade
// Advisor. It inspects polling Automations against the owner's live connected
// external sources (GitHub, Linear, Webhooks, and connected Apps/IM Channels)
// and advises switching to real-time event triggers while maintaining a clean,
// conflict-free interface boundary with Wave 3A's persistent `--on` listener
// parser.
package eventupgrade

import (
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"
	"unicode"
)

// ReasonCode is the structured machine-readable reason why an upgrade is advised.
type ReasonCode string

// Structured ReasonCode values emitted by the Schedule-to-Event upgrade advisor.
const (
	ReasonGitHubPRPolling        ReasonCode = "github_pr_polling"
	ReasonGitHubCIPolling        ReasonCode = "github_ci_polling"
	ReasonGitHubRepoPolling      ReasonCode = "github_repo_polling"
	ReasonLinearIssuePolling     ReasonCode = "linear_issue_polling"
	ReasonWebhookSourcePolling   ReasonCode = "webhook_source_polling"
	ReasonConnectedChannelPoller ReasonCode = "connected_channel_polling"
)

// SourceKind classifies the connected external source behind a suggestion.
type SourceKind string

// Structured SourceKind values identifying the matched external event source.
const (
	SourceKindGitHub  SourceKind = "github"
	SourceKindLinear  SourceKind = "linear"
	SourceKindWebhook SourceKind = "webhook"
	SourceKindChannel SourceKind = "channel"
)

// CadenceSnapshot captures the schedule fields needed for analysis and rollback.
type CadenceSnapshot struct {
	Kind            string     `json:"kind"`
	Timezone        string     `json:"timezone"`
	Hour            *int       `json:"hour,omitempty"`
	Minute          *int       `json:"minute,omitempty"`
	Weekdays        []string   `json:"weekdays,omitempty"`
	IntervalMinutes *int       `json:"interval_minutes,omitempty"`
	CronExpression  string     `json:"cron_expression,omitempty"`
	RunAt           *time.Time `json:"run_at,omitempty"`
}

// RollbackRecord is persisted in room_reminders.event_upgrade_rollback_cadence
// so an upgraded Automation can revert to its previous schedule in one click.
type RollbackRecord struct {
	PreviousCadence CadenceSnapshot `json:"previous_cadence"`
	UpgradedAt      time.Time       `json:"upgraded_at"`
	ReasonCode      ReasonCode      `json:"reason_code,omitempty"`
	SourceLabel     string          `json:"source_label,omitempty"`
	MatchedTarget   string          `json:"matched_target,omitempty"`
}

// RoutineSnapshot is the minimal read-only projection of a Routine evaluated by
// the advisor.
type RoutineSnapshot struct {
	ID                    string
	Name                  string
	Instruction           string
	PrecheckCommand       string
	Cadence               CadenceSnapshot
	Enabled               bool
	IsListener            bool
	EventUpgradeDismissed bool
}

// ConnectedExternalApp describes one connected external app row belonging to
// the Routine's owner.
type ConnectedExternalApp struct {
	ID              string
	Provider        string
	Status          string
	IdentityLabel   string
	RemoteTeamName  string
	StatusErrorCode string
	ReauthErrorCode string
}

// IsActive reports whether the external app connection is currently healthy and usable.
func (c ConnectedExternalApp) IsActive() bool {
	status := strings.ToLower(strings.TrimSpace(c.Status))
	return status == "active" || status == "connected"
}

// IsBroken reports whether the external app connection is explicitly expired,
// revoked, disconnected, or in an error state.
func (c ConnectedExternalApp) IsBroken() bool {
	status := strings.ToLower(strings.TrimSpace(c.Status))
	switch status {
	case "expired", "revoked", "disconnected", "error", "failed", "auth_expired", "reauth_required":
		return true
	}
	return strings.TrimSpace(c.StatusErrorCode) != "" || strings.TrimSpace(c.ReauthErrorCode) != ""
}

// ConnectedWebhook describes one webhook endpoint owned by the Routine's owner.
type ConnectedWebhook struct {
	ID      string
	Name    string
	Adapter string
	Enabled bool
}

// ConnectedIMChannel describes one external IM channel binding owned by the
// Routine's owner (for example WeChat or Telegram).
type ConnectedIMChannel struct {
	ID               string
	Provider         string
	Enabled          bool
	RuntimeStatus    string
	RuntimeErrorCode string
}

// IsConnected reports whether the IM channel binding is enabled and healthy.
func (c ConnectedIMChannel) IsConnected() bool {
	if !c.Enabled {
		return false
	}
	status := strings.ToLower(strings.TrimSpace(c.RuntimeStatus))
	return status == "connected" || status == "starting"
}

// IsBroken reports whether the IM channel binding is enabled but experiencing
// auth expiry, disconnect, or runtime error.
func (c ConnectedIMChannel) IsBroken() bool {
	if !c.Enabled {
		return false
	}
	status := strings.ToLower(strings.TrimSpace(c.RuntimeStatus))
	switch status {
	case "auth_expired", "disconnected", "error", "conflict":
		return true
	}
	return strings.TrimSpace(c.RuntimeErrorCode) != ""
}

// ConnectedSources aggregates all live external sources owned by one Human.
type ConnectedSources struct {
	ExternalApps []ConnectedExternalApp
	Webhooks     []ConnectedWebhook
	IMChannels   []ConnectedIMChannel
}

// RuleDescriptor is a Wave 3A compatible persistent listener rule descriptor.
// Keeping this pure DTO inside internal/eventupgrade maintains a clean
// interface boundary without importing or modifying Wave 3A's core parser files.
type RuleDescriptor struct {
	Source    string   `json:"source"`
	Event     string   `json:"event"`
	In        []string `json:"in,omitempty"`
	Subject   string   `json:"subject,omitempty"`
	WebhookID string   `json:"webhook_id,omitempty"`
}

// Suggestion represents one actionable Schedule-to-Event upgrade recommendation.
type Suggestion struct {
	ReasonCode              ReasonCode     `json:"reason_code"`
	SourceKind              SourceKind     `json:"source_kind"`
	SourceLabel             string         `json:"source_label"`
	MatchedTarget           string         `json:"matched_target"`
	WaitEventSource         string         `json:"wait_event_source"`
	WaitEventKey            string         `json:"wait_event_key"`
	WaitEventKinds          []string       `json:"wait_event_kinds,omitempty"`
	EstimatedDailyRunsSaved int            `json:"estimated_daily_runs_saved"`
	RecommendedEventRule    RuleDescriptor `json:"recommended_event_rule"`
}

// CompiledTarget is the execution-ready trigger configuration produced by an
// EventTriggerAdapter.
type CompiledTarget struct {
	WaitEventSource string
	WaitEventKey    string
	WaitEventKinds  []string
	Deadline        time.Time
}

// EventTriggerAdapter defines the clean integration seam between the fork
// advisor and the active event-trigger engine (Wave 2 once_wait today, or a
// Wave 3A persistent event_listener adapter once merged).
type EventTriggerAdapter interface {
	Compile(suggestion Suggestion, now time.Time) CompiledTarget
}

// DefaultUpgradeWaitTTL is the fallback deadline horizon for upgraded once_wait
// Automations (30 days, matching reminder.DefaultOnceWaitTTL).
const DefaultUpgradeWaitTTL = 30 * 24 * time.Hour

// OnceWaitAdapter compiles a Suggestion into a Wave 2 once_wait target.
type OnceWaitAdapter struct {
	TTL time.Duration
}

// Compile produces the executable once_wait target with a bounded fallback TTL.
func (a OnceWaitAdapter) Compile(suggestion Suggestion, now time.Time) CompiledTarget {
	ttl := a.TTL
	if ttl <= 0 {
		ttl = DefaultUpgradeWaitTTL
	}
	kinds := append([]string(nil), suggestion.WaitEventKinds...)
	return CompiledTarget{
		WaitEventSource: suggestion.WaitEventSource,
		WaitEventKey:    suggestion.WaitEventKey,
		WaitEventKinds:  kinds,
		Deadline:        now.UTC().Add(ttl).Truncate(time.Second),
	}
}

// DefaultAdapter is the active Wave 2 event trigger adapter.
var DefaultAdapter EventTriggerAdapter = OnceWaitAdapter{TTL: DefaultUpgradeWaitTTL}

var (
	githubRunURLPattern   = regexp.MustCompile(`(?i)(?:https?://)?(?:www\.)?github\.com/([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]{1,100})/actions/runs/([1-9]\d*)`)
	githubRunKeyPattern   = regexp.MustCompile(`(?i)\b([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]{1,100})#run:([1-9]\d*)\b`)
	githubPRURLPattern    = regexp.MustCompile(`(?i)(?:https?://)?(?:www\.)?github\.com/([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]{1,100})/pull/([1-9]\d*)`)
	githubIssueURLPattern = regexp.MustCompile(`(?i)(?:https?://)?(?:www\.)?github\.com/([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]{1,100})/issues/([1-9]\d*)`)
	githubRepoURLPattern  = regexp.MustCompile(`(?i)(?:https?://)?(?:www\.)?github\.com/([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]{1,100})(?:[/?#\s]|$)`)
	githubRefPattern      = regexp.MustCompile(`\b([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]{1,100})#([1-9]\d*)\b`)
	ghCLIRepoPattern      = regexp.MustCompile(`(?i)\bgh\s+(pr|run|issue|workflow)\b[^;\n]*(?:--repo|-R)\s+([A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100})`)
	ghCLIBarePattern      = regexp.MustCompile(`(?i)\bgh\s+(pr|run|issue|workflow)\s+(list|view|status|checks)\b`)
	linearURLPattern      = regexp.MustCompile(`(?i)(?:https?://)?linear\.app/[A-Za-z0-9_-]+/issue/([A-Za-z]{2,10}-[1-9]\d*)`)
	linearIssueKeyPattern = regexp.MustCompile(`\b([A-Z]{2,10}-[1-9]\d*)\b`)
	webhookIDPattern      = regexp.MustCompile(`(?i)\b(wh_[0-9a-f]{16,32})\b`)
	webhookCLIPattern     = regexp.MustCompile(`(?i)\bteamhub\s+webhook\b`)
	githubCIHintPattern   = regexp.MustCompile(`(?i)\b(ci|workflow|actions|checks|build|gh\s+run)\b`)
)

// Analyze evaluates one Routine against the owner's live connected sources and
// returns a Suggestion when the Routine is a recurring poller targeting a
// connected event-capable source. Returns nil when no upgrade should be advised.
func Analyze(routine RoutineSnapshot, sources ConnectedSources) *Suggestion {
	if !routine.Enabled || routine.IsListener || routine.EventUpgradeDismissed {
		return nil
	}
	dailyRuns, polling := estimatePollingFrequency(routine.Cadence)
	if !polling {
		return nil
	}
	// Combine structured fields; keep precheck first because shell commands carry
	// the highest-signal machine identifiers (gh pr, teamhub webhook, URLs).
	combined := strings.TrimSpace(strings.Join([]string{
		routine.PrecheckCommand,
		routine.Name,
		routine.Instruction,
	}, "\n"))
	if combined == "" {
		return nil
	}

	if suggestion := detectGitHub(combined, dailyRuns, sources); suggestion != nil {
		return suggestion
	}
	if suggestion := detectLinear(combined, dailyRuns, sources); suggestion != nil {
		return suggestion
	}
	if suggestion := detectWebhook(combined, dailyRuns, sources); suggestion != nil {
		return suggestion
	}
	if suggestion := detectConnectedChannel(combined, dailyRuns, sources); suggestion != nil {
		return suggestion
	}
	return nil
}

// estimatePollingFrequency reports whether a cadence represents a recurring
// polling schedule and returns an estimated number of runs per day (>= 1).
func estimatePollingFrequency(cadence CadenceSnapshot) (int, bool) {
	switch strings.ToLower(strings.TrimSpace(cadence.Kind)) {
	case "every_n_minutes":
		if cadence.IntervalMinutes != nil && *cadence.IntervalMinutes > 0 {
			runs := int(math.Round(1440.0 / float64(*cadence.IntervalMinutes)))
			if runs < 1 {
				runs = 1
			}
			return clampSavedRuns(runs), true
		}
		return 24, true
	case "every_n_hours":
		if cadence.IntervalMinutes != nil && *cadence.IntervalMinutes > 0 {
			runs := int(math.Round(1440.0 / float64(*cadence.IntervalMinutes)))
			if runs < 1 {
				runs = 1
			}
			return clampSavedRuns(runs), true
		}
		return 24, true
	case "cron":
		runs := estimateCronDailyRuns(cadence.CronExpression)
		return clampSavedRuns(runs), true
	case "daily":
		return 1, true
	case "weekly":
		return 1, true
	default:
		// once, once_wait, event_listener, or unknown cadences are never polling schedules.
		return 0, false
	}
}

func clampSavedRuns(n int) int {
	if n < 1 {
		return 1
	}
	if n > 10000 {
		return 10000
	}
	return n
}

func estimateCronDailyRuns(expr string) int {
	fields := strings.Fields(strings.TrimSpace(expr))
	if len(fields) != 5 {
		return 1
	}
	minCount := countCronFieldSlots(fields[0], 60)
	hourCount := countCronFieldSlots(fields[1], 24)
	total := minCount * hourCount
	if total < 1 {
		return 1
	}
	return total
}

func countCronFieldSlots(field string, span int) int {
	field = strings.TrimSpace(field)
	if field == "*" {
		return span
	}
	if strings.HasPrefix(field, "*/") {
		var step int
		if _, err := fmt.Sscanf(strings.TrimPrefix(field, "*/"), "%d", &step); err == nil && step > 0 {
			return max(1, span/step)
		}
	}
	parts := strings.Split(field, ",")
	if len(parts) > 1 {
		return len(parts)
	}
	return 1
}

func hasConnectedGitHub(sources ConnectedSources) bool {
	for _, wh := range sources.Webhooks {
		if wh.Enabled && strings.EqualFold(strings.TrimSpace(wh.Adapter), "github") {
			return true
		}
	}
	for _, app := range sources.ExternalApps {
		if app.IsActive() && strings.EqualFold(strings.TrimSpace(app.Provider), "github") {
			return true
		}
	}
	return false
}

func hasConnectedLinear(sources ConnectedSources) bool {
	for _, wh := range sources.Webhooks {
		if wh.Enabled && strings.EqualFold(strings.TrimSpace(wh.Adapter), "linear") {
			return true
		}
	}
	for _, app := range sources.ExternalApps {
		if app.IsActive() && strings.EqualFold(strings.TrimSpace(app.Provider), "linear") {
			return true
		}
	}
	return false
}

func detectGitHub(text string, dailyRuns int, sources ConnectedSources) *Suggestion {
	if !hasConnectedGitHub(sources) {
		return nil
	}
	if m := githubRunURLPattern.FindStringSubmatch(text); len(m) == 4 {
		key := strings.ToLower(m[1] + "/" + m[2] + "#run:" + m[3])
		return &Suggestion{
			ReasonCode:              ReasonGitHubCIPolling,
			SourceKind:              SourceKindGitHub,
			SourceLabel:             "GitHub",
			MatchedTarget:           key,
			WaitEventSource:         "github",
			WaitEventKey:            key,
			WaitEventKinds:          []string{"workflow_finished"},
			EstimatedDailyRunsSaved: dailyRuns,
			RecommendedEventRule: RuleDescriptor{
				Source:  "github",
				Event:   "ci_failed",
				Subject: key,
			},
		}
	}
	if m := githubRunKeyPattern.FindStringSubmatch(text); len(m) == 4 {
		key := strings.ToLower(m[1] + "/" + m[2] + "#run:" + m[3])
		return &Suggestion{
			ReasonCode:              ReasonGitHubCIPolling,
			SourceKind:              SourceKindGitHub,
			SourceLabel:             "GitHub",
			MatchedTarget:           key,
			WaitEventSource:         "github",
			WaitEventKey:            key,
			WaitEventKinds:          []string{"workflow_finished"},
			EstimatedDailyRunsSaved: dailyRuns,
			RecommendedEventRule: RuleDescriptor{
				Source:  "github",
				Event:   "ci_failed",
				Subject: key,
			},
		}
	}
	if m := githubPRURLPattern.FindStringSubmatch(text); len(m) == 4 {
		key := strings.ToLower(m[1] + "/" + m[2] + "#" + m[3])
		return &Suggestion{
			ReasonCode:              ReasonGitHubPRPolling,
			SourceKind:              SourceKindGitHub,
			SourceLabel:             "GitHub",
			MatchedTarget:           key,
			WaitEventSource:         "github",
			WaitEventKey:            key,
			WaitEventKinds:          []string{"pr_opened", "pr_merged", "review", "ci_finished", "workflow_finished"},
			EstimatedDailyRunsSaved: dailyRuns,
			RecommendedEventRule: RuleDescriptor{
				Source:  "github",
				Event:   "review_requested",
				Subject: key,
			},
		}
	}
	if m := githubIssueURLPattern.FindStringSubmatch(text); len(m) == 4 {
		key := strings.ToLower(m[1] + "/" + m[2] + "#" + m[3])
		return &Suggestion{
			ReasonCode:              ReasonGitHubRepoPolling,
			SourceKind:              SourceKindGitHub,
			SourceLabel:             "GitHub",
			MatchedTarget:           key,
			WaitEventSource:         "github",
			WaitEventKey:            key,
			WaitEventKinds:          []string{"issue_opened", "issue_comment", "pr_opened"},
			EstimatedDailyRunsSaved: dailyRuns,
			RecommendedEventRule: RuleDescriptor{
				Source:  "github",
				Event:   "issue_opened",
				Subject: key,
			},
		}
	}
	if m := githubRefPattern.FindStringSubmatch(text); len(m) == 4 {
		key := strings.ToLower(m[1] + "/" + m[2] + "#" + m[3])
		return &Suggestion{
			ReasonCode:              ReasonGitHubPRPolling,
			SourceKind:              SourceKindGitHub,
			SourceLabel:             "GitHub",
			MatchedTarget:           key,
			WaitEventSource:         "github",
			WaitEventKey:            key,
			WaitEventKinds:          []string{"pr_opened", "pr_merged", "review", "ci_finished", "workflow_finished"},
			EstimatedDailyRunsSaved: dailyRuns,
			RecommendedEventRule: RuleDescriptor{
				Source:  "github",
				Event:   "review_requested",
				Subject: key,
			},
		}
	}
	if m := ghCLIRepoPattern.FindStringSubmatch(text); len(m) == 3 {
		subcmd := strings.ToLower(m[1])
		repo := strings.ToLower(strings.TrimSuffix(m[2], ".git"))
		return buildGitHubRepoSuggestion(repo, subcmd == "run" || subcmd == "workflow", dailyRuns)
	}
	if m := githubRepoURLPattern.FindStringSubmatch(text); len(m) == 3 {
		repo := strings.ToLower(strings.TrimSuffix(m[1]+"/"+m[2], ".git"))
		isCI := githubCIHintPattern.MatchString(text)
		return buildGitHubRepoSuggestion(repo, isCI, dailyRuns)
	}
	if ghCLIBarePattern.MatchString(text) {
		isCI := githubCIHintPattern.MatchString(text)
		return buildGitHubRepoSuggestion("github", isCI, dailyRuns)
	}
	return nil
}

func buildGitHubRepoSuggestion(repo string, isCI bool, dailyRuns int) *Suggestion {
	reason := ReasonGitHubRepoPolling
	ruleEvent := "pr_opened"
	kinds := []string{"pr_opened", "ci_failed", "workflow_finished", "issue_opened"}
	if isCI {
		reason = ReasonGitHubCIPolling
		ruleEvent = "ci_failed"
		kinds = []string{"workflow_finished", "ci_failed", "ci_finished"}
	}
	rule := RuleDescriptor{
		Source: "github",
		Event:  ruleEvent,
	}
	if strings.Contains(repo, "/") {
		rule.In = []string{repo}
	}
	return &Suggestion{
		ReasonCode:              reason,
		SourceKind:              SourceKindGitHub,
		SourceLabel:             "GitHub",
		MatchedTarget:           repo,
		WaitEventSource:         "github",
		WaitEventKey:            repo,
		WaitEventKinds:          kinds,
		EstimatedDailyRunsSaved: dailyRuns,
		RecommendedEventRule:    rule,
	}
}

func detectLinear(text string, dailyRuns int, sources ConnectedSources) *Suggestion {
	if !hasConnectedLinear(sources) {
		return nil
	}
	if m := linearURLPattern.FindStringSubmatch(text); len(m) == 2 {
		key := strings.ToLower(m[1])
		return &Suggestion{
			ReasonCode:              ReasonLinearIssuePolling,
			SourceKind:              SourceKindLinear,
			SourceLabel:             "Linear",
			MatchedTarget:           strings.ToUpper(m[1]),
			WaitEventSource:         "linear",
			WaitEventKey:            key,
			WaitEventKinds:          []string{"issue.update", "comment.create"},
			EstimatedDailyRunsSaved: dailyRuns,
			RecommendedEventRule: RuleDescriptor{
				Source:  "linear",
				Event:   "issue_updated",
				Subject: key,
			},
		}
	}
	lower := strings.ToLower(text)
	if strings.Contains(lower, "linear") {
		if m := linearIssueKeyPattern.FindStringSubmatch(text); len(m) == 2 {
			key := strings.ToLower(m[1])
			return &Suggestion{
				ReasonCode:              ReasonLinearIssuePolling,
				SourceKind:              SourceKindLinear,
				SourceLabel:             "Linear",
				MatchedTarget:           m[1],
				WaitEventSource:         "linear",
				WaitEventKey:            key,
				WaitEventKinds:          []string{"issue.update", "comment.create"},
				EstimatedDailyRunsSaved: dailyRuns,
				RecommendedEventRule: RuleDescriptor{
					Source:  "linear",
					Event:   "issue_updated",
					Subject: key,
				},
			}
		}
	}
	return nil
}

func detectWebhook(text string, dailyRuns int, sources ConnectedSources) *Suggestion {
	enabled := make([]ConnectedWebhook, 0, len(sources.Webhooks))
	for _, wh := range sources.Webhooks {
		if wh.Enabled {
			enabled = append(enabled, wh)
		}
	}
	if len(enabled) == 0 {
		return nil
	}
	lower := strings.ToLower(text)

	// Match explicit webhook endpoint ID if present in text.
	if m := webhookIDPattern.FindStringSubmatch(text); len(m) == 2 {
		targetID := strings.ToLower(m[1])
		for _, wh := range enabled {
			if strings.EqualFold(wh.ID, targetID) {
				return buildWebhookSuggestion(wh, dailyRuns)
			}
		}
	}
	// Match by connected webhook endpoint name or non-generic adapter identifier.
	for _, wh := range enabled {
		name := strings.TrimSpace(wh.Name)
		if len([]rune(name)) >= 3 && strings.Contains(lower, strings.ToLower(name)) {
			return buildWebhookSuggestion(wh, dailyRuns)
		}
	}
	for _, wh := range enabled {
		adapter := strings.ToLower(strings.TrimSpace(wh.Adapter))
		if adapter == "" || adapter == "standard" || adapter == "github" || adapter == "linear" {
			continue
		}
		if containsWordToken(lower, adapter) {
			return buildWebhookSuggestion(wh, dailyRuns)
		}
	}
	// If the routine explicitly polls via `teamhub webhook` and the user has
	// exactly one enabled webhook endpoint, suggest upgrading to it directly.
	if webhookCLIPattern.MatchString(text) && len(enabled) == 1 {
		return buildWebhookSuggestion(enabled[0], dailyRuns)
	}
	return nil
}

func buildWebhookSuggestion(wh ConnectedWebhook, dailyRuns int) *Suggestion {
	slug := NormalizeWebhookNameKey(wh.Name)
	waitKey := "hook:" + slug
	if slug == "" {
		adapter := strings.ToLower(strings.TrimSpace(wh.Adapter))
		if adapter == "" {
			adapter = "standard"
		}
		waitKey = "adapter:" + adapter
	}
	label := strings.TrimSpace(wh.Name)
	if label == "" {
		label = strings.TrimSpace(wh.Adapter)
	}
	return &Suggestion{
		ReasonCode:              ReasonWebhookSourcePolling,
		SourceKind:              SourceKindWebhook,
		SourceLabel:             "Webhook: " + label,
		MatchedTarget:           label,
		WaitEventSource:         "webhook",
		WaitEventKey:            waitKey,
		WaitEventKinds:          []string{"webhook.received"},
		EstimatedDailyRunsSaved: dailyRuns,
		RecommendedEventRule: RuleDescriptor{
			Source:  "webhook",
			Event:   "call",
			Subject: waitKey,
		},
	}
}

// NormalizeWebhookNameKey converts a webhook endpoint name into a safe,
// secret-free lowercase routing key (never exposing raw wh_... IDs).
func NormalizeWebhookNameKey(name string) string {
	var b strings.Builder
	lastDash := false
	for _, r := range strings.ToLower(strings.TrimSpace(name)) {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'):
			b.WriteRune(r)
			lastDash = false
		case r == '-' || r == '_' || unicode.IsSpace(r):
			if b.Len() > 0 && !lastDash {
				b.WriteByte('-')
				lastDash = true
			}
		}
		if b.Len() >= 64 {
			break
		}
	}
	return strings.Trim(b.String(), "-")
}

type channelMatcher struct {
	provider   string
	label      string
	ruleSource string
	ruleEvent  string
	kinds      []string
	tokens     []string
}

var connectedChannelMatchers = []channelMatcher{
	{
		provider:   "slack",
		label:      "Slack",
		ruleSource: "slack",
		ruleEvent:  "mention",
		kinds:      []string{"message", "mention"},
		tokens:     []string{"slack", "slack.com/", "teamhub slack"},
	},
	{
		provider:   "gmail",
		label:      "Gmail",
		ruleSource: "gmail",
		ruleEvent:  "new_mail",
		kinds:      []string{"new_mail"},
		tokens:     []string{"gmail", "mail.google.com", "teamhub mail"},
	},
	{
		provider:   "outlook",
		label:      "Outlook",
		ruleSource: "outlook",
		ruleEvent:  "new_mail",
		kinds:      []string{"new_mail"},
		tokens:     []string{"outlook", "outlook.office.com"},
	},
	{
		provider:   "feishu_mail",
		label:      "Feishu Mail",
		ruleSource: "feishu_mail",
		ruleEvent:  "new_mail",
		kinds:      []string{"new_mail"},
		tokens:     []string{"feishu_mail", "feishu"},
	},
	{
		provider:   "google_calendar",
		label:      "Google Calendar",
		ruleSource: "calendar",
		ruleEvent:  "updated",
		kinds:      []string{"event_updated"},
		tokens:     []string{"google_calendar", "calendar.google.com", "teamhub calendar"},
	},
	{
		provider:   "outlook_calendar",
		label:      "Outlook Calendar",
		ruleSource: "calendar",
		ruleEvent:  "updated",
		kinds:      []string{"event_updated"},
		tokens:     []string{"outlook_calendar"},
	},
}

func detectConnectedChannel(text string, dailyRuns int, sources ConnectedSources) *Suggestion {
	lower := strings.ToLower(text)

	// 1. Check active connected IM channel bindings (for example WeChat / Telegram).
	for _, ch := range sources.IMChannels {
		if !ch.IsConnected() {
			continue
		}
		provider := strings.ToLower(strings.TrimSpace(ch.Provider))
		if provider == "" {
			continue
		}
		if matchesIMChannelToken(lower, provider) {
			label := displayChannelProvider(provider)
			return &Suggestion{
				ReasonCode:              ReasonConnectedChannelPoller,
				SourceKind:              SourceKindChannel,
				SourceLabel:             label,
				MatchedTarget:           provider,
				WaitEventSource:         "channel",
				WaitEventKey:            provider,
				WaitEventKinds:          []string{"message"},
				EstimatedDailyRunsSaved: dailyRuns,
				RecommendedEventRule: RuleDescriptor{
					Source:  "channel",
					Event:   "message",
					Subject: provider,
				},
			}
		}
	}

	// 2. Check active connected external apps (Slack, Gmail, Outlook, Feishu Mail, Calendar).
	activeProviders := make(map[string]ConnectedExternalApp, len(sources.ExternalApps))
	for _, app := range sources.ExternalApps {
		if app.IsActive() {
			p := strings.ToLower(strings.TrimSpace(app.Provider))
			if p == "gcal" {
				p = "google_calendar"
			}
			activeProviders[p] = app
		}
	}
	for _, matcher := range connectedChannelMatchers {
		app, ok := activeProviders[matcher.provider]
		if !ok {
			continue
		}
		matched := false
		for _, tok := range matcher.tokens {
			if strings.Contains(tok, "/") || strings.Contains(tok, " ") {
				if strings.Contains(lower, tok) {
					matched = true
					break
				}
			} else if containsWordToken(lower, tok) {
				matched = true
				break
			}
		}
		if !matched && strings.TrimSpace(app.RemoteTeamName) != "" && len([]rune(strings.TrimSpace(app.RemoteTeamName))) >= 3 {
			if strings.Contains(lower, strings.ToLower(strings.TrimSpace(app.RemoteTeamName))) {
				matched = true
			}
		}
		if matched {
			return &Suggestion{
				ReasonCode:              ReasonConnectedChannelPoller,
				SourceKind:              SourceKindChannel,
				SourceLabel:             matcher.label,
				MatchedTarget:           matcher.provider,
				WaitEventSource:         "channel",
				WaitEventKey:            matcher.provider,
				WaitEventKinds:          append([]string(nil), matcher.kinds...),
				EstimatedDailyRunsSaved: dailyRuns,
				RecommendedEventRule: RuleDescriptor{
					Source:  matcher.ruleSource,
					Event:   matcher.ruleEvent,
					Subject: matcher.provider,
				},
			}
		}
	}
	return nil
}

func matchesIMChannelToken(lowerText, provider string) bool {
	if containsWordToken(lowerText, provider) {
		return true
	}
	if provider == "wechat" && (containsWordToken(lowerText, "weixin") || strings.Contains(lowerText, "im_channel")) {
		return true
	}
	return false
}

func displayChannelProvider(provider string) string {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "wechat":
		return "WeChat"
	case "telegram":
		return "Telegram"
	case "discord":
		return "Discord"
	default:
		if provider == "" {
			return "Channel"
		}
		return strings.ToUpper(provider[:1]) + provider[1:]
	}
}

func containsWordToken(lowerText, token string) bool {
	if token == "" {
		return false
	}
	idx := 0
	for {
		pos := strings.Index(lowerText[idx:], token)
		if pos < 0 {
			return false
		}
		start := idx + pos
		end := start + len(token)
		leftOK := start == 0 || !isASCIIWordByte(lowerText[start-1])
		rightOK := end == len(lowerText) || !isASCIIWordByte(lowerText[end])
		if leftOK && rightOK {
			return true
		}
		idx = start + 1
	}
}

func isASCIIWordByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_'
}
