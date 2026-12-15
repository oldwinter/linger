package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/eventupgrade"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const agentRoutineRequestMaxBytes = 256 << 10

func (a *App) createAgentRoutine(c *gin.Context) {
	raw, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentCreateRoutineRequest](c)
	if !ok {
		return
	}
	if !reminder.IsCanonicalScheduleKind(string(request.Schedule.Kind)) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine schedule kind is invalid")
		return
	}
	action := "create_routine"
	if request.Schedule.Kind == teamhubagentapi.EventListener {
		action = "manage_event_listener_routine"
	}
	authority, ok := a.authorizeAgentRoutineContext(c, action)
	if !ok {
		return
	}
	schedule, err := reminder.ParseSchedule(reminderSchedule(request.Schedule))
	if a.writeAgentRoutineError(c, err) {
		return
	}
	if schedule.Kind == "event_listener" {
		resolvedRules, whErr := a.resolveAgentEventRuleWebhooks(c.Request.Context(), authority, schedule.EventRules)
		if a.writeAgentRoutineError(c, whErr) {
			return
		}
		schedule.EventRules = resolvedRules
	}
	var effortOverride, runsInMode, resultsToMode *string
	if request.ReasoningEffortOverride != nil {
		v := string(*request.ReasoningEffortOverride)
		effortOverride = &v
	}
	if request.RunsInMode != nil {
		v := string(*request.RunsInMode)
		runsInMode = &v
	}
	if request.ResultsToMode != nil {
		v := string(*request.ResultsToMode)
		resultsToMode = &v
	}
	if targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId); crossAgent {
		result, err := a.reminders.CreateForTargetAgent(c.Request.Context(), authority, targetAgentID, agentauth.IdempotencyKey("create_routine", request.InvocationId), hashRoutineBody(raw), reminder.CreateInput{
			Name: request.Name, Instruction: request.Instruction, MentionActorID: request.MentionActorId, Cadence: schedule,
			ModelOverride: request.ModelOverride, ReasoningEffortOverride: effortOverride,
			WorkItemID: request.WorkItemId, MissedRunGraceMinutes: request.MissedRunGraceMinutes,
			RunsInMode: runsInMode, ResultsToMode: resultsToMode, PrecheckCommand: request.PrecheckCommand,
			QuietWhenUnchanged: request.QuietWhenUnchanged, FailLoudOnMissingSource: request.FailLoudOnMissingSource,
			TrackingItemID: valueOrEmpty(request.TrackingItemId), TrackingPurpose: valueOrEmpty(request.TrackingPurpose),
		})
		if a.writeAgentRoutineError(c, err) {
			return
		}
		a.finishAgentRoutineForAuth(c, authority, result)
		return
	}
	room, ok := a.resolveAgentRoutineRoom(c, authority)
	if !ok {
		return
	}
	mention := request.MentionActorId
	if mention != nil && *mention == "self" {
		actorID := room.ActorID
		mention = &actorID
	}
	result, err := a.reminders.Create(c.Request.Context(), reminder.AgentCaller(room), room.RoomID, agentauth.IdempotencyKey("create_routine", request.InvocationId), hashRoutineBody(raw), reminder.CreateInput{
		Name: request.Name, Instruction: request.Instruction, MentionActorID: mention, Cadence: schedule,
		ModelOverride: request.ModelOverride, ReasoningEffortOverride: effortOverride,
		WorkItemID: request.WorkItemId, MissedRunGraceMinutes: request.MissedRunGraceMinutes,
		RunsInMode: runsInMode, ResultsToMode: resultsToMode, PrecheckCommand: request.PrecheckCommand,
		QuietWhenUnchanged: request.QuietWhenUnchanged, FailLoudOnMissingSource: request.FailLoudOnMissingSource,
		TrackingItemID: valueOrEmpty(request.TrackingItemId), TrackingPurpose: valueOrEmpty(request.TrackingPurpose),
	})
	if a.writeAgentRoutineError(c, err) {
		return
	}
	a.finishAgentRoutineForAuth(c, authority, result)
}

func (a *App) listAgentRoutines(c *gin.Context) {
	_, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentRoutineCommandRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, "list_routines")
	if !ok {
		return
	}
	var (
		page reminder.Page
		err  error
	)
	if targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId); crossAgent {
		page, err = a.reminders.ListForTargetAgent(c.Request.Context(), authority, targetAgentID, "", reminderMaxList)
	} else {
		room, roomOK := a.resolveAgentRoutineRoom(c, authority)
		if !roomOK {
			return
		}
		page, err = a.reminders.List(c.Request.Context(), room, "", reminderMaxList)
	}
	if a.writeAgentRoutineError(c, err) {
		return
	}
	routines := make([]teamhubagentapi.AgentRoutine, 0, len(page.Items))
	for _, item := range page.Items {
		routines = append(routines, a.agentRoutineModelForAuth(authority, item))
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentListRoutinesResponse{
		Routines: routines,
	})
}

func (a *App) getAgentRoutine(c *gin.Context) {
	_, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentGetRoutineRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, "list_routines")
	if !ok {
		return
	}
	var (
		item reminder.Reminder
		err  error
	)
	if targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId); crossAgent {
		item, err = a.reminders.GetForTargetAgent(c.Request.Context(), authority, targetAgentID, request.RoutineId)
	} else {
		room, roomOK := a.resolveAgentRoutineRoom(c, authority)
		if !roomOK {
			return
		}
		item, err = a.reminders.Get(c.Request.Context(), room, request.RoutineId)
	}
	if a.writeAgentRoutineError(c, err) {
		return
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentRoutineResponse{
		Routine: a.agentRoutineModelForAuth(authority, item),
	})
}

const triggerOptionsMaxRoutinePages = 25

type triggerOptionsDeps struct {
	listConnectedApps    func(ctx context.Context, token string) ([]string, bool, error)
	listRoomRoutinesPage func(ctx context.Context, room reminder.Authority, cursor string, limit int32) (reminder.Page, bool, error)
	listWebhooks         func(ctx context.Context, auth webhook.Authority) ([]webhook.Endpoint, bool, error)
}

func (a *App) defaultTriggerOptionsDeps() triggerOptionsDeps {
	return triggerOptionsDeps{
		listConnectedApps: func(ctx context.Context, token string) ([]string, bool, error) {
			if a.agentConnectedApps == nil {
				return nil, false, nil
			}
			connections, err := a.agentConnectedApps.List(ctx, token)
			if err != nil {
				return nil, true, err
			}
			keys := make([]string, 0, len(connections))
			for _, conn := range connections {
				if key := strings.ToLower(strings.TrimSpace(conn.AppKey)); key != "" {
					keys = append(keys, key)
				}
			}
			return keys, true, nil
		},
		listRoomRoutinesPage: func(ctx context.Context, room reminder.Authority, cursor string, limit int32) (reminder.Page, bool, error) {
			if a.reminders == nil {
				return reminder.Page{}, false, nil
			}
			page, err := a.reminders.List(ctx, room, cursor, limit)
			if err != nil {
				return reminder.Page{}, true, err
			}
			return page, true, nil
		},
		listWebhooks: func(ctx context.Context, auth webhook.Authority) ([]webhook.Endpoint, bool, error) {
			if a.webhooks == nil {
				return nil, false, nil
			}
			endpoints, err := a.webhooks.List(ctx, auth, webhook.DefaultListLimit)
			if err != nil {
				return nil, true, err
			}
			return endpoints, true, nil
		},
	}
}

func (a *App) getAgentRoutineTriggerOptions(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	authority, err := a.agentAuth.Authorize(c.Request.Context(), token, "get_routine_trigger_options")
	if a.writeAgentRoutineError(c, err) {
		return
	}
	if authority.RoomID == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Routines are only available in the current room")
		return
	}
	room, ok := a.resolveAgentRoutineRoom(c, authority)
	if !ok {
		return
	}
	a.respondAgentRoutineTriggerOptions(c, token, authority, room, a.defaultTriggerOptionsDeps())
}

func (a *App) respondAgentRoutineTriggerOptions(
	c *gin.Context,
	token string,
	authority agentauth.Authorization,
	room reminder.Authority,
	deps triggerOptionsDeps,
) {
	availability := teamhubagentapi.AgentRoutineTriggerAvailability{
		ConnectedApps: teamhubagentapi.Unconfigured,
		RoomRoutines:  teamhubagentapi.Unconfigured,
		Webhooks:      teamhubagentapi.Unconfigured,
	}
	warnings := make([]string, 0)

	connectedAppKeys := map[string]bool{}
	if deps.listConnectedApps != nil {
		keys, configured, listErr := deps.listConnectedApps(c.Request.Context(), token)
		switch {
		case !configured:
			availability.ConnectedApps = teamhubagentapi.Unconfigured
		case listErr != nil:
			availability.ConnectedApps = teamhubagentapi.Unavailable
			warnings = append(warnings, "Connected apps lookup is temporarily unavailable; app_listeners connectivity may be incomplete.")
			if a.logger != nil {
				a.logger.Warn("trigger-options connected apps lookup failed", "request_id", c.GetString("request_id"), "error", listErr.Error())
			}
		default:
			availability.ConnectedApps = teamhubagentapi.Available
			for _, key := range keys {
				if normalized := strings.ToLower(strings.TrimSpace(key)); normalized != "" {
					connectedAppKeys[normalized] = true
				}
			}
		}
	}

	roomRoutines := []reminder.Reminder{}
	if deps.listRoomRoutinesPage != nil {
		items, configured, truncated, listErr := collectEnabledRoomListeners(c.Request.Context(), room, deps.listRoomRoutinesPage, triggerOptionsMaxRoutinePages)
		switch {
		case !configured:
			availability.RoomRoutines = teamhubagentapi.Unconfigured
		case listErr != nil:
			availability.RoomRoutines = teamhubagentapi.Unavailable
			warnings = append(warnings, "Room routines lookup is temporarily unavailable; active_listener_count may be incomplete.")
			if a.logger != nil {
				a.logger.Warn("trigger-options room routines lookup failed", "request_id", c.GetString("request_id"), "error", listErr.Error())
			}
		case truncated:
			availability.RoomRoutines = teamhubagentapi.Unavailable
			roomRoutines = items
			warnings = append(warnings, "Room routines scan reached its pagination limit; active_listener_count may be incomplete.")
			if a.logger != nil {
				a.logger.Warn("trigger-options room routines scan truncated", "request_id", c.GetString("request_id"), "room_id", room.RoomID)
			}
		default:
			availability.RoomRoutines = teamhubagentapi.Available
			roomRoutines = items
		}
	}

	webhookSummaries := make([]teamhubagentapi.AgentRoutineWebhookSummary, 0)
	if deps.listWebhooks != nil && authority.Principal != nil && authority.UserArtifactOwnerActorID != "" {
		whAuth := webhook.Authority{
			TenantID:         authority.TenantID,
			OwnerActorID:     authority.UserArtifactOwnerActorID,
			CreatedByActorID: authority.AgentActorID,
		}
		endpoints, configured, listErr := deps.listWebhooks(c.Request.Context(), whAuth)
		switch {
		case !configured:
			availability.Webhooks = teamhubagentapi.Unconfigured
		case listErr != nil:
			availability.Webhooks = teamhubagentapi.Unavailable
			warnings = append(warnings, "Webhook endpoints lookup is temporarily unavailable; webhooks.endpoints may be incomplete.")
			if a.logger != nil {
				a.logger.Warn("trigger-options webhooks lookup failed", "request_id", c.GetString("request_id"), "error", listErr.Error())
			}
		default:
			encodeFailed := false
			for _, ep := range endpoints {
				handle, encErr := a.encodeAgentWebhookID(whAuth, ep.ID)
				if encErr != nil {
					encodeFailed = true
					continue
				}
				webhookSummaries = append(webhookSummaries, teamhubagentapi.AgentRoutineWebhookSummary{
					Id:      handle,
					Name:    ep.Name,
					Adapter: teamhubagentapi.WebhookAdapter(ep.Adapter),
					Enabled: ep.Enabled,
				})
			}
			if encodeFailed {
				availability.Webhooks = teamhubagentapi.Unavailable
				warnings = append(warnings, "Webhook handle encoding is temporarily unavailable; webhooks.endpoints may be incomplete.")
				if a.logger != nil {
					a.logger.Warn("trigger-options webhook handle encoding failed", "request_id", c.GetString("request_id"))
				}
			} else {
				availability.Webhooks = teamhubagentapi.Available
			}
		}
	}

	if len(warnings) > 0 {
		availability.Warnings = &warnings
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, buildAgentRoutineTriggerOptions(room.RoomID, connectedAppKeys, roomRoutines, webhookSummaries, availability))
}

func collectEnabledRoomListeners(
	ctx context.Context,
	room reminder.Authority,
	listPage func(ctx context.Context, room reminder.Authority, cursor string, limit int32) (reminder.Page, bool, error),
	maxPages int,
) ([]reminder.Reminder, bool, bool, error) {
	if maxPages < 1 {
		maxPages = 1
	}
	enabledListeners := make([]reminder.Reminder, 0)
	cursor := ""
	for pageIdx := 0; pageIdx < maxPages; pageIdx++ {
		page, configured, err := listPage(ctx, room, cursor, reminder.MaxRemindersPerRoom)
		if !configured {
			return nil, false, false, nil
		}
		if err != nil {
			return nil, true, false, err
		}
		for _, item := range page.Items {
			if item.Listener != nil && item.Enabled {
				enabledListeners = append(enabledListeners, item)
			}
		}
		if !page.HasMore || page.NextCursor == "" {
			return enabledListeners, true, false, nil
		}
		if page.NextCursor == cursor {
			return enabledListeners, true, true, nil
		}
		cursor = page.NextCursor
	}
	return enabledListeners, true, true, nil
}

func buildAgentRoutineTriggerOptions(
	roomID string,
	connectedAppKeys map[string]bool,
	roomRoutines []reminder.Reminder,
	webhookSummaries []teamhubagentapi.AgentRoutineWebhookSummary,
	availability teamhubagentapi.AgentRoutineTriggerAvailability,
) teamhubagentapi.AgentRoutineTriggerOptionsResponse {
	cadences := []teamhubagentapi.AgentRoutineCadenceOption{
		{
			Kind:             teamhubagentapi.AgentRoutineCadenceOptionKindDaily,
			Description:      "Repeat once every day at a local 24-hour HH:MM clock time.",
			CliFlags:         []string{"--daily", "--timezone"},
			RequiresTimezone: true,
		},
		{
			Kind:             teamhubagentapi.AgentRoutineCadenceOptionKindWeekly,
			Description:      "Repeat on selected weekdays at a local 24-hour HH:MM clock time.",
			CliFlags:         []string{"--weekly", "--weekday", "--timezone"},
			RequiresTimezone: true,
		},
		{
			Kind:             teamhubagentapi.AgentRoutineCadenceOptionKindEveryNMinutes,
			Description:      "Repeat on a fixed interval grid in 10-minute increments (10 to 10080 minutes).",
			CliFlags:         []string{"--every-minutes"},
			RequiresTimezone: false,
		},
		{
			Kind:             teamhubagentapi.AgentRoutineCadenceOptionKindCron,
			Description:      "Repeat on a standard 5-field cron schedule (minimum 10-minute interval).",
			CliFlags:         []string{"--cron", "--timezone"},
			RequiresTimezone: false,
		},
		{
			Kind:             teamhubagentapi.AgentRoutineCadenceOptionKindOnce,
			Description:      "Fire once at a relative duration (--in) or explicit RFC 3339 time (--at), then stop.",
			CliFlags:         []string{"--in", "--at", "--timezone"},
			RequiresTimezone: false,
		},
		{
			Kind:             teamhubagentapi.AgentRoutineCadenceOptionKindOnceWait,
			Description:      "Wait once for an external event (including a single GitHub Actions workflow run URL via --wait-run) or until a fallback deadline (--for, --by, or default 30d TTL).",
			CliFlags:         []string{"--wait-source", "--wait-key", "--wait-kind", "--wait-run", "--wait-conclusion", "--for", "--by"},
			RequiresTimezone: false,
		},
		{
			Kind:             teamhubagentapi.AgentRoutineCadenceOptionKindWatchPr,
			Description:      "Composite push-gated GitHub PR/CI watcher with bounded safe repair attempts.",
			CliFlags:         []string{"watch-pr", "--for", "--by", "--max-attempts"},
			RequiresTimezone: false,
		},
		{
			Kind:             teamhubagentapi.AgentRoutineCadenceOptionKindEventListener,
			Description:      "Persistent multi-rule event listener (`--on`, repeatable 1-8 OR rules, AND filters within a rule) with in-flight folding per business key (up to 20 follow-up events per running execution).",
			CliFlags:         []string{"--on"},
			RequiresTimezone: false,
		},
	}

	maxEventRules := reminder.MaxEventRulesPerRoutine
	maxFoldedEvents := reminder.MaxFoldedEventsPerRun
	limits := teamhubagentapi.AgentRoutineTriggerLimits{
		MinIntervalMinutes:        10,
		MaxIntervalMinutes:        10080,
		IntervalStepMinutes:       10,
		MaxRoutinesPerRoom:        reminder.MaxRemindersPerRoom,
		OnceWaitDefaultTtlSeconds: int(reminder.DefaultOnceWaitTTL.Seconds()),
		WatchPrDefaultTtlSeconds:  int(reminder.WatchPRDefaultDuration.Seconds()),
		WatchPrMaxTtlSeconds:      int(reminder.WatchPRMaxDuration.Seconds()),
		WatchPrDefaultMaxAttempts: reminder.WatchPRDefaultMaxAttempts,
		WatchPrMaxAttempts:        reminder.WatchPRMaxAttempts,
		MaxEventRulesPerRoutine:   &maxEventRules,
		MaxFoldedEventsPerRun:     &maxFoldedEvents,
	}

	listenerApps := []teamhubagentapi.AgentRoutineAppListenerOptionApp{
		teamhubagentapi.AgentRoutineAppListenerOptionAppGmail,
		teamhubagentapi.AgentRoutineAppListenerOptionAppOutlook,
		teamhubagentapi.AgentRoutineAppListenerOptionAppGoogleCalendar,
		teamhubagentapi.AgentRoutineAppListenerOptionAppOutlookCalendar,
		teamhubagentapi.AgentRoutineAppListenerOptionAppSlack,
		teamhubagentapi.AgentRoutineAppListenerOptionAppFeishuMail,
	}
	listenerCounts := map[string]int{}
	listenerEnabled := map[string]bool{}
	for _, r := range roomRoutines {
		if r.Listener == nil || !r.Enabled {
			continue
		}
		appKey := strings.ToLower(strings.TrimSpace(r.Listener.App))
		listenerCounts[appKey]++
		listenerEnabled[appKey] = true
	}
	appListeners := make([]teamhubagentapi.AgentRoutineAppListenerOption, 0, len(listenerApps))
	for _, app := range listenerApps {
		key := string(app)
		appListeners = append(appListeners, teamhubagentapi.AgentRoutineAppListenerOption{
			App:                 app,
			Connected:           connectedAppKeys[key],
			ActiveListenerCount: listenerCounts[key],
			ListenerEnabled:     listenerEnabled[key],
		})
	}

	watchPRDescriptions := map[string]string{
		"ci_finished":    "A single check_run completed, or a CI check or workflow finished with a non-conclusive conclusion (for example neutral, skipped, or cancelled).",
		"ci_passed":      "A check_suite, workflow_run, or commit status completed with conclusion success.",
		"ci_failed":      "A CI check or workflow failed on the PR head.",
		"pr_conflicted":  "Pull request became conflicted with its base branch.",
		"pr_merged":      "Pull request was merged (terminal).",
		"pr_closed":      "Pull request was closed without merge (terminal).",
		"review":         "Pull request review submitted (approved, changes_requested, commented, dismissed).",
		"review_comment": "Inline code review comment added on the pull request.",
		"comment":        "Issue/PR conversation comment added on the pull request.",
		"pr_pushed":      "New commit pushed to the pull request head branch (re-arms CI).",
	}
	watchPRKinds := make([]teamhubagentapi.AgentRoutineOnceWaitEventKindOption, 0, len(reminder.DefaultWatchPREventKinds()))
	for _, kind := range reminder.DefaultWatchPREventKinds() {
		watchPRKinds = append(watchPRKinds, teamhubagentapi.AgentRoutineOnceWaitEventKindOption{
			Kind:        kind,
			Description: watchPRDescriptions[kind],
		})
	}
	onceWaitSources := []teamhubagentapi.AgentRoutineOnceWaitSourceOption{
		{
			Source:           teamhubagentapi.AgentRoutineOnceWaitSourceOptionSourceGithub,
			Description:      "GitHub pull request, issue, deployment, security alert, and Actions workflow run events; plain once_wait matches normalized canonical event kinds (including workflow_finished on owner/repo#run:<runId> with optional conclusion filter) as well as raw X-GitHub-Event names (use automation watch-pr for push-gated PR/CI repair).",
			KeyFormat:        "owner/repo#number, owner/repo#run:<runId> (or Actions run URL), or owner/repo",
			WatchPrSupported: true,
			EventKinds: []teamhubagentapi.AgentRoutineOnceWaitEventKindOption{
				{Kind: "issue_opened", Description: "GitHub issue opened (X-GitHub-Event: issues, action: opened)."},
				{Kind: "issue_closed", Description: "GitHub issue closed (X-GitHub-Event: issues, action: closed)."},
				{Kind: "pr_opened", Description: "Pull request opened or reopened (X-GitHub-Event: pull_request, action: opened/reopened)."},
				{Kind: "pr_ready", Description: "Draft pull request marked ready for review (X-GitHub-Event: pull_request, action: ready_for_review)."},
				{Kind: "labeled", Description: "Label applied to a GitHub issue or pull request (action: labeled)."},
				{Kind: "mentioned", Description: "Actor @mentioned in an issue, PR, or comment body."},
				{Kind: "review_requested", Description: "Reviewer requested on a pull request (X-GitHub-Event: pull_request, action: review_requested)."},
				{Kind: "assigned", Description: "Assignee added to an issue or pull request (action: assigned)."},
				{Kind: "deploy_finished", Description: "Deployment status reached a terminal state (X-GitHub-Event: deployment_status)."},
				{Kind: "security_alert", Description: "Repository security alert (Dependabot, code scanning, credential scanning, or vulnerability alert)."},
				{Kind: "workflow_finished", Description: "Single GitHub Actions workflow run completed on owner/repo#run:<runId> (optional conclusion filter via --wait-conclusion failure|success|cancelled|timed_out)."},
				{Kind: "pull_request", Description: "Raw pull request lifecycle event (X-GitHub-Event: pull_request)."},
				{Kind: "pull_request_review", Description: "Raw pull request review event (X-GitHub-Event: pull_request_review)."},
				{Kind: "pull_request_review_comment", Description: "Raw inline review comment event (X-GitHub-Event: pull_request_review_comment)."},
				{Kind: "issue_comment", Description: "Raw conversation comment event (X-GitHub-Event: issue_comment)."},
				{Kind: "issues", Description: "Raw GitHub issue lifecycle event (X-GitHub-Event: issues)."},
				{Kind: "check_run", Description: "Raw GitHub check run event (X-GitHub-Event: check_run)."},
				{Kind: "check_suite", Description: "Raw GitHub check suite event (X-GitHub-Event: check_suite)."},
				{Kind: "workflow_run", Description: "Raw GitHub Actions workflow run event (X-GitHub-Event: workflow_run)."},
				{Kind: "deployment_status", Description: "Raw GitHub deployment status event (X-GitHub-Event: deployment_status)."},
				{Kind: "status", Description: "Raw commit status event when payload carries an issue or PR number (X-GitHub-Event: status)."},
			},
		},
		{
			Source:           teamhubagentapi.AgentRoutineOnceWaitSourceOptionSourceLinear,
			Description:      "Linear issue and comment webhook events; plain once_wait matches lowercase <type>.<action> event names.",
			KeyFormat:        "issue identifier (for example eng-123)",
			WatchPrSupported: false,
			EventKinds: []teamhubagentapi.AgentRoutineOnceWaitEventKindOption{
				{Kind: "issue.create", Description: "Linear issue created (Linear-Event: Issue, action: create)."},
				{Kind: "issue.update", Description: "Linear issue fields, workflow state, or assignee updated (Linear-Event: Issue, action: update)."},
				{Kind: "issue.remove", Description: "Linear issue removed (Linear-Event: Issue, action: remove)."},
				{Kind: "comment.create", Description: "New comment posted on a Linear issue (Linear-Event: Comment, action: create)."},
				{Kind: "comment.update", Description: "Existing Linear issue comment updated (Linear-Event: Comment, action: update)."},
				{Kind: "comment.remove", Description: "Linear issue comment removed (Linear-Event: Comment, action: remove)."},
			},
		},
		{
			Source:           teamhubagentapi.AgentRoutineOnceWaitSourceOptionSourceWebhook,
			Description:      "Custom inbound webhook events matched by adapter raw event_type (for example webhook.call, incident.triggered, or stripe.event); omit --wait-kind to match any event.",
			KeyFormat:        "normalized subject key from webhook payload",
			WatchPrSupported: false,
			EventKinds:       []teamhubagentapi.AgentRoutineOnceWaitEventKindOption{},
		},
	}

	allAdapters := webhook.AllAdapters()
	supportedAdapters := make([]teamhubagentapi.WebhookAdapter, 0, len(allAdapters))
	for _, adapter := range allAdapters {
		supportedAdapters = append(supportedAdapters, teamhubagentapi.WebhookAdapter(adapter))
	}
	if webhookSummaries == nil {
		webhookSummaries = []teamhubagentapi.AgentRoutineWebhookSummary{}
	}
	eventListenerSources := buildEventListenerTriggerSources(connectedAppKeys, webhookSummaries)

	return teamhubagentapi.AgentRoutineTriggerOptionsResponse{
		RoomId:               roomID,
		Cadences:             cadences,
		Limits:               limits,
		AppListeners:         appListeners,
		OnceWaitSources:      onceWaitSources,
		WatchPrEventKinds:    watchPRKinds,
		EventListenerSources: &eventListenerSources,
		Webhooks: teamhubagentapi.AgentRoutineWebhookOptions{
			SupportedAdapters: supportedAdapters,
			Endpoints:         webhookSummaries,
		},
		Availability: availability,
	}
}

func buildEventListenerTriggerSources(
	connectedAppKeys map[string]bool,
	webhookSummaries []teamhubagentapi.AgentRoutineWebhookSummary,
) []teamhubagentapi.AgentRoutineEventListenerSourceOption {
	hasEnabledWebhook := false
	hasEnabledGitHubWebhook := false
	hasEnabledLinearWebhook := false
	for _, ep := range webhookSummaries {
		if !ep.Enabled {
			continue
		}
		hasEnabledWebhook = true
		switch ep.Adapter {
		case teamhubagentapi.WebhookAdapterGitHub:
			hasEnabledGitHubWebhook = true
		case teamhubagentapi.WebhookAdapterLinear:
			hasEnabledLinearWebhook = true
		}
	}

	catalog := reminder.EventListenerCatalog()
	out := make([]teamhubagentapi.AgentRoutineEventListenerSourceOption, 0, len(catalog))
	for _, spec := range catalog {
		connected := false
		hint := ""
		switch spec.Source {
		case "github":
			connected = hasEnabledGitHubWebhook
			if !connected {
				hint = "Create an enabled GitHub webhook (teamhub webhook create --adapter github) and register its ingest URL in GitHub repository settings."
			}
		case "linear":
			connected = hasEnabledLinearWebhook
			if !connected {
				hint = "Create an enabled Linear webhook (teamhub webhook create --adapter linear) and register its ingest URL in Linear settings."
			}
		case "webhook":
			connected = hasEnabledWebhook
			if !connected {
				hint = "Create an enabled inbound webhook (teamhub webhook create) to receive webhook.call events."
			}
		case "slack":
			connected = connectedAppKeys["slack"]
			if !connected {
				hint = "Connect Slack in LingerX Connected Apps to receive Slack events."
			}
		case "gmail":
			connected = connectedAppKeys["gmail"]
			if !connected {
				hint = "Connect Gmail in LingerX Connected Apps to receive Gmail inbox events."
			}
		case "outlook":
			connected = connectedAppKeys["outlook"]
			if !connected {
				hint = "Connect Outlook in LingerX Connected Apps to receive Outlook inbox events."
			}
		case "feishu_mail":
			connected = connectedAppKeys["feishu_mail"]
			if !connected {
				hint = "Connect Feishu Mail in LingerX Connected Apps to receive Feishu Mail inbox events."
			}
		case "calendar":
			connected = connectedAppKeys["google_calendar"] || connectedAppKeys["outlook_calendar"] || connectedAppKeys["outlook"]
			if !connected {
				hint = "Connect Google Calendar or Outlook Calendar in LingerX Connected Apps to receive calendar events."
			}
		}

		events := make([]teamhubagentapi.AgentRoutineOnceWaitEventKindOption, 0, len(spec.Events))
		for _, ev := range spec.Events {
			events = append(events, teamhubagentapi.AgentRoutineOnceWaitEventKindOption{
				Kind:        ev.Event,
				Description: ev.Description,
			})
		}
		opt := teamhubagentapi.AgentRoutineEventListenerSourceOption{
			Source:      teamhubagentapi.RoutineEventRuleSource(spec.Source),
			Description: spec.Description,
			Connected:   connected,
			Events:      events,
			FilterKeys:  append([]string(nil), spec.FilterKeys...),
		}
		if hint != "" {
			opt.ConnectionHint = &hint
		}
		out = append(out, opt)
	}
	return out
}

func (a *App) pauseAgentRoutine(c *gin.Context) {
	a.setAgentRoutineEnabled(c, "pause_routine", false)
}

func (a *App) enableAgentRoutine(c *gin.Context) {
	a.setAgentRoutineEnabled(c, "enable_routine", true)
}

func (a *App) setAgentRoutineEnabled(c *gin.Context, tool string, enabled bool) {
	raw, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentRoutineIdRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, tool)
	if !ok {
		return
	}
	if targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId); crossAgent {
		result, err := a.reminders.UpdateForTargetAgent(c.Request.Context(), authority, targetAgentID, request.RoutineId, agentauth.IdempotencyKey(tool, request.InvocationId), hashRoutineBody(raw), reminder.UpdateInput{Enabled: &enabled})
		if a.writeAgentRoutineError(c, err) {
			return
		}
		a.finishAgentRoutineForAuth(c, authority, result)
		return
	}
	room, ok := a.resolveAgentRoutineRoom(c, authority)
	if !ok {
		return
	}
	result, err := a.reminders.Update(c.Request.Context(), reminder.AgentCaller(room), request.RoutineId, agentauth.IdempotencyKey(tool, request.InvocationId), hashRoutineBody(raw), reminder.UpdateInput{Enabled: &enabled})
	if a.writeAgentRoutineError(c, err) {
		return
	}
	a.finishAgentRoutineForAuth(c, authority, result)
}

func (a *App) updateAgentRoutine(c *gin.Context) {
	raw, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentUpdateRoutineRequest](c)
	if !ok {
		return
	}
	if request.Schedule != nil && !reminder.IsCanonicalScheduleKind(string(request.Schedule.Kind)) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine schedule kind is invalid")
		return
	}
	action := "update_routine"
	if request.Schedule != nil && request.Schedule.Kind == teamhubagentapi.EventListener {
		action = "manage_event_listener_routine"
	}
	authority, ok := a.authorizeAgentRoutineContext(c, action)
	if !ok {
		return
	}
	if request.ExpectedRevision < 1 {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine input is invalid")
		return
	}
	if targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId); crossAgent {
		input, err := agentRoutineUpdateInput(request, targetAgentID, raw)
		if a.writeAgentRoutineError(c, err) {
			return
		}
		if input.Cadence != nil && input.Cadence.Kind == "event_listener" {
			resolvedRules, whErr := a.resolveAgentEventRuleWebhooks(c.Request.Context(), authority, input.Cadence.EventRules)
			if a.writeAgentRoutineError(c, whErr) {
				return
			}
			input.Cadence.EventRules = resolvedRules
		}
		result, err := a.reminders.UpdateForTargetAgent(c.Request.Context(), authority, targetAgentID, request.RoutineId, agentauth.IdempotencyKey("update_routine", request.InvocationId), hashRoutineBody(raw), input)
		if a.writeAgentRoutineError(c, err) {
			return
		}
		a.finishAgentRoutineForAuth(c, authority, result)
		return
	}
	room, ok := a.resolveAgentRoutineRoom(c, authority)
	if !ok {
		return
	}
	input, err := agentRoutineUpdateInput(request, room.ActorID, raw)
	if a.writeAgentRoutineError(c, err) {
		return
	}
	if input.Cadence != nil && input.Cadence.Kind == "event_listener" {
		resolvedRules, whErr := a.resolveAgentEventRuleWebhooks(c.Request.Context(), authority, input.Cadence.EventRules)
		if a.writeAgentRoutineError(c, whErr) {
			return
		}
		input.Cadence.EventRules = resolvedRules
	}
	result, err := a.reminders.Update(c.Request.Context(), reminder.AgentCaller(room), request.RoutineId, agentauth.IdempotencyKey("update_routine", request.InvocationId), hashRoutineBody(raw), input)
	if a.writeAgentRoutineError(c, err) {
		return
	}
	a.finishAgentRoutineForAuth(c, authority, result)
}

// agentRoutineUpdateInput changes only the fields the request carries. The raw
// body distinguishes an absent mention from an explicit null that clears it.
func agentRoutineUpdateInput(request teamhubagentapi.AgentUpdateRoutineRequest, roomActorID string, raw []byte) (reminder.UpdateInput, error) {
	input := reminder.UpdateInput{
		ExpectedRevision: request.ExpectedRevision, Name: request.Name,
		Instruction: request.Instruction, Enabled: request.Enabled,
		QuietWhenUnchanged: request.QuietWhenUnchanged, FailLoudOnMissingSource: request.FailLoudOnMissingSource,
	}
	if request.Schedule != nil {
		cadence, err := reminder.ParseSchedule(reminderSchedule(*request.Schedule))
		if err != nil {
			return reminder.UpdateInput{}, err
		}
		input.Cadence = &cadence
	}
	if mention, ok := mentionPatch(raw); ok {
		if mention != nil && *mention == "self" {
			mention = &roomActorID
		}
		input.MentionActorID = &mention
	}
	if modelOverride, ok, err := nullableStringPatch(raw, "model_override"); err != nil {
		return reminder.UpdateInput{}, reminder.ErrModelOverrideInvalid
	} else if ok {
		input.ModelOverride = &modelOverride
	}
	if effortOverride, ok, err := nullableStringPatch(raw, "reasoning_effort_override"); err != nil {
		return reminder.UpdateInput{}, reminder.ErrReasoningEffortInvalid
	} else if ok {
		input.ReasoningEffortOverride = &effortOverride
	}
	if workItemID, ok, err := nullableStringPatch(raw, "work_item_id"); err != nil {
		return reminder.UpdateInput{}, reminder.ErrWorkItemNotFound
	} else if ok {
		input.WorkItemID = &workItemID
	}
	if graceMinutes, ok, err := nullableIntPatch(raw, "missed_run_grace_minutes"); err != nil {
		return reminder.UpdateInput{}, reminder.ErrMissedRunGraceInvalid
	} else if ok {
		input.MissedRunGraceMinutes = &graceMinutes
	}
	if request.RunsInMode != nil {
		v := string(*request.RunsInMode)
		input.RunsInMode = &v
	}
	if request.ResultsToMode != nil {
		v := string(*request.ResultsToMode)
		input.ResultsToMode = &v
	}
	if precheck, ok, err := nullableStringPatch(raw, "precheck_command"); err != nil {
		return reminder.UpdateInput{}, reminder.ErrPrecheckInvalid
	} else if ok {
		input.PrecheckCommand = &precheck
	}
	return input, nil
}

func (a *App) listAgentRoutineRuns(c *gin.Context) {
	_, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentListRoutineRunsRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, "list_routine_runs")
	if !ok {
		return
	}
	cursor := valueOrEmpty(request.Cursor)
	limit := int32(25)
	if request.Limit != nil {
		limit = int32(*request.Limit)
	}
	var (
		page reminder.RoutineRunPage
		err  error
	)
	if targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId); crossAgent {
		page, err = a.reminders.ListRunsForTargetAgent(c.Request.Context(), authority, targetAgentID, request.RoutineId, cursor, limit)
	} else {
		room, roomOK := a.resolveAgentRoutineRoom(c, authority)
		if !roomOK {
			return
		}
		page, err = a.reminders.ListRuns(c.Request.Context(), room, request.RoutineId, cursor, limit)
	}
	if a.writeAgentRoutineError(c, err) {
		return
	}
	runs := make([]teamhubagentapi.RoutineRun, 0, len(page.Items))
	for _, item := range page.Items {
		runs = append(runs, agentRoutineRunModel(item))
	}
	resp := teamhubagentapi.AgentListRoutineRunsResponse{
		Runs:    runs,
		HasMore: page.HasMore,
	}
	if page.NextCursor != "" {
		next := page.NextCursor
		resp.NextCursor = &next
	}
	c.JSON(http.StatusOK, resp)
}

func (a *App) cancelAgentRoutineRun(c *gin.Context) {
	raw, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentCancelRoutineRunRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, "cancel_routine_run")
	if !ok {
		return
	}
	var (
		result reminder.CancelRunResult
		err    error
	)
	if targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId); crossAgent {
		result, err = a.reminders.CancelRunForTargetAgent(c.Request.Context(), authority, targetAgentID, request.RoutineId, request.RunId, agentauth.IdempotencyKey("cancel_routine_run", request.InvocationId), hashRoutineBody(raw))
	} else {
		room, roomOK := a.resolveAgentRoutineRoom(c, authority)
		if !roomOK {
			return
		}
		result, err = a.reminders.CancelRun(c.Request.Context(), reminder.AgentCaller(room), request.RoutineId, request.RunId, agentauth.IdempotencyKey("cancel_routine_run", request.InvocationId), hashRoutineBody(raw))
	}
	if a.writeAgentRoutineError(c, err) {
		return
	}
	status := result.Status
	if status == 0 {
		status = http.StatusOK
	}
	c.JSON(status, teamhubagentapi.AgentCancelRoutineRunResponse{
		Run: agentRoutineRunModel(result.Run),
	})
}

func (a *App) reportAgentRoutineSourceFailure(c *gin.Context) {
	_, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentReportRoutineSourceFailureRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, "report_routine_source_failure")
	if !ok {
		return
	}
	var (
		run reminder.RoutineRun
		err error
	)
	if targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId); crossAgent {
		run, err = a.reminders.ReportSourceFailureForTargetAgent(c.Request.Context(), authority, targetAgentID, request.RoutineId, request.Source, request.Reason)
	} else {
		room, roomOK := a.resolveAgentRoutineRoom(c, authority)
		if !roomOK {
			return
		}
		run, err = a.reminders.ReportSourceFailure(c.Request.Context(), room, request.RoutineId, request.Source, request.Reason)
	}
	if a.writeAgentRoutineError(c, err) {
		return
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentReportRoutineSourceFailureResponse{
		Run: agentRoutineRunModel(run),
	})
}

func agentRoutineRunModel(run reminder.RoutineRun) teamhubagentapi.RoutineRun {
	model := teamhubagentapi.RoutineRun{
		Id:          run.ID,
		TenantId:    run.TenantID,
		RoomId:      run.RoomID,
		RoutineId:   run.RoutineID,
		TriggerKind: teamhubagentapi.RoutineRunTriggerKind(run.TriggerKind),
		Status:      teamhubagentapi.RoutineRunStatus(run.Status),
		StartedAt:   run.StartedAt.UTC(),
		CreatedAt:   run.CreatedAt.UTC(),
		UpdatedAt:   run.UpdatedAt.UTC(),
	}
	if run.FinishedAt != nil {
		finished := run.FinishedAt.UTC()
		model.FinishedAt = &finished
	}
	if run.CancellationRequestedAt != nil {
		requestedAt := run.CancellationRequestedAt.UTC()
		model.CancellationRequestedAt = &requestedAt
	}
	fields := sanitizeRoutineRunModelFields(run)
	model.Summary = fields.Summary
	model.ErrorMessage = fields.ErrorMessage
	model.TriggerPayloadSummary = fields.TriggerPayloadSummary
	model.RunSessionId = run.RunSessionID
	model.MessageId = run.MessageID
	model.FoldedEventCount = routineRunFoldedEventCountPtr(run)
	return model
}

func (a *App) runAgentRoutine(c *gin.Context) {
	raw, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentRoutineIdRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, "run_routine")
	if !ok {
		return
	}
	if targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId); crossAgent {
		result, err := a.reminders.RunNowForTargetAgent(c.Request.Context(), authority, targetAgentID, request.RoutineId, agentauth.IdempotencyKey("run_routine", request.InvocationId), hashRoutineBody(raw))
		if a.writeAgentRoutineError(c, err) {
			return
		}
		a.finishAgentRoutineForAuth(c, authority, result)
		return
	}
	room, ok := a.resolveAgentRoutineRoom(c, authority)
	if !ok {
		return
	}
	result, err := a.reminders.RunNow(c.Request.Context(), reminder.AgentCaller(room), request.RoutineId, agentauth.IdempotencyKey("run_routine", request.InvocationId), hashRoutineBody(raw))
	if a.writeAgentRoutineError(c, err) {
		return
	}
	a.finishAgentRoutineForAuth(c, authority, result)
}

func (a *App) deleteAgentRoutine(c *gin.Context) {
	raw, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentRoutineIdRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, "delete_routine")
	if !ok {
		return
	}
	if targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId); crossAgent {
		result, err := a.reminders.DeleteForTargetAgent(c.Request.Context(), authority, targetAgentID, request.RoutineId, agentauth.IdempotencyKey("delete_routine", request.InvocationId), hashRoutineBody(raw), 0)
		if a.writeAgentRoutineError(c, err) {
			return
		}
		c.JSON(http.StatusOK, teamhubagentapi.AgentDeleteRoutineResponse{
			Deleted: true, RoutineId: result.Value.ID,
		})
		return
	}
	room, ok := a.resolveAgentRoutineRoom(c, authority)
	if !ok {
		return
	}
	result, err := a.reminders.Delete(c.Request.Context(), reminder.AgentCaller(room), request.RoutineId, agentauth.IdempotencyKey("delete_routine", request.InvocationId), hashRoutineBody(raw), 0)
	if a.writeAgentRoutineError(c, err) {
		return
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentDeleteRoutineResponse{
		Deleted: true, RoutineId: result.Value.ID,
	})
}

const reminderMaxList int32 = 50

func (a *App) authorizeAgentRoutineContext(
	c *gin.Context,
	tool string,
) (agentauth.Authorization, bool) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return agentauth.Authorization{}, false
	}
	authority, err := a.agentAuth.Authorize(c.Request.Context(), token, tool)
	if a.writeAgentRoutineError(c, err) {
		return agentauth.Authorization{}, false
	}
	if authority.RoomID == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Routines are only available in the current room")
		return agentauth.Authorization{}, false
	}
	return authority, true
}

func (a *App) resolveAgentRoutineRoom(
	c *gin.Context,
	authority agentauth.Authorization,
) (reminder.Authority, bool) {
	room, err := a.reminders.AgentRoomAuthority(c.Request.Context(), authority.AgentActorID, authority.AgentID, authority.RoomID)
	if a.writeAgentRoutineError(c, err) {
		return reminder.Authority{}, false
	}
	room.Principal = authority.Principal
	room.IsTaskContext = authority.ParticipantTaskID != "" || authority.Target.Kind == "task"
	room.ExternalNonOwner = authority.ExternalAttribution.ExternalNonOwner
	return room, true
}

func crossAgentRoutineTarget(authority agentauth.Authorization, target *string) (string, bool) {
	targetAgentID := strings.TrimSpace(valueOrEmpty(target))
	if targetAgentID == "" || targetAgentID == "self" || targetAgentID == authority.AgentActorID {
		return "", false
	}
	return targetAgentID, true
}

func (a *App) finishAgentRoutine(c *gin.Context, result reminder.Result) {
	c.JSON(http.StatusOK, teamhubagentapi.AgentRoutineResponse{
		Routine: agentRoutineModel(result.Value),
	})
}

func (a *App) finishAgentRoutineForAuth(c *gin.Context, authority agentauth.Authorization, result reminder.Result) {
	c.JSON(http.StatusOK, teamhubagentapi.AgentRoutineResponse{
		Routine: a.agentRoutineModelForAuth(authority, result.Value),
	})
}

func (a *App) resolveAgentEventRuleWebhooks(
	ctx context.Context,
	authority agentauth.Authorization,
	rules []reminder.EventRule,
) ([]reminder.EventRule, error) {
	hasWebhook := false
	for _, r := range rules {
		if strings.TrimSpace(r.WebhookID) != "" {
			hasWebhook = true
			break
		}
	}
	if !hasWebhook {
		return rules, nil
	}
	if a.webhooks == nil || authority.Principal == nil || authority.UserArtifactOwnerActorID == "" {
		return nil, reminder.ErrForbidden
	}
	whAuth := webhook.Authority{
		TenantID:         authority.TenantID,
		OwnerActorID:     authority.UserArtifactOwnerActorID,
		CreatedByActorID: authority.AgentActorID,
	}
	out := make([]reminder.EventRule, len(rules))
	for i, r := range rules {
		out[i] = r
		handle := strings.TrimSpace(r.WebhookID)
		if handle == "" {
			continue
		}
		realID, err := a.decodeAgentWebhookID(whAuth, handle)
		if err != nil {
			return nil, reminder.ErrEventRuleInvalid
		}
		if _, err := a.webhooks.Get(ctx, whAuth, realID); err != nil {
			return nil, reminder.ErrEventRuleInvalid
		}
		out[i].WebhookID = realID
	}
	return out, nil
}

func (a *App) agentRoutineModelForAuth(authority agentauth.Authorization, value reminder.Reminder) teamhubagentapi.AgentRoutine {
	var encodeWebhook func(realID string) string
	if authority.Principal != nil && canViewEventRuleWebhookID(value, authority.UserArtifactOwnerActorID) {
		whAuth := webhook.Authority{
			TenantID:         authority.TenantID,
			OwnerActorID:     authority.UserArtifactOwnerActorID,
			CreatedByActorID: authority.AgentActorID,
		}
		encodeWebhook = func(realID string) string {
			handle, err := a.encodeAgentWebhookID(whAuth, realID)
			if err != nil {
				return "[redacted]"
			}
			return handle
		}
	}
	return agentRoutineModelWithWebhookEncoder(value, encodeWebhook)
}

func (a *App) writeAgentRoutineError(c *gin.Context, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, reminder.ErrMentionInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine mention is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "mention_actor_id", Code: "mention_unavailable",
			Message: "Use self, or the actor id of an Agent who is still in this room.",
		}})
	case errors.Is(err, reminder.ErrAppListener):
		a.writeAgentAPIErrorWithIssues(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "This routine listens to a connected app", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "routine_id", Code: "routine_app_listener",
			Message: "An app listener can only be paused or enabled. It goes away when the Human revokes your access to that app.",
		}})
	case errors.Is(err, reminder.ErrLimitReached):
		a.writeAgentAPIErrorWithIssues(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "This room already has 100 routines", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "name", Code: "routine_limit",
			Message: "Delete a routine in this room before creating another.",
		}})
	case errors.Is(err, reminder.ErrIntervalInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine interval is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "schedule.interval_minutes", Code: "invalid_interval",
			Message: "Use a multiple of 10 minutes between 10 and 10080 (7 days).",
		}})
	case errors.Is(err, reminder.ErrCronInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine cron expression is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "schedule.cron_expression", Code: "invalid_cron",
			Message: "Use a valid 5-field cron expression (minute hour dom month dow) with a valid IANA timezone.",
		}})
	case errors.Is(err, reminder.ErrWaitEventInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine once_wait specification is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "schedule.wait_event_key", Code: "invalid_once_wait",
			Message: "Provide wait_event_source (github, linear, or webhook), wait_event_key, and a future run_at deadline.",
		}})
	case errors.Is(err, reminder.ErrEventRuleInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine event_listener specification is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "schedule.event_rules", Code: "invalid_event_rules",
			Message: "Provide 1-8 valid --on event rules matching supported sources, events, filter keys, and owned opaque webhook handles.",
		}})
	case errors.Is(err, reminder.ErrWatchPRInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Watch-PR specification is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "pr", Code: "invalid_watch_pr",
			Message: "Provide a valid GitHub PR reference (owner/repo#n or URL), max_attempts 1-3, optional 7-40 hex head_sha, and a future horizon up to 7 days.",
		}})
	case errors.Is(err, reminder.ErrModelOverrideInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine model override is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "model_override", Code: "invalid_model_override",
			Message: "Use a non-empty model or tier identifier up to 128 characters without whitespace.",
		}})
	case errors.Is(err, reminder.ErrReasoningEffortInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine reasoning effort override is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "reasoning_effort_override", Code: "invalid_reasoning_effort",
			Message: "Use one of low, medium, high, or xhigh.",
		}})
	case errors.Is(err, reminder.ErrMissedRunGraceInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine missed-run grace window is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "missed_run_grace_minutes", Code: "invalid_missed_run_grace",
			Message: "Use an integer number of minutes between 1 and 10080 (7 days).",
		}})
	case errors.Is(err, reminder.ErrOrchestrationModeInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine orchestration mode combination is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "runs_in_mode", Code: "invalid_orchestration_mode",
			Message: "Choose a valid combination of runs_in_mode (room, new_thread, fresh_session) and results_to_mode (room, thread, none); runs_in_mode=new_thread requires results_to_mode=thread.",
		}})
	case errors.Is(err, reminder.ErrWorkItemNotFound):
		a.writeAgentAPIErrorWithIssues(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Linked Work Item was not found", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "work_item_id", Code: "work_item_not_found",
			Message: "Provide an active Work Item ID in the same Tenant that you can access.",
		}})
	case errors.Is(err, reminder.ErrPrecheckInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine precheck command is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "precheck_command", Code: "invalid_precheck_command",
			Message: "Use a single-line precheck command up to 1000 characters.",
		}})
	case errors.Is(err, reminder.ErrInvalid), errors.Is(err, agentauth.ErrInvalid):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine input is invalid")
	case errors.Is(err, reminder.ErrSystemManaged):
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "System-managed quota_reset routines are read-only and cannot be modified, paused, enabled, run, or deleted by an Agent")
	case errors.Is(err, reminder.ErrForbidden),
		errors.Is(err, agentauth.ErrTaskContextForbidden),
		errors.Is(err, agentauth.ErrReadOnlySweepForbidden),
		errors.Is(err, agentauth.ErrExternalNonOwnerForbidden):
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Routine operation is forbidden for this target Agent or Context")
	case errors.Is(err, reminder.ErrNotFound), errors.Is(err, agentauth.ErrForbidden):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Routine is not available in this room")
	case errors.Is(err, reminder.ErrIdempotencyConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "This Routine call was already used with different input")
	case errors.Is(err, agentauth.ErrCredentialInvalid):
		a.writeAgentAPIError(c, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid, "Agent credential is invalid or expired")
	case errors.Is(err, reminder.ErrTemplateAgentUnavailable):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeAgentConfigurationUpdating, "The Agent this Routine belongs to is not active; try again after it is back")
	case errors.Is(err, reminder.ErrConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Routine changed while it was being updated")
	case errors.Is(err, reminder.ErrRoomArchived):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Restore this Room before managing or running Routines")
	default:
		if a.logger != nil {
			a.logger.Error("Agent routine", "request_id", c.GetString("request_id"), "error_type", err.Error())
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Routine service could not complete the request")
	}
	return true
}

func decodeAgentRoutineBody[T any](c *gin.Context) ([]byte, T, bool) {
	var request T
	body := http.MaxBytesReader(c.Writer, c.Request.Body, agentRoutineRequestMaxBytes)
	raw, err := io.ReadAll(body)
	if err != nil || decodeStrictJSON(bytes.NewReader(raw), &request, "request body must contain one JSON object") != nil {
		c.JSON(http.StatusBadRequest, teamhubagentapi.AgentApiErrorEnvelope{Error: teamhubagentapi.AgentApiError{
			Code: teamhubagentapi.AgentApiErrorCodeInvalidRequest, Message: "Routine request is invalid", RequestId: requestIDOrNew(c),
		}})
		return nil, request, false
	}
	return raw, request, true
}

func requestIDOrNew(c *gin.Context) string {
	if requestID := c.GetString("request_id"); requestID != "" {
		return requestID
	}
	return idgen.New("request")
}

func reminderSchedule(schedule teamhubagentapi.AgentRoutineScheduleInput) reminder.Schedule {
	parsed := reminder.Schedule{Kind: string(schedule.Kind)}
	if schedule.Time != nil {
		parsed.Time = *schedule.Time
	}
	if schedule.Timezone != nil {
		parsed.Timezone = *schedule.Timezone
	}
	if schedule.Weekdays != nil {
		parsed.Weekdays = make([]string, 0, len(*schedule.Weekdays))
		for _, day := range *schedule.Weekdays {
			parsed.Weekdays = append(parsed.Weekdays, string(day))
		}
	}
	if schedule.IntervalMinutes != nil {
		minutes := *schedule.IntervalMinutes
		parsed.IntervalMinutes = &minutes
	}
	if schedule.IntervalHours != nil {
		hours := *schedule.IntervalHours
		parsed.IntervalHours = &hours
	}
	parsed.RunAt = schedule.RunAt
	if schedule.CronExpression != nil {
		parsed.CronExpression = *schedule.CronExpression
	}
	if schedule.WaitEventSource != nil {
		parsed.WaitEventSource = string(*schedule.WaitEventSource)
	}
	if schedule.WaitEventKey != nil {
		parsed.WaitEventKey = *schedule.WaitEventKey
	}
	if schedule.WaitEventKinds != nil {
		parsed.WaitEventKinds = append([]string(nil), (*schedule.WaitEventKinds)...)
	}
	if schedule.EventRules != nil {
		parsed.EventRules = agentEventRulesFromAPI(*schedule.EventRules)
	}
	return parsed
}

func agentEventRulesFromAPI(items []teamhubagentapi.RoutineEventRule) []reminder.EventRule {
	out := make([]reminder.EventRule, 0, len(items))
	for _, item := range items {
		rule := reminder.EventRule{
			Source: string(item.Source),
			Event:  item.Event,
		}
		if item.In != nil {
			rule.In = append([]string(nil), (*item.In)...)
		}
		if item.Subject != nil {
			rule.Subject = *item.Subject
		}
		if item.Contains != nil {
			rule.Contains = *item.Contains
		}
		if item.From != nil {
			rule.From = append([]string(nil), (*item.From)...)
		}
		if item.Except != nil {
			rule.Except = append([]string(nil), (*item.Except)...)
		}
		if item.Label != nil {
			rule.Label = *item.Label
		}
		if item.Project != nil {
			rule.Project = *item.Project
		}
		if item.WebhookId != nil {
			rule.WebhookID = *item.WebhookId
		}
		out = append(out, rule)
	}
	return out
}

func agentEventRulesToAPI(items []reminder.EventRule, encodeWebhook func(realID string) string) []teamhubagentapi.RoutineEventRule {
	out := make([]teamhubagentapi.RoutineEventRule, 0, len(items))
	for _, item := range items {
		model := teamhubagentapi.RoutineEventRule{
			Source: teamhubagentapi.RoutineEventRuleSource(item.Source),
			Event:  item.Event,
		}
		if len(item.In) > 0 {
			in := redactEventRuleStringSlice(item.In, item.WebhookID)
			model.In = &in
		}
		if item.Subject != "" {
			s := reminder.RedactEventRuleText(item.Subject, item.WebhookID)
			model.Subject = &s
		}
		if item.Contains != "" {
			c := reminder.RedactEventRuleText(item.Contains, item.WebhookID)
			model.Contains = &c
		}
		if len(item.From) > 0 {
			from := redactEventRuleStringSlice(item.From, item.WebhookID)
			model.From = &from
		}
		if len(item.Except) > 0 {
			except := redactEventRuleStringSlice(item.Except, item.WebhookID)
			model.Except = &except
		}
		if item.Label != "" {
			l := reminder.RedactEventRuleText(item.Label, item.WebhookID)
			model.Label = &l
		}
		if item.Project != "" {
			p := reminder.RedactEventRuleText(item.Project, item.WebhookID)
			model.Project = &p
		}
		if item.WebhookID != "" {
			var exposed string
			if encodeWebhook != nil {
				exposed = encodeWebhook(item.WebhookID)
			} else {
				exposed = "[redacted]"
			}
			model.WebhookId = &exposed
		}
		out = append(out, model)
	}
	return out
}

func agentRoutineModel(value reminder.Reminder) teamhubagentapi.AgentRoutine {
	return agentRoutineModelWithWebhookEncoder(value, nil)
}

func agentRoutineModelWithWebhookEncoder(value reminder.Reminder, encodeWebhook func(realID string) string) teamhubagentapi.AgentRoutine {
	model := teamhubagentapi.AgentRoutine{
		Id: value.ID, Name: value.Name, Instruction: reminder.StripWatchPRState(value.Instruction), Enabled: value.Enabled,
		Revision: value.Revision, RoomId: optionalNonEmptyString(value.RoomID),
		CreatedByActorId: optionalNonEmptyString(value.CreatedByActorID),
	}
	if value.Listener != nil {
		model.Listener = &teamhubagentapi.AgentRoutineListener{App: teamhubagentapi.AgentRoutineListenerApp(value.Listener.App)}
	} else {
		model.Schedule = agentRoutineScheduleWithWebhookEncoder(value.Cadence, encodeWebhook)
	}
	model.MentionActorId = value.MentionActorID
	model.ModelOverride = value.ModelOverride
	if value.ReasoningEffortOverride != nil {
		effort := teamhubagentapi.RoutineReasoningEffort(*value.ReasoningEffortOverride)
		model.ReasoningEffortOverride = &effort
	}
	model.WorkItemId = value.WorkItemID
	model.MissedRunGraceMinutes = value.MissedRunGraceMinutes
	if value.RunsInMode != "" {
		runsIn := teamhubagentapi.RoutineRunsInMode(value.RunsInMode)
		model.RunsInMode = &runsIn
	}
	if value.ResultsToMode != "" {
		resultsTo := teamhubagentapi.RoutineResultsToMode(value.ResultsToMode)
		model.ResultsToMode = &resultsTo
	}
	model.PrecheckCommand = value.PrecheckCommand
	quiet := value.QuietWhenUnchanged
	model.QuietWhenUnchanged = &quiet
	failLoud := value.FailLoudOnMissingSource
	model.FailLoudOnMissingSource = &failLoud
	if value.LastQuietRunAt != nil {
		quietAt := value.LastQuietRunAt.UTC()
		model.LastQuietRunAt = &quietAt
	}
	if value.EventUpgradeRollbackAvailable {
		avail := true
		model.EventUpgradeRollbackAvailable = &avail
	}
	if value.EventUpgradeSuggestion != nil {
		model.EventUpgradeSuggestion = agentEventUpgradeSuggestionModel(value.EventUpgradeSuggestion)
	}
	if value.LastFireStatus != nil {
		status := teamhubagentapi.AgentRoutineLastFireStatus(*value.LastFireStatus)
		model.LastFireStatus = &status
	}
	if value.LastFireAt != nil {
		firedAt := value.LastFireAt.UTC()
		model.LastFireAt = &firedAt
	}
	if value.LastFireDetail != "" {
		if detail := agentruntimestate.TruncateRoutineRunText(
			agentruntimestate.RedactRoutineRunText(value.LastFireDetail),
			agentruntimestate.MaxRoutineRunTextRunes,
		); detail != "" {
			model.LastFireDetail = &detail
		}
	}
	model.TrackingItemId = value.TrackingItemID
	model.WatchPr = agentWatchPrStateModel(value.WatchPR)
	if value.NextRunAt != nil {
		next := value.NextRunAt.UTC()
		model.NextRunAt = &next
	}
	return model
}

func agentRoutineScheduleWithWebhookEncoder(cadence reminder.Cadence, encodeWebhook func(realID string) string) *teamhubagentapi.AgentRoutineSchedule {
	schedule := reminder.ScheduleFromCadence(cadence)
	model := &teamhubagentapi.AgentRoutineSchedule{
		Kind: teamhubagentapi.AgentRoutineScheduleKind(schedule.Kind), IntervalMinutes: schedule.IntervalMinutes, RunAt: schedule.RunAt,
	}
	if schedule.Time != "" {
		model.Time = &schedule.Time
	}
	if schedule.Timezone != "" {
		model.Timezone = &schedule.Timezone
	}
	if len(schedule.Weekdays) > 0 {
		days := make([]teamhubagentapi.AgentRoutineWeekday, 0, len(schedule.Weekdays))
		for _, day := range schedule.Weekdays {
			days = append(days, teamhubagentapi.AgentRoutineWeekday(day))
		}
		model.Weekdays = &days
	}
	if schedule.CronExpression != "" {
		expr := schedule.CronExpression
		model.CronExpression = &expr
	}
	if schedule.WaitEventSource != "" {
		source := teamhubagentapi.AgentRoutineScheduleWaitEventSource(schedule.WaitEventSource)
		model.WaitEventSource = &source
	}
	if schedule.WaitEventKey != "" {
		key := schedule.WaitEventKey
		model.WaitEventKey = &key
	}
	if len(schedule.WaitEventKinds) > 0 {
		kinds := append([]string(nil), schedule.WaitEventKinds...)
		model.WaitEventKinds = &kinds
	}
	if len(schedule.EventRules) > 0 {
		rules := agentEventRulesToAPI(schedule.EventRules, encodeWebhook)
		model.EventRules = &rules
	}
	return model
}

func hashRoutineBody(raw []byte) []byte {
	sum := sha256.Sum256(raw)
	return sum[:]
}

func agentEventUpgradeSuggestionModel(s *eventupgrade.Suggestion) *teamhubagentapi.RoutineEventUpgradeSuggestion {
	if s == nil {
		return nil
	}
	// Never expose raw webhook IDs or sensitive tokens to Agent responses.
	rule := teamhubagentapi.RoutineEventUpgradeRuleDescriptor{
		Source: s.RecommendedEventRule.Source,
		Event:  s.RecommendedEventRule.Event,
	}
	if len(s.RecommendedEventRule.In) > 0 {
		in := append([]string(nil), s.RecommendedEventRule.In...)
		rule.In = &in
	}
	if s.RecommendedEventRule.Subject != "" {
		subj := agentruntimestate.RedactRoutineRunText(s.RecommendedEventRule.Subject)
		rule.Subject = &subj
	}
	model := &teamhubagentapi.RoutineEventUpgradeSuggestion{
		ReasonCode:              teamhubagentapi.RoutineEventUpgradeReasonCode(s.ReasonCode),
		SourceKind:              teamhubagentapi.RoutineEventUpgradeSuggestionSourceKind(s.SourceKind),
		SourceLabel:             agentruntimestate.RedactRoutineRunText(s.SourceLabel),
		MatchedTarget:           agentruntimestate.RedactRoutineRunText(s.MatchedTarget),
		WaitEventSource:         teamhubagentapi.RoutineWaitEventSource(s.WaitEventSource),
		WaitEventKey:            agentruntimestate.RedactRoutineRunText(s.WaitEventKey),
		EstimatedDailyRunsSaved: s.EstimatedDailyRunsSaved,
		RecommendedEventRule:    rule,
	}
	if len(s.WaitEventKinds) > 0 {
		kinds := append([]string(nil), s.WaitEventKinds...)
		model.WaitEventKinds = &kinds
	}
	return model
}
