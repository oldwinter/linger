package proactive

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/mail"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
)

// SubscriptionSourceType identifies an external thread source family that can
// route follow-up discussion to a delegated Task.
type SubscriptionSourceType string

// Supported external thread source types for Task Subscriptions.
const (
	SubscriptionSourceMail    SubscriptionSourceType = "mail"
	SubscriptionSourceHerdr   SubscriptionSourceType = "herdr"
	SubscriptionSourceGitHub  SubscriptionSourceType = "github"
	SubscriptionSourceLinear  SubscriptionSourceType = "linear"
	SubscriptionSourceWebhook SubscriptionSourceType = "webhook"
)

// Proactive event source names for GitHub, Linear, and generic Webhook events.
const (
	SourceGitHub  = "github"
	SourceLinear  = "linear"
	SourceWebhook = "webhook"
)

// ErrInvalidSubscriptionKey means an external source identifier cannot be
// normalized into a valid canonical SubscriptionKey.
var ErrInvalidSubscriptionKey = errors.New("proactive subscription source key is invalid")

// SubscriptionKey is the canonical, normalized identity of one external thread.
// Identical logical threads always normalize to the same (SourceType,
// NormalizedKey) pair regardless of casing, surrounding whitespace, or
// provider-specific event state suffixes.
type SubscriptionKey struct {
	SourceType    SubscriptionSourceType `json:"source_type"`
	NormalizedKey string                 `json:"normalized_source_key"`
	DisplayLabel  string                 `json:"display_label,omitempty"`
}

// GitHubRef identifies one GitHub issue, pull request, workflow run, or
// repository-scoped event carried on a proactive Event.
type GitHubRef struct {
	Owner           string `json:"owner"`
	Repo            string `json:"repo"`
	Number          int64  `json:"number,omitempty"`
	WorkflowRunID   int64  `json:"workflow_run_id,omitempty"`
	EventType       string `json:"event_type,omitempty"`
	Action          string `json:"action,omitempty"`
	CommentID       string `json:"comment_id,omitempty"`
	HeadSHA         string `json:"head_sha,omitempty"`
	Conclusion      string `json:"conclusion,omitempty"`
	ReviewState     string `json:"review_state,omitempty"`
	Merged          bool   `json:"merged,omitempty"`
	MergeableState  string `json:"mergeable_state,omitempty"`
	CommentBody     string `json:"comment_body,omitempty"`
	DeploymentState string `json:"deployment_state,omitempty"`
	DeploymentEnv   string `json:"deployment_env,omitempty"`
	LabelName       string `json:"label_name,omitempty"`
	HasMention      bool   `json:"has_mention,omitempty"`
}

// LinearRef identifies one Linear issue carried on a proactive Event.
type LinearRef struct {
	TeamKey           string   `json:"team_key"`
	TeamID            string   `json:"team_id,omitempty"`
	TeamName          string   `json:"team_name,omitempty"`
	Number            int64    `json:"number"`
	EventType         string   `json:"event_type,omitempty"`
	CommentID         string   `json:"comment_id,omitempty"`
	ProjectName       string   `json:"project_name,omitempty"`
	ProjectID         string   `json:"project_id,omitempty"`
	ProjectSlug       string   `json:"project_slug,omitempty"`
	Labels            []string `json:"labels,omitempty"`
	StateName         string   `json:"state_name,omitempty"`
	PreviousStateName string   `json:"previous_state_name,omitempty"`
	StateChanged      bool     `json:"state_changed,omitempty"`
	AssigneeID        string   `json:"assignee_id,omitempty"`
	AssigneeName      string   `json:"assignee_name,omitempty"`
	AssigneeEmail     string   `json:"assignee_email,omitempty"`
	AssigneeChanged   bool     `json:"assignee_changed,omitempty"`
	HasMention        bool     `json:"has_mention,omitempty"`
	Title             string   `json:"title,omitempty"`
	Body              string   `json:"body,omitempty"`
}

// SlackRef carries structured Slack metadata for persistent event listener matching.
type SlackRef struct {
	Channel        string `json:"channel,omitempty"`
	ChannelID      string `json:"channel_id,omitempty"`
	WorkspaceID    string `json:"workspace_id,omitempty"`
	ThreadID       string `json:"thread_id,omitempty"`
	MessageID      string `json:"message_id,omitempty"`
	Sender         string `json:"sender,omitempty"`
	Text           string `json:"text,omitempty"`
	EventKind      string `json:"event_kind,omitempty"`
	IsMention      bool   `json:"is_mention,omitempty"`
	Reaction       string `json:"reaction,omitempty"`
	IsOnMine       bool   `json:"is_on_mine,omitempty"`
	TargetAuthorID string `json:"target_author_id,omitempty"`
	TargetBotID    string `json:"target_bot_id,omitempty"`
}

// MailRef carries structured mail metadata for persistent event listener matching.
type MailRef struct {
	ThreadID       string   `json:"thread_id,omitempty"`
	MessageID      string   `json:"message_id,omitempty"`
	From           string   `json:"from,omitempty"`
	FromAddress    string   `json:"from_address,omitempty"`
	FromName       string   `json:"from_name,omitempty"`
	FromStructured bool     `json:"from_structured,omitempty"`
	To             string   `json:"to,omitempty"`
	Subject        string   `json:"subject,omitempty"`
	LabelIDs       []string `json:"label_ids,omitempty"`
}

// CalendarRef carries structured calendar metadata for persistent event listener matching.
type CalendarRef struct {
	EventID   string `json:"event_id,omitempty"`
	Change    string `json:"change,omitempty"`
	Summary   string `json:"summary,omitempty"`
	Organizer string `json:"organizer,omitempty"`
	Location  string `json:"location,omitempty"`
}

// WebhookRef identifies one inbound Webhook delivery and optional subject
// folding key carried on a proactive Event.
type WebhookRef struct {
	WebhookID    string `json:"webhook_id"`
	EndpointName string `json:"endpoint_name,omitempty"`
	Adapter      string `json:"adapter"`
	EventType    string `json:"event_type,omitempty"`
	SubjectKey   string `json:"subject_key,omitempty"`
	BareSubject  string `json:"bare_subject,omitempty"`
	DeliveryID   string `json:"delivery_id,omitempty"`
	DedupeKey    string `json:"dedupe_key,omitempty"`
}

// EventActorKind classifies who or what produced an outside proactive event.
// Ended tasks may only be resumed by EventActorHuman; any other or unknown kind
// is treated conservatively as non-human so automation loops cannot revive
// ended tasks.
type EventActorKind string

// Structured actor kinds for proactive event origin classification.
const (
	EventActorUnknown   EventActorKind = ""
	EventActorHuman     EventActorKind = "human"
	EventActorBot       EventActorKind = "bot"
	EventActorCI        EventActorKind = "ci"
	EventActorAutomated EventActorKind = "automated"
	EventActorSystem    EventActorKind = "system"
)

// EventActor carries structured origin metadata for an outside proactive event.
type EventActor struct {
	Kind          EventActorKind `json:"kind,omitempty"`
	ID            string         `json:"id,omitempty"`
	Handle        string         `json:"handle,omitempty"`
	DisplayName   string         `json:"display_name,omitempty"`
	Email         string         `json:"email,omitempty"`
	AutoSubmitted bool           `json:"auto_submitted,omitempty"`
	IsSelf        bool           `json:"is_self,omitempty"`
}

const (
	maxNormalizedKeyRunes = 512
	maxDisplayLabelRunes  = 256
)

// NormalizeSubscriptionSourceType maps a raw event source string to its
// canonical SubscriptionSourceType. It returns false for sources that do not
// carry subscribable discussion threads.
func NormalizeSubscriptionSourceType(rawSource string) (SubscriptionSourceType, bool) {
	switch strings.ToLower(strings.TrimSpace(rawSource)) {
	case "mail", "email", reminder.ListenerGmail, reminder.ListenerOutlook, reminder.ListenerFeishuMail:
		return SubscriptionSourceMail, true
	case SourceHerdr, SourceHerdrCore, "herdr-core":
		return SubscriptionSourceHerdr, true
	case SourceGitHub, "github_issue", "github_pr", "github_pull_request":
		return SubscriptionSourceGitHub, true
	case SourceLinear, "linear_issue", "linear_comment":
		return SubscriptionSourceLinear, true
	case SourceWebhook, "webhook_event":
		return SubscriptionSourceWebhook, true
	default:
		return "", false
	}
}

// NormalizeSubscriptionKey validates and normalizes a raw external source
// reference into a canonical SubscriptionKey.
func NormalizeSubscriptionKey(rawSource, rawAccount, rawExternalID string) (SubscriptionKey, error) {
	sourceType, ok := NormalizeSubscriptionSourceType(rawSource)
	if !ok {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	sourceLower := strings.ToLower(strings.TrimSpace(rawSource))
	account := strings.TrimSpace(rawAccount)
	externalID := strings.TrimSpace(rawExternalID)
	if externalID == "" {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	switch sourceType {
	case SubscriptionSourceMail:
		return normalizeMailFromParts(account, externalID)
	case SubscriptionSourceHerdr:
		if sourceLower == SourceHerdrCore || sourceLower == "herdr-core" {
			return normalizeHerdrCoreFromParts(account, externalID)
		}
		return normalizeHerdrFromParts(account, externalID)
	case SubscriptionSourceGitHub:
		return NormalizeGitHubSubscriptionKey(externalID)
	case SubscriptionSourceLinear:
		return NormalizeLinearSubscriptionKey(externalID)
	case SubscriptionSourceWebhook:
		return normalizeWebhookFromParts(account, externalID)
	default:
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
}

// SubscriptionKeyFromEvent extracts and normalizes the SubscriptionKey from an
// inbound proactive Event. It returns (zero, false, nil) when the event's
// source is not a subscribable source family.
func SubscriptionKeyFromEvent(event Event) (SubscriptionKey, bool, error) {
	sourceType, ok := NormalizeSubscriptionSourceType(event.Source)
	if !ok {
		return SubscriptionKey{}, false, nil
	}
	switch sourceType {
	case SubscriptionSourceMail:
		account := ""
		if event.Grant != nil {
			account = event.Grant.ConnectionID
		}
		key, err := normalizeMailFromParts(account, event.ExternalID)
		if err != nil {
			return SubscriptionKey{}, true, err
		}
		return key, true, nil
	case SubscriptionSourceHerdr:
		if event.Herdr != nil {
			key, err := NormalizeHerdrSubscriptionKey(event.ComputerID, event.Herdr.PaneID)
			return key, true, err
		}
		if event.HerdrCore != nil {
			key, err := NormalizeHerdrSubscriptionKey(event.ComputerID, event.HerdrCore.Address)
			return key, true, err
		}
		key, err := NormalizeSubscriptionKey(event.Source, event.ComputerID, event.ExternalID)
		return key, true, err
	case SubscriptionSourceGitHub:
		if event.GitHub != nil {
			if event.GitHub.Number > 0 {
				key, err := NormalizeGitHubIssueKey(event.GitHub.Owner, event.GitHub.Repo, event.GitHub.Number)
				return key, true, err
			}
			if event.GitHub.WorkflowRunID > 0 {
				key, err := NormalizeGitHubWorkflowRunKey(event.GitHub.Owner, event.GitHub.Repo, event.GitHub.WorkflowRunID)
				return key, true, err
			}
			key, err := NormalizeGitHubRepoKey(event.GitHub.Owner, event.GitHub.Repo)
			return key, true, err
		}
		key, err := NormalizeGitHubSubscriptionKey(event.ExternalID)
		return key, true, err
	case SubscriptionSourceLinear:
		if event.Linear != nil {
			key, err := NormalizeLinearIssueKey(event.Linear.TeamKey, event.Linear.Number)
			return key, true, err
		}
		key, err := NormalizeLinearSubscriptionKey(event.ExternalID)
		return key, true, err
	case SubscriptionSourceWebhook:
		if event.Webhook != nil && strings.TrimSpace(event.Webhook.SubjectKey) != "" {
			key, err := NormalizeWebhookSubscriptionKey(event.Webhook.WebhookID, event.Webhook.SubjectKey)
			return key, true, err
		}
		key, err := normalizeWebhookFromParts(event.WebhookEndpointID, event.ExternalID)
		return key, true, err
	default:
		return SubscriptionKey{}, false, nil
	}
}

// NormalizeMailSubscriptionKey normalizes a mail account/connection identifier
// and thread ID into a canonical mail SubscriptionKey ("<account>:<threadId>").
func NormalizeMailSubscriptionKey(account, threadID string) (SubscriptionKey, error) {
	acct := strings.ToLower(strings.TrimSpace(account))
	thread := strings.TrimSpace(threadID)
	if acct == "" || thread == "" || len(acct) > 200 || len(thread) > 300 {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	if hasControlOrSpace(acct) || strings.ContainsAny(acct, ":/\\") || hasControlOrSpace(thread) {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	normalized := acct + ":" + thread
	if utf8.RuneCountInString(normalized) > maxNormalizedKeyRunes {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	return SubscriptionKey{
		SourceType:    SubscriptionSourceMail,
		NormalizedKey: normalized,
		DisplayLabel:  truncateDisplayLabel(normalized),
	}, nil
}

func normalizeMailFromParts(account, externalID string) (SubscriptionKey, error) {
	account = strings.TrimSpace(account)
	externalID = strings.TrimSpace(externalID)
	if externalID == "" {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	if account != "" {
		lowerAcct := strings.ToLower(account)
		prefix := lowerAcct + ":"
		if len(externalID) > len(prefix) && strings.EqualFold(externalID[:len(prefix)], prefix) {
			externalID = externalID[len(prefix):]
		}
		return NormalizeMailSubscriptionKey(account, externalID)
	}
	acct, threadID, found := strings.Cut(externalID, ":")
	if !found {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	return NormalizeMailSubscriptionKey(acct, threadID)
}

// NormalizeHerdrSubscriptionKey normalizes a Local Computer ID and herdr pane
// ID or herdr-core terminal address into a canonical herdr SubscriptionKey
// ("<computerID>/<paneOrTerminalAddress>").
func NormalizeHerdrSubscriptionKey(computerID, targetID string) (SubscriptionKey, error) {
	comp := strings.TrimSpace(computerID)
	target := strings.TrimSpace(targetID)
	if comp == "" || target == "" || len(comp) > 128 || len(target) > 300 {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	if hasControlOrSpace(comp) || strings.ContainsAny(comp, "/\\") || hasControlOrSpace(target) || strings.Contains(target, "\\") {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	if strings.HasPrefix(target, "/") || strings.HasSuffix(target, "/") {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	for _, segment := range strings.Split(target, "/") {
		if segment == "" || segment == "." || segment == ".." {
			return SubscriptionKey{}, ErrInvalidSubscriptionKey
		}
	}
	normalized := comp + "/" + target
	if utf8.RuneCountInString(normalized) > maxNormalizedKeyRunes {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	return SubscriptionKey{
		SourceType:    SubscriptionSourceHerdr,
		NormalizedKey: normalized,
		DisplayLabel:  truncateDisplayLabel(normalized),
	}, nil
}

func normalizeHerdrFromParts(computerID, externalID string) (SubscriptionKey, error) {
	parts := strings.Split(strings.TrimSpace(externalID), "/")
	if computerID != "" && len(parts) == 1 {
		return NormalizeHerdrSubscriptionKey(computerID, parts[0])
	}
	if len(parts) == 3 && isNonNegativeInt(parts[2]) {
		if computerID != "" && computerID != parts[0] {
			return SubscriptionKey{}, ErrInvalidSubscriptionKey
		}
		return NormalizeHerdrSubscriptionKey(parts[0], parts[1])
	}
	if len(parts) == 2 {
		if computerID != "" && computerID != parts[0] {
			return SubscriptionKey{}, ErrInvalidSubscriptionKey
		}
		return NormalizeHerdrSubscriptionKey(parts[0], parts[1])
	}
	return SubscriptionKey{}, ErrInvalidSubscriptionKey
}

func normalizeHerdrCoreFromParts(computerID, externalID string) (SubscriptionKey, error) {
	parts := strings.Split(strings.TrimSpace(externalID), "/")
	if computerID != "" {
		if len(parts) == 1 {
			return NormalizeHerdrSubscriptionKey(computerID, parts[0])
		}
		if len(parts) == 2 && parts[0] != computerID {
			return NormalizeHerdrSubscriptionKey(computerID, strings.Join(parts, "/"))
		}
		if len(parts) >= 3 && parts[0] != computerID && isNonNegativeInt(parts[len(parts)-2]) && isNonNegativeInt(parts[len(parts)-1]) {
			return NormalizeHerdrSubscriptionKey(computerID, strings.Join(parts[:len(parts)-2], "/"))
		}
	}
	if len(parts) >= 4 && isNonNegativeInt(parts[len(parts)-2]) && isNonNegativeInt(parts[len(parts)-1]) {
		if computerID != "" && computerID != parts[0] {
			return SubscriptionKey{}, ErrInvalidSubscriptionKey
		}
		return NormalizeHerdrSubscriptionKey(parts[0], strings.Join(parts[1:len(parts)-2], "/"))
	}
	if len(parts) == 2 || len(parts) == 3 {
		if computerID != "" && computerID != parts[0] {
			return SubscriptionKey{}, ErrInvalidSubscriptionKey
		}
		return NormalizeHerdrSubscriptionKey(parts[0], strings.Join(parts[1:], "/"))
	}
	return SubscriptionKey{}, ErrInvalidSubscriptionKey
}

// NormalizeGitHubIssueKey validates and normalizes an explicit GitHub owner,
// repository, and issue/PR number into "owner/repo#number".
func NormalizeGitHubIssueKey(owner, repo string, number int64) (SubscriptionKey, error) {
	normOwner := strings.ToLower(strings.TrimSpace(owner))
	normRepo := strings.ToLower(strings.TrimSpace(repo))
	if !reminder.IsValidGitHubOwner(normOwner) || !reminder.IsValidGitHubRepo(normRepo) || number < 1 {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	normalized := normOwner + "/" + normRepo + "#" + strconv.FormatInt(number, 10)
	return SubscriptionKey{
		SourceType:    SubscriptionSourceGitHub,
		NormalizedKey: normalized,
		DisplayLabel:  normalized,
	}, nil
}

// NormalizeGitHubWorkflowRunKey validates and normalizes an explicit GitHub
// owner, repository, and workflow run ID into "owner/repo#run:<runId>".
func NormalizeGitHubWorkflowRunKey(owner, repo string, runID int64) (SubscriptionKey, error) {
	normOwner := strings.ToLower(strings.TrimSpace(owner))
	normRepo := strings.ToLower(strings.TrimSpace(repo))
	if !reminder.IsValidGitHubOwner(normOwner) || !reminder.IsValidGitHubRepo(normRepo) || runID < 1 {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	normalized := normOwner + "/" + normRepo + "#run:" + strconv.FormatInt(runID, 10)
	return SubscriptionKey{
		SourceType:    SubscriptionSourceGitHub,
		NormalizedKey: normalized,
		DisplayLabel:  normalized,
	}, nil
}

// NormalizeGitHubRepoKey validates and normalizes a GitHub repository into
// canonical lowercase "owner/repo".
func NormalizeGitHubRepoKey(owner, repo string) (SubscriptionKey, error) {
	normOwner := strings.ToLower(strings.TrimSpace(owner))
	normRepo := strings.ToLower(strings.TrimSpace(repo))
	if !reminder.IsValidGitHubOwner(normOwner) || !reminder.IsValidGitHubRepo(normRepo) {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	normalized := normOwner + "/" + normRepo
	return SubscriptionKey{
		SourceType:    SubscriptionSourceGitHub,
		NormalizedKey: normalized,
		DisplayLabel:  normalized,
	}, nil
}

// NormalizeGitHubSubscriptionKey parses and normalizes a GitHub issue, pull
// request, or workflow run reference ("owner/repo#42", "owner/repo#run:123",
// "owner/repo/issues/42", "owner/repo/pull/42", or a github.com URL) into
// canonical lowercase form.
func NormalizeGitHubSubscriptionKey(raw string) (SubscriptionKey, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || hasControlOrSpace(trimmed) {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	if runKey, ok := reminder.NormalizeGitHubWorkflowRunKey(trimmed); ok {
		return SubscriptionKey{
			SourceType:    SubscriptionSourceGitHub,
			NormalizedKey: runKey,
			DisplayLabel:  runKey,
		}, nil
	}
	if pathPart, isURL, ok := reminder.ParseGitHubURLPath(trimmed); isURL {
		if !ok {
			return SubscriptionKey{}, ErrInvalidSubscriptionKey
		}
		return parseGitHubPath(pathPart)
	}
	// Shorthand "owner/repo#number".
	if repoPart, numPart, found := strings.Cut(trimmed, "#"); found {
		if strings.Contains(numPart, "#") || strings.Contains(numPart, "/") {
			return SubscriptionKey{}, ErrInvalidSubscriptionKey
		}
		owner, repo, ok := strings.Cut(repoPart, "/")
		if !ok || strings.Contains(repo, "/") {
			return SubscriptionKey{}, ErrInvalidSubscriptionKey
		}
		number, err := parsePositiveGitHubNumber(numPart)
		if err != nil {
			return SubscriptionKey{}, ErrInvalidSubscriptionKey
		}
		return NormalizeGitHubIssueKey(owner, repo, number)
	}
	// Relative path form "owner/repo/issues/42" or "owner/repo/pull/42".
	if idx := strings.IndexAny(trimmed, "?#"); idx >= 0 {
		trimmed = trimmed[:idx]
	}
	return parseGitHubPath(trimmed)
}

func parseGitHubPath(rawPath string) (SubscriptionKey, error) {
	trimmed := strings.Trim(rawPath, "/")
	parts := strings.Split(trimmed, "/")
	if len(parts) < 4 || len(parts) > 5 {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	kind := strings.ToLower(parts[2])
	if kind != "issues" && kind != "pull" && kind != "pulls" {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	if len(parts) == 5 {
		sub := strings.ToLower(parts[4])
		if sub != "files" && sub != "commits" && sub != "checks" {
			return SubscriptionKey{}, ErrInvalidSubscriptionKey
		}
	}
	number, err := parsePositiveGitHubNumber(parts[3])
	if err != nil {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	return NormalizeGitHubIssueKey(parts[0], parts[1], number)
}

func parsePositiveGitHubNumber(raw string) (int64, error) {
	if raw == "" || !isNonNegativeInt(raw) {
		return 0, ErrInvalidSubscriptionKey
	}
	number, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || number < 1 {
		return 0, ErrInvalidSubscriptionKey
	}
	return number, nil
}

func isNonNegativeInt(raw string) bool {
	if raw == "" {
		return false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return false
		}
	}
	return true
}

func hasControlOrSpace(value string) bool {
	for _, r := range value {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return true
		}
	}
	return false
}

func truncateDisplayLabel(label string) string {
	label = strings.TrimSpace(label)
	if utf8.RuneCountInString(label) <= maxDisplayLabelRunes {
		return label
	}
	return string([]rune(label)[:maxDisplayLabelRunes])
}

// NormalizeLinearIssueKey validates and normalizes an explicit Linear team key
// and issue number into canonical lowercase "<team>-<number>" with an
// uppercase display label "<TEAM>-<number>".
func NormalizeLinearIssueKey(teamKey string, number int64) (SubscriptionKey, error) {
	normTeam := strings.ToLower(strings.TrimSpace(teamKey))
	if !validLinearTeamKey(normTeam) || number < 1 {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	numStr := strconv.FormatInt(number, 10)
	normalized := normTeam + "-" + numStr
	return SubscriptionKey{
		SourceType:    SubscriptionSourceLinear,
		NormalizedKey: normalized,
		DisplayLabel:  strings.ToUpper(normTeam) + "-" + numStr,
	}, nil
}

// NormalizeLinearSubscriptionKey parses and normalizes a Linear issue key
// ("ENG-42", "eng-42", or a linear.app issue URL) into canonical lowercase
// "<team>-<number>".
func NormalizeLinearSubscriptionKey(raw string) (SubscriptionKey, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || hasControlOrSpace(trimmed) {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
		parsed, err := url.Parse(trimmed)
		if err != nil {
			return SubscriptionKey{}, ErrInvalidSubscriptionKey
		}
		host := strings.ToLower(parsed.Hostname())
		if host != "linear.app" && host != "www.linear.app" {
			return SubscriptionKey{}, ErrInvalidSubscriptionKey
		}
		return parseLinearPath(strings.TrimPrefix(parsed.Path, "/"))
	}
	for _, hostPrefix := range []string{"linear.app/", "www.linear.app/"} {
		if strings.HasPrefix(lower, hostPrefix) {
			pathPart := trimmed[len(hostPrefix):]
			if idx := strings.IndexAny(pathPart, "?#"); idx >= 0 {
				pathPart = pathPart[:idx]
			}
			return parseLinearPath(pathPart)
		}
	}
	teamPart, numPart, found := strings.Cut(trimmed, "-")
	if !found || strings.Contains(numPart, "-") || strings.Contains(numPart, "/") {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	number, err := parsePositiveGitHubNumber(numPart)
	if err != nil {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	return NormalizeLinearIssueKey(teamPart, number)
}

func parseLinearPath(rawPath string) (SubscriptionKey, error) {
	parts := strings.Split(strings.Trim(rawPath, "/"), "/")
	// Expected forms: "<workspace>/issue/<TEAM>-<NUM>" or "<workspace>/issue/<TEAM>-<NUM>/<slug>"
	if len(parts) < 3 || len(parts) > 4 || strings.ToLower(parts[1]) != "issue" {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	return NormalizeLinearSubscriptionKey(parts[2])
}

func validLinearTeamKey(team string) bool {
	if len(team) == 0 || len(team) > 16 {
		return false
	}
	if team[0] < 'a' || team[0] > 'z' {
		return false
	}
	for i := 1; i < len(team); i++ {
		c := team[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
			return false
		}
	}
	return true
}

// NormalizeWebhookSubscriptionKey normalizes a webhook endpoint ID and
// subject_from value into a canonical webhook SubscriptionKey
// ("<webhookID>:<subject>", or "<subject>" when webhookID is empty).
func NormalizeWebhookSubscriptionKey(webhookID, subject string) (SubscriptionKey, error) {
	hook := strings.ToLower(strings.TrimSpace(webhookID))
	subj := strings.ToLower(strings.TrimSpace(subject))
	if subj == "" || hasControlOrSpace(subj) {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	normalized := subj
	if hook != "" {
		if hasControlOrSpace(hook) || strings.ContainsAny(hook, ":/\\") || len(hook) > 128 {
			return SubscriptionKey{}, ErrInvalidSubscriptionKey
		}
		prefix := hook + ":"
		subj = strings.TrimPrefix(subj, prefix)
		if subj == "" {
			return SubscriptionKey{}, ErrInvalidSubscriptionKey
		}
		normalized = prefix + subj
	}
	if utf8.RuneCountInString(normalized) > maxNormalizedKeyRunes {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	return SubscriptionKey{
		SourceType:    SubscriptionSourceWebhook,
		NormalizedKey: normalized,
		DisplayLabel:  truncateDisplayLabel(sanitizeWebhookDisplayLabel(subj)),
	}, nil
}

var webhookSubscriptionIDPattern = regexp.MustCompile(`(?i)\bwh_[0-9a-f]{16,32}\b`)

func sanitizeWebhookDisplayLabel(subject string) string {
	trimmed := strings.TrimSpace(subject)
	for {
		prefix, rest, found := strings.Cut(trimmed, ":")
		if !found || !webhookSubscriptionIDPattern.MatchString(prefix) {
			break
		}
		trimmed = strings.TrimSpace(rest)
	}
	cleaned := webhookSubscriptionIDPattern.ReplaceAllString(trimmed, "[redacted]")
	if cleaned == "" {
		return "webhook"
	}
	return cleaned
}

func normalizeWebhookFromParts(webhookID, externalID string) (SubscriptionKey, error) {
	hook := strings.TrimSpace(webhookID)
	ext := strings.TrimSpace(externalID)
	if ext == "" {
		return SubscriptionKey{}, ErrInvalidSubscriptionKey
	}
	if hook != "" {
		return NormalizeWebhookSubscriptionKey(hook, ext)
	}
	if prefix, subj, found := strings.Cut(ext, ":"); found && strings.HasPrefix(strings.ToLower(prefix), "wh_") {
		return NormalizeWebhookSubscriptionKey(prefix, subj)
	}
	return NormalizeWebhookSubscriptionKey("", ext)
}

// GitHubEventInput builds a structured GitHub issue/PR/workflow/repo proactive Event.
type GitHubEventInput struct {
	Grant             *reminder.GrantReference
	WebhookEndpointID string
	TenantID          string
	OwnerActorID      string
	Owner             string
	Repo              string
	Number            int64
	WorkflowRunID     int64
	EventType         string
	Action            string
	CommentID         string
	HeadSHA           string
	Conclusion        string
	ReviewState       string
	Merged            bool
	MergeableState    string
	CommentBody       string
	DeploymentState   string
	DeploymentEnv     string
	LabelName         string
	HasMention        bool
	State             string
	Summary           string
	Urgent            bool
	Actor             *EventActor
}

// GitHubEvent constructs a proactive Event for a GitHub issue, pull request,
// workflow run, or repository activity with normalized ExternalID and
// structured GitHubRef + Actor.
func GitHubEvent(input GitHubEventInput) (Event, error) {
	var (
		key SubscriptionKey
		err error
	)
	switch {
	case input.Number > 0:
		key, err = NormalizeGitHubIssueKey(input.Owner, input.Repo, input.Number)
	case input.WorkflowRunID > 0:
		key, err = NormalizeGitHubWorkflowRunKey(input.Owner, input.Repo, input.WorkflowRunID)
	default:
		key, err = NormalizeGitHubRepoKey(input.Owner, input.Repo)
	}
	if err != nil {
		return Event{}, err
	}
	kind := strings.TrimSpace(input.EventType)
	if kind == "" {
		kind = "issue_comment"
	}
	state := strings.TrimSpace(input.State)
	if state == "" {
		state = strings.TrimSpace(input.CommentID)
	}
	return Event{
		Grant:             input.Grant,
		WebhookEndpointID: strings.TrimSpace(input.WebhookEndpointID),
		TenantID:          input.TenantID,
		OwnerActorID:      input.OwnerActorID,
		Source:            SourceGitHub,
		ExternalID:        key.NormalizedKey,
		State:             state,
		Kind:              kind,
		Summary:           strings.TrimSpace(input.Summary),
		Urgent:            input.Urgent,
		Actor:             input.Actor,
		GitHub: &GitHubRef{
			Owner:           strings.ToLower(strings.TrimSpace(input.Owner)),
			Repo:            strings.ToLower(strings.TrimSpace(input.Repo)),
			Number:          input.Number,
			WorkflowRunID:   input.WorkflowRunID,
			EventType:       kind,
			Action:          strings.ToLower(strings.TrimSpace(input.Action)),
			CommentID:       strings.TrimSpace(input.CommentID),
			HeadSHA:         strings.ToLower(strings.TrimSpace(input.HeadSHA)),
			Conclusion:      strings.ToLower(strings.TrimSpace(input.Conclusion)),
			ReviewState:     strings.ToLower(strings.TrimSpace(input.ReviewState)),
			Merged:          input.Merged,
			MergeableState:  strings.ToLower(strings.TrimSpace(input.MergeableState)),
			CommentBody:     strings.TrimSpace(input.CommentBody),
			DeploymentState: strings.ToLower(strings.TrimSpace(input.DeploymentState)),
			DeploymentEnv:   strings.TrimSpace(input.DeploymentEnv),
			LabelName:       strings.TrimSpace(input.LabelName),
			HasMention:      input.HasMention,
		},
	}, nil
}

// LinearEventInput builds a structured Linear issue/comment proactive Event.
type LinearEventInput struct {
	Grant             *reminder.GrantReference
	WebhookEndpointID string
	TenantID          string
	OwnerActorID      string
	TeamKey           string
	TeamID            string
	TeamName          string
	Number            int64
	EventType         string
	CommentID         string
	ProjectName       string
	ProjectID         string
	ProjectSlug       string
	Labels            []string
	StateName         string
	PreviousStateName string
	StateChanged      bool
	AssigneeID        string
	AssigneeName      string
	AssigneeEmail     string
	AssigneeChanged   bool
	HasMention        bool
	Title             string
	Body              string
	State             string
	Summary           string
	Urgent            bool
	Actor             *EventActor
}

// LinearEvent constructs a proactive Event for a Linear issue or comment event
// with normalized ExternalID ("<team>-<number>") and structured LinearRef + Actor.
func LinearEvent(input LinearEventInput) (Event, error) {
	key, err := NormalizeLinearIssueKey(input.TeamKey, input.Number)
	if err != nil {
		return Event{}, err
	}
	kind := strings.TrimSpace(input.EventType)
	if kind == "" {
		kind = "issue_updated"
	}
	state := strings.TrimSpace(input.State)
	if state == "" {
		state = strings.TrimSpace(input.CommentID)
	}
	var cleanLabels []string
	for _, lbl := range input.Labels {
		if trimmed := strings.TrimSpace(lbl); trimmed != "" {
			cleanLabels = append(cleanLabels, trimmed)
		}
	}
	return Event{
		Grant:             input.Grant,
		WebhookEndpointID: strings.TrimSpace(input.WebhookEndpointID),
		TenantID:          input.TenantID,
		OwnerActorID:      input.OwnerActorID,
		Source:            SourceLinear,
		ExternalID:        key.NormalizedKey,
		State:             state,
		Kind:              kind,
		Summary:           strings.TrimSpace(input.Summary),
		Urgent:            input.Urgent,
		Actor:             input.Actor,
		Linear: &LinearRef{
			TeamKey:           strings.ToLower(strings.TrimSpace(input.TeamKey)),
			TeamID:            strings.TrimSpace(input.TeamID),
			TeamName:          strings.TrimSpace(input.TeamName),
			Number:            input.Number,
			EventType:         kind,
			CommentID:         strings.TrimSpace(input.CommentID),
			ProjectName:       strings.TrimSpace(input.ProjectName),
			ProjectID:         strings.TrimSpace(input.ProjectID),
			ProjectSlug:       strings.TrimSpace(input.ProjectSlug),
			Labels:            cleanLabels,
			StateName:         strings.TrimSpace(input.StateName),
			PreviousStateName: strings.TrimSpace(input.PreviousStateName),
			StateChanged:      input.StateChanged,
			AssigneeID:        strings.TrimSpace(input.AssigneeID),
			AssigneeName:      strings.TrimSpace(input.AssigneeName),
			AssigneeEmail:     strings.TrimSpace(input.AssigneeEmail),
			AssigneeChanged:   input.AssigneeChanged,
			HasMention:        input.HasMention,
			Title:             strings.TrimSpace(input.Title),
			Body:              strings.TrimSpace(input.Body),
		},
	}, nil
}

// WebhookEventInput builds a structured generic inbound Webhook proactive Event.
type WebhookEventInput struct {
	WebhookEndpointID string
	EndpointName      string
	TenantID          string
	OwnerActorID      string
	Adapter           string
	EventType         string
	SubjectKey        string
	DeliveryID        string
	DedupeKey         string
	State             string
	Summary           string
	Urgent            bool
	Actor             *EventActor
}

// WebhookEvent constructs a proactive Event for an inbound Webhook delivery.
func WebhookEvent(input WebhookEventInput) (Event, error) {
	hookID := strings.TrimSpace(input.WebhookEndpointID)
	if hookID == "" {
		return Event{}, ErrInvalidEvent
	}
	deliveryID := strings.TrimSpace(input.DeliveryID)
	dedupeKey := strings.TrimSpace(input.DedupeKey)
	externalID := firstNonEmpty(deliveryID, dedupeKey)
	bareSubject := strings.TrimSpace(input.SubjectKey)
	var subjectNorm string
	if bareSubject != "" {
		key, err := NormalizeWebhookSubscriptionKey(hookID, bareSubject)
		if err != nil {
			return Event{}, err
		}
		subjectNorm = key.NormalizedKey
		externalID = key.NormalizedKey
	} else if externalID != "" {
		externalID = hookID + ":" + externalID
	} else {
		return Event{}, ErrInvalidEvent
	}
	kind := strings.TrimSpace(input.EventType)
	if kind == "" {
		kind = "webhook.call"
	}
	state := strings.TrimSpace(input.State)
	if state == "" {
		state = firstNonEmpty(dedupeKey, deliveryID)
	}
	return Event{
		WebhookEndpointID: hookID,
		TenantID:          input.TenantID,
		OwnerActorID:      input.OwnerActorID,
		Source:            SourceWebhook,
		ExternalID:        externalID,
		State:             state,
		Kind:              kind,
		Summary:           strings.TrimSpace(input.Summary),
		Urgent:            input.Urgent,
		Actor:             input.Actor,
		Webhook: &WebhookRef{
			WebhookID:    hookID,
			EndpointName: strings.TrimSpace(input.EndpointName),
			Adapter:      strings.ToLower(strings.TrimSpace(input.Adapter)),
			EventType:    kind,
			SubjectKey:   subjectNorm,
			BareSubject:  bareSubject,
			DeliveryID:   deliveryID,
			DedupeKey:    dedupeKey,
		},
	}, nil
}

// ClassifyEventActor returns the structured actor kind for an outside event.
// Non-human structural signals (CI event kinds, GitHub [bot] suffix, RFC 3834
// Auto-Submitted headers, no-reply mail local-parts, herdr machine transitions)
// always take precedence, and uncertain/missing metadata defaults to
// EventActorUnknown (non-human) so ended tasks are never accidentally revived.
func ClassifyEventActor(event Event) EventActorKind {
	if event.Actor != nil {
		switch event.Actor.Kind {
		case EventActorBot, EventActorCI, EventActorAutomated, EventActorSystem:
			return event.Actor.Kind
		}
		if event.Actor.AutoSubmitted {
			return EventActorAutomated
		}
	}
	sourceType, _ := NormalizeSubscriptionSourceType(event.Source)
	switch sourceType {
	case SubscriptionSourceHerdr:
		switch strings.ToLower(strings.TrimSpace(event.Kind)) {
		case HerdrAgentBlocked, HerdrAgentFinished, HerdrCoreAgentError, HerdrCoreTerminalChanged:
			return EventActorSystem
		}
	case SubscriptionSourceGitHub:
		if isGitHubCIEventKind(event.Kind) || (event.GitHub != nil && isGitHubCIEventKind(event.GitHub.EventType)) {
			return EventActorCI
		}
		if event.Actor != nil && (isGitHubBotHandle(event.Actor.Handle) || isGitHubBotHandle(event.Actor.DisplayName)) {
			return EventActorBot
		}
	case SubscriptionSourceLinear:
		if event.Actor != nil && isLinearBotActor(event.Actor) {
			return EventActorBot
		}
	case SubscriptionSourceWebhook:
		// Generic inbound webhooks are machine-originated by default so
		// automated alerts never revive ended Tasks.
		if event.Actor == nil || event.Actor.Kind != EventActorHuman {
			return EventActorAutomated
		}
	case SubscriptionSourceMail:
		if event.Actor != nil && event.Actor.Email != "" && isAutomatedMailAddress(event.Actor.Email) {
			return EventActorAutomated
		}
	}
	if strings.EqualFold(strings.TrimSpace(event.Source), reminder.ListenerSlack) && event.Actor != nil {
		if isSlackBotActor(event.Actor) {
			return EventActorBot
		}
	}
	if event.Actor != nil && event.Actor.Kind == EventActorHuman {
		return EventActorHuman
	}
	return EventActorUnknown
}

func isSlackBotActor(actor *EventActor) bool {
	if actor == nil {
		return false
	}
	for _, raw := range []string{actor.ID, actor.Handle, actor.DisplayName} {
		norm := strings.ToLower(strings.TrimSpace(raw))
		if norm == "" {
			continue
		}
		if norm == "uslackbot" || norm == "slackbot" || strings.HasPrefix(norm, "bot:") || strings.HasSuffix(norm, "[bot]") || strings.HasPrefix(norm, "b0") && len(norm) >= 9 {
			return true
		}
	}
	return false
}

func slackActorFromSender(sender string) *EventActor {
	trimmed := strings.TrimSpace(sender)
	if trimmed == "" {
		return nil
	}
	actor := &EventActor{ID: trimmed, Handle: trimmed}
	if isSlackBotActor(actor) {
		actor.Kind = EventActorBot
		return actor
	}
	actor.Kind = EventActorHuman
	return actor
}

// IsHumanAuthoredEvent reports whether an outside event is verified to be
// human-authored and therefore eligible to resume an ended subscribed Task.
func IsHumanAuthoredEvent(event Event) bool {
	return ClassifyEventActor(event) == EventActorHuman
}

// mailActorFromHeader derives structured EventActor metadata from an RFC 5322
// From header and RFC 3834/2919 automated-submission headers. Missing or
// unparseable addresses default conservatively to EventActorUnknown.
func mailActorFromHeader(fromHeader string, autoSubmitted bool) *EventActor {
	fromHeader = strings.TrimSpace(fromHeader)
	actor := &EventActor{AutoSubmitted: autoSubmitted}
	if fromHeader != "" {
		if parsed, err := mail.ParseAddress(fromHeader); err == nil {
			actor.Email = normalizeStructuredEmailAddress(parsed.Address)
			actor.DisplayName = strings.TrimSpace(parsed.Name)
		} else {
			actor.Email = normalizeStructuredEmailAddress(fromHeader)
		}
	}
	switch {
	case autoSubmitted:
		actor.Kind = EventActorAutomated
	case actor.Email == "":
		actor.Kind = EventActorUnknown
	case isAutomatedMailAddress(actor.Email):
		actor.Kind = EventActorAutomated
	default:
		actor.Kind = EventActorHuman
	}
	return actor
}

func isGitHubCIEventKind(kind string) bool {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "check_run", "check_suite", "status", "workflow_run", "workflow_job", "deployment", "deployment_status", "ci", "ci_status":
		return true
	default:
		return false
	}
}

func isGitHubBotHandle(handle string) bool {
	normalized := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(handle, "@")))
	if normalized == "" {
		return false
	}
	if strings.HasSuffix(normalized, "[bot]") {
		return true
	}
	switch normalized {
	case "ghost", "web-flow", "github-actions", "dependabot", "renovate-bot", "codecov":
		return true
	default:
		return false
	}
}

func isLinearBotActor(actor *EventActor) bool {
	if actor == nil {
		return false
	}
	handle := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(actor.Handle, "@")))
	if strings.HasSuffix(handle, "[bot]") || strings.HasSuffix(handle, "-bot") || handle == "linear" {
		return true
	}
	if actor.Email != "" && isAutomatedMailAddress(actor.Email) {
		return true
	}
	return false
}

func isAutomatedMailAddress(email string) bool {
	local, _, ok := strings.Cut(strings.ToLower(strings.TrimSpace(email)), "@")
	if !ok || local == "" {
		return true
	}
	// Strip RFC 5233 plus-subaddressing (e.g. "noreply+123@github.com").
	if base, _, hasPlus := strings.Cut(local, "+"); hasPlus {
		local = base
	}
	switch local {
	case "noreply", "no-reply", "no_reply", "donotreply", "do-not-reply", "do_not_reply",
		"mailer-daemon", "postmaster", "bounce", "bounces",
		"notifications", "notification", "notify",
		"automated", "auto-reply", "autoreply", "autoresponder",
		"daemon", "robot", "bot", "ci", "builds", "build", "alerts", "alert", "system":
		return true
	}
	for _, prefix := range []string{"noreply", "no-reply", "no_reply", "donotreply", "do-not-reply", "mailer-daemon", "bounces-"} {
		if strings.HasPrefix(local, prefix) {
			return true
		}
	}
	return false
}

// subscriptionEventDedupeKey hashes the canonical identity of one inbound
// event state so retried jobs and replayed polls never double-deliver.
func subscriptionEventDedupeKey(event Event) string {
	sum := sha256.Sum256([]byte(
		strings.ToLower(strings.TrimSpace(event.Source)) + "\x00" +
			strings.TrimSpace(event.ExternalID) + "\x00" +
			strings.TrimSpace(event.State),
	))
	return hex.EncodeToString(sum[:])
}
