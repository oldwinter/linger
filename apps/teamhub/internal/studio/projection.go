package studio

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/teammd"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// curatedMascotAvatarKeys mirrors the curated 24-character gallery in
// apps/web/src/features/rooms/members/agent-avatar.ts so fallback avatars match
// across backend snapshots and frontend canvases.
var curatedMascotAvatarKeys = []string{
	"figure:panther:3B6969",
	"figure:pelican:3D618B",
	"figure:chameleon:AC5E4F",
	"figure:dandelion:5A7D7B",
	"figure:hermit_crab:BA8C3E",
	"figure:polar_bear:BA4734",
	"figure:giraffe:4E6488",
	"figure:fox:356B70",
	"figure:stingray:35558A",
	"figure:kiwi:415E4A",
	"figure:lavender:576C88",
	"figure:moose:3C5C44",
	"figure:axolotl:4B6188",
	"figure:crane:744C3B",
	"figure:narwhal:317277",
	"figure:cotton_boll:69898C",
	"figure:octopus:7C4B56",
	"figure:pitcher_plant:8B4543",
	"figure:zebra:D2A356",
	"figure:whale:216A7A",
	"figure:broccoli:A6483D",
	"figure:meerkat:4D747B",
	"figure:starfish:3A629A",
	"figure:frog:4A644E",
}

var (
	pemBlockPattern      = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]{1,48}-----.*?-----END [A-Z0-9 ]{1,48}-----`)
	pemHeaderPattern     = regexp.MustCompile(`-----(?:BEGIN|END) [A-Z0-9 ]{1,48}-----`)
	credentialURLPattern = regexp.MustCompile(`(?i)\b[a-z][a-z0-9+.-]*://[^\s/@,;'"()\[\]]+:[^\s/@,;'"()\[\]]+@[^\s,;'"()\[\]]+`)
	jwtPattern           = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}`)
	homePathPattern      = regexp.MustCompile(`(^|[\s("'\[])~/[^\s,;'"()\[\]]+`)
	unixPathPattern      = regexp.MustCompile(`/(?:Users|home|var|tmp|opt|etc|private|Applications|Library)(?:/[^\s,;'"()\[\]]+)+`)
	windowsPathPattern   = regexp.MustCompile(`\b[A-Za-z]:\\[^\s,;'"()\[\]]+`)
	secretTokenPattern   = regexp.MustCompile(`(?i)\b(?:bearer\s+[A-Za-z0-9._~+/=-]{8,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})`)
	keyValueSecretRegexp = regexp.MustCompile(`(?i)\b(api[_-]?key|access[_-]?token|secret|password|token)\s*[:=]\s*[^\s,;'"()\[\]]+`)
	rfc3339Pattern       = regexp.MustCompile(`\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))\b`)
	prRefPattern         = regexp.MustCompile(`(?i)(?:\bpr\s*#\d+|/pull/\d+\b)`)
)

// ResolveAvatarKey returns configuredKey when set, or a deterministic curated
// mascot avatar key derived from seed.
func ResolveAvatarKey(configuredKey, seed string) string {
	trimmed := strings.TrimSpace(configuredKey)
	if trimmed != "" {
		if len(trimmed) > maxAvatarKeyBytes {
			return trimmed[:maxAvatarKeyBytes]
		}
		return trimmed
	}
	var hash uint32
	for _, r := range seed {
		hash = hash*31 + uint32(r)
	}
	return curatedMascotAvatarKeys[int(hash%uint32(len(curatedMascotAvatarKeys)))]
}

func isBidiControlRune(r rune) bool {
	return r == 0x061C ||
		r == 0x200E ||
		r == 0x200F ||
		(r >= 0x202A && r <= 0x202E) ||
		(r >= 0x2066 && r <= 0x2069)
}

func stripBidiAndControlRunes(raw string) string {
	valid := strings.ToValidUTF8(raw, "")
	var b strings.Builder
	b.Grow(len(valid))
	for _, r := range valid {
		switch {
		case r == '\n' || r == '\r' || r == '\t' || r == '\u2028' || r == '\u2029':
			b.WriteByte(' ')
		case isBidiControlRune(r):
			continue
		case r < 0x20 || r == 0x7f || unicode.IsControl(r):
			continue
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// SanitizeText strips PEM blocks, credential URLs, JWTs, filesystem paths,
// secret tokens, and Bidi/control characters, collapses whitespace, and
// truncates safely to maxRunes.
func SanitizeText(raw string, maxRunes int) string {
	cleaned := strings.TrimSpace(raw)
	if cleaned == "" {
		return ""
	}
	cleaned = stripBidiAndControlRunes(cleaned)
	cleaned = pemBlockPattern.ReplaceAllString(cleaned, "[redacted]")
	cleaned = pemHeaderPattern.ReplaceAllString(cleaned, "[redacted]")
	cleaned = credentialURLPattern.ReplaceAllString(cleaned, "[redacted]")
	cleaned = jwtPattern.ReplaceAllString(cleaned, "[redacted]")
	cleaned = homePathPattern.ReplaceAllString(cleaned, "${1}[path]")
	cleaned = unixPathPattern.ReplaceAllString(cleaned, "[path]")
	cleaned = windowsPathPattern.ReplaceAllString(cleaned, "[path]")
	cleaned = secretTokenPattern.ReplaceAllString(cleaned, "[redacted]")
	cleaned = keyValueSecretRegexp.ReplaceAllString(cleaned, "$1=[redacted]")
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	return truncateRunes(cleaned, maxRunes)
}

// ParseQuotaResetTime extracts an RFC 3339 timestamp from a quota wait reason
// or terminal error message.
func ParseQuotaResetTime(raw string) *time.Time {
	match := rfc3339Pattern.FindStringSubmatch(raw)
	if len(match) < 2 {
		return nil
	}
	parsed, err := time.Parse(time.RFC3339, match[1])
	if err != nil {
		return nil
	}
	utc := parsed.UTC()
	return &utc
}

// HasPRLink reports whether links contains at least one pull-request reference.
func HasPRLink(links []workitem.ExternalLink) bool {
	for _, link := range links {
		if strings.EqualFold(strings.TrimSpace(link.Kind), "pr") {
			return true
		}
	}
	return false
}

// ExtractTeamMdEdges extracts deduplicated directed collaboration edges from a
// Room's parsed team.md protocol document (ReportTo, ReceiveFrom, and
// Orchestrator -> Entry Member handoffs). When visibleAgents is non-nil, only
// edges whose endpoints both exist in visibleAgents are included.
func ExtractTeamMdEdges(
	roomID string,
	doc teammd.Document,
	visibleAgents map[string]struct{},
	occurredAt *time.Time,
) []httpapi.LiveStudioHandoffEdge {
	roomID = strings.TrimSpace(roomID)
	if roomID == "" {
		return []httpapi.LiveStudioHandoffEdge{}
	}

	byName := make(map[string]teammd.Participant, len(doc.Members)+1)
	byActorID := make(map[string]teammd.Participant, len(doc.Members)+1)
	register := func(p teammd.Participant) {
		if name := strings.TrimSpace(p.Name); name != "" {
			byName[name] = p
		}
		if id := strings.TrimSpace(p.ActorID); id != "" {
			byActorID[id] = p
		}
	}
	register(doc.Orchestrator)
	for _, member := range doc.Members {
		register(member)
	}

	resolveRef := func(ref string) (teammd.Participant, bool) {
		trimmed := strings.TrimSpace(ref)
		if trimmed == "" {
			return teammd.Participant{}, false
		}
		if p, ok := byName[trimmed]; ok {
			return p, true
		}
		if p, ok := byActorID[trimmed]; ok {
			return p, true
		}
		return teammd.Participant{}, false
	}

	patternLabel := sanitizeOptional(string(doc.Pattern), maxEdgeLabelRunes)
	edges := make([]httpapi.LiveStudioHandoffEdge, 0)
	seen := make(map[string]struct{})
	addEdge := func(fromActorID, toActorID string, label *string) {
		fromActorID = strings.TrimSpace(fromActorID)
		toActorID = strings.TrimSpace(toActorID)
		if fromActorID == "" || toActorID == "" || fromActorID == toActorID {
			return
		}
		if visibleAgents != nil {
			if _, ok := visibleAgents[fromActorID]; !ok {
				return
			}
			if _, ok := visibleAgents[toActorID]; !ok {
				return
			}
		}
		key := fromActorID + "->" + toActorID
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		var ts *time.Time
		if occurredAt != nil && !occurredAt.IsZero() {
			utc := occurredAt.UTC()
			ts = &utc
		}
		edges = append(edges, httpapi.LiveStudioHandoffEdge{
			FromActorId: fromActorID,
			ToActorId:   toActorID,
			RoomId:      roomID,
			Kind:        httpapi.LiveStudioHandoffEdgeKindProtocol,
			Label:       label,
			OccurredAt:  ts,
		})
	}

	// 1. Orchestrator -> Entry Member edges from the canonical team.md topology.
	snapshot := teammd.BuildProtocolSnapshot(doc, "", nil)
	if snapshot.Orchestrator.ActorID != "" {
		dispatchLabel := patternLabel
		if dispatchLabel == nil {
			l := "dispatch"
			dispatchLabel = &l
		}
		for _, target := range snapshot.Orchestrator.HandoffTargets {
			addEdge(snapshot.Orchestrator.ActorID, target.ActorID, dispatchLabel)
		}
	}

	// 2. Explicit ReceiveFrom (source -> participant) and ReportTo (participant -> target).
	participants := make([]teammd.Participant, 0, len(doc.Members)+1)
	if doc.Orchestrator.ActorID != "" {
		participants = append(participants, doc.Orchestrator)
	}
	participants = append(participants, doc.Members...)

	for _, p := range participants {
		if strings.TrimSpace(p.ActorID) == "" {
			continue
		}
		for _, sourceRef := range p.ReceiveFrom {
			if source, ok := resolveRef(sourceRef); ok {
				label := patternLabel
				if label == nil {
					l := "handoff"
					label = &l
				}
				addEdge(source.ActorID, p.ActorID, label)
			}
		}
		for _, targetRef := range p.ReportTo {
			if target, ok := resolveRef(targetRef); ok {
				label := patternLabel
				if label == nil {
					l := "report_to"
					label = &l
				}
				addEdge(p.ActorID, target.ActorID, label)
			}
		}
	}

	return edges
}

// BuildSnapshot projects authorized tenant records into a LiveStudioSnapshotResponse
// using the strict 7-state priority:
//
//	needs_you > error > waiting_quota > look_around > working > done (15s TTL) > idle
func BuildSnapshot(input SnapshotInput) httpapi.LiveStudioSnapshotResponse {
	now := input.Now.UTC()
	if now.IsZero() {
		now = time.Now().UTC()
	}

	visibleAgents := make(map[string]struct{}, len(input.Agents))
	for _, agent := range input.Agents {
		if id := strings.TrimSpace(agent.ActorID); id != "" {
			visibleAgents[id] = struct{}{}
		}
	}

	// Map team.md participant roles as fallback metadata for agents without an
	// explicit role or description.
	teamRolesByAgent := make(map[string]string)
	sortedProtocols := append([]TeamProtocolRoom(nil), input.TeamProtocols...)
	sort.SliceStable(sortedProtocols, func(i, j int) bool {
		ti := derefTime(sortedProtocols[i].UpdatedAt)
		tj := derefTime(sortedProtocols[j].UpdatedAt)
		if !ti.Equal(tj) {
			return ti.After(tj)
		}
		return sortedProtocols[i].RoomID < sortedProtocols[j].RoomID
	})
	for _, room := range sortedProtocols {
		recordRole := func(p teammd.Participant) {
			id := strings.TrimSpace(p.ActorID)
			role := strings.TrimSpace(p.Role)
			if id == "" || role == "" {
				return
			}
			if _, exists := teamRolesByAgent[id]; !exists {
				teamRolesByAgent[id] = role
			}
		}
		recordRole(room.Document.Orchestrator)
		for _, member := range room.Document.Members {
			recordRole(member)
		}
	}

	// Index Needs You signals per agent (prefer signals with an explicit DecisionID,
	// then newest OccurredAt).
	needsYouByAgent := make(map[string]NeedsYouSignal)
	for _, sig := range input.NeedsYou {
		id := strings.TrimSpace(sig.AgentActorID)
		if _, visible := visibleAgents[id]; !visible {
			continue
		}
		prev, exists := needsYouByAgent[id]
		if !exists || betterNeedsYouSignal(sig, prev) {
			needsYouByAgent[id] = sig
		}
	}

	// Group runs per agent and sort newest-first.
	runsByAgent := make(map[string][]RunSignal)
	for _, run := range input.Runs {
		id := strings.TrimSpace(run.AgentActorID)
		if _, visible := visibleAgents[id]; !visible {
			continue
		}
		runsByAgent[id] = append(runsByAgent[id], run)
	}
	for id := range runsByAgent {
		sort.SliceStable(runsByAgent[id], func(i, j int) bool {
			ti := runActivityTime(runsByAgent[id][i])
			tj := runActivityTime(runsByAgent[id][j])
			if !ti.Equal(tj) {
				return ti.After(tj)
			}
			return runsByAgent[id][i].RunID > runsByAgent[id][j].RunID
		})
	}

	// Index compaction signals per agent.
	compactingByAgent := make(map[string]bool)
	for _, sig := range input.Compactions {
		id := strings.TrimSpace(sig.AgentActorID)
		if _, visible := visibleAgents[id]; !visible {
			continue
		}
		if sig.NoticePending && isWithinTTL(now, sig.OccurredAt, CompactingTTL) {
			compactingByAgent[id] = true
		}
	}

	// Index explicit quota wait signals per agent.
	quotaByAgent := make(map[string]QuotaWaitSignal)
	for _, sig := range input.QuotaWaits {
		id := strings.TrimSpace(sig.AgentActorID)
		if _, visible := visibleAgents[id]; !visible {
			continue
		}
		if sig.ResetAt == nil && sig.Reason != "" {
			sig.ResetAt = ParseQuotaResetTime(sig.Reason)
		}
		prev, exists := quotaByAgent[id]
		if !exists || betterQuotaSignal(sig, prev, now) {
			quotaByAgent[id] = sig
		}
	}

	// Index Look Around signals per agent.
	lookAroundByAgent := make(map[string]LookAroundSignal)
	for _, sig := range input.LookAround {
		id := strings.TrimSpace(sig.AgentActorID)
		if _, visible := visibleAgents[id]; !visible {
			continue
		}
		lookAroundByAgent[id] = sig
	}

	// Group WorkItems per associated visible agent and track resolved IDs so
	// historical failed runs from already-closed Tasks do not stick an agent
	// in error state.
	workItemsByAgent := make(map[string][]WorkItemSignal)
	resolvedWorkItemIDs := make(map[string]struct{})
	for _, wi := range input.WorkItems {
		if wi.State == "resolved" {
			if id := strings.TrimSpace(wi.ID); id != "" {
				resolvedWorkItemIDs[id] = struct{}{}
			}
		}
		targets := workItemVisibleAgents(wi, visibleAgents)
		for _, actorID := range targets {
			workItemsByAgent[actorID] = append(workItemsByAgent[actorID], wi)
		}
	}
	for id := range workItemsByAgent {
		sort.SliceStable(workItemsByAgent[id], func(i, j int) bool {
			if !workItemsByAgent[id][i].UpdatedAt.Equal(workItemsByAgent[id][j].UpdatedAt) {
				return workItemsByAgent[id][i].UpdatedAt.After(workItemsByAgent[id][j].UpdatedAt)
			}
			return workItemsByAgent[id][i].ID > workItemsByAgent[id][j].ID
		})
	}

	agents := make([]httpapi.LiveStudioAgentEntry, 0, len(input.Agents))
	var lightingQuotaResetAt *time.Time
	anyWaitingQuota := false

	for _, profile := range input.Agents {
		actorID := strings.TrimSpace(profile.ActorID)
		if actorID == "" {
			continue
		}
		displayName := SanitizeText(profile.DisplayName, maxDisplayNameRunes)
		if displayName == "" {
			displayName = "Agent"
		}
		avatarKey := ResolveAvatarKey(profile.AvatarKey, actorID)
		role := resolveAgentRole(profile, teamRolesByAgent[actorID])

		agentRuns := runsByAgent[actorID]
		agentWorkItems := workItemsByAgent[actorID]

		// Derive run-level signals.
		var activeRun *RunSignal
		var recentDoneRun *RunSignal
		var latestFailedRun *RunSignal
		var latestSucceededRunAt time.Time
		var quotaRunSignal *QuotaWaitSignal
		runErrorStreak := 0
		streakTerminated := false
		runCompacting := false
		errorCutoff := now.Add(-ErrorSignalRecencyWindow)

		for i := range agentRuns {
			run := agentRuns[i]
			runTS := runActivityTime(run)
			if run.CompactionCount > 0 && (run.Status == "running" || isWithinTTL(now, runTS, CompactingTTL)) {
				runCompacting = true
			}
			switch run.Status {
			case "running", "queued":
				if !run.Replied && activeRun == nil {
					copyRun := run
					activeRun = &copyRun
				}
			case "succeeded":
				if latestSucceededRunAt.IsZero() {
					latestSucceededRunAt = runTS
				}
				if recentDoneRun == nil && isWithinTTL(now, runTS, DoneTTL) {
					copyRun := run
					recentDoneRun = &copyRun
				}
				streakTerminated = true
			case "canceled":
				streakTerminated = true
			case "failed":
				if wiID := strings.TrimSpace(run.WorkItemID); wiID != "" {
					if _, resolved := resolvedWorkItemIDs[wiID]; resolved {
						continue
					}
				}
				if run.QuotaRateLimited {
					if !streakTerminated && quotaRunSignal == nil && runTS.After(now.Add(-taskexecution.DefaultQuotaResumeBackoff)) {
						resetAt := ParseQuotaResetTime(run.ErrorMessage)
						quotaRunSignal = &QuotaWaitSignal{
							AgentActorID: actorID,
							RoomID:       run.RoomID,
							WorkItemID:   run.WorkItemID,
							ResetAt:      resetAt,
							Reason:       run.ErrorMessage,
							OccurredAt:   runTS,
						}
					}
					streakTerminated = true
					continue
				}
				if !streakTerminated && !runTS.Before(errorCutoff) {
					runErrorStreak++
					if latestFailedRun == nil {
						copyRun := run
						latestFailedRun = &copyRun
					}
				}
			}
		}

		// Derive WorkItem-level signals.
		var activeWorkItem *WorkItemSignal
		var recentDoneWorkItem *WorkItemSignal
		var failedWorkItem *WorkItemSignal
		var quotaWorkItemSignal *QuotaWaitSignal

		for i := range agentWorkItems {
			wi := agentWorkItems[i]
			if wi.State == "resolved" {
				if recentDoneWorkItem == nil && isWithinTTL(now, wi.UpdatedAt, DoneTTL) {
					copyWI := wi
					recentDoneWorkItem = &copyWI
				}
				continue
			}
			if isWorkItemQuotaWaiting(wi) {
				if quotaWorkItemSignal == nil {
					resetAt := ParseQuotaResetTime(wi.WaitReason)
					ts := wi.UpdatedAt
					if wi.TaskExecutionUpdatedAt != nil && wi.TaskExecutionUpdatedAt.After(ts) {
						ts = *wi.TaskExecutionUpdatedAt
					}
					quotaWorkItemSignal = &QuotaWaitSignal{
						AgentActorID: actorID,
						RoomID:       preferredWorkItemRoom(wi),
						WorkItemID:   wi.ID,
						ResetAt:      resetAt,
						Reason:       wi.WaitReason,
						OccurredAt:   ts,
					}
				}
				continue
			}
			if wi.TaskExecutionStatus == "failed" && wi.TaskExecutionReasonCode != taskexecution.QuotaStopReasonCode {
				if failedWorkItem == nil {
					copyWI := wi
					failedWorkItem = &copyWI
				}
				continue
			}
			if wi.TaskExecutionStatus == "running" || (wi.State == "in_progress" && strings.TrimSpace(wi.TaskExecutionStatus) == "") {
				if activeWorkItem == nil {
					copyWI := wi
					activeWorkItem = &copyWI
				}
			}
		}

		// Derive Look Around signals.
		lookAroundSig, hasLookAround := lookAroundByAgent[actorID]
		lookAroundActive := false
		var lookAroundTS time.Time
		lookAroundErrorStreak := 0
		if hasLookAround {
			if lookAroundSig.LastStatus == "running" || lookAroundSig.LastStatus == "queued" {
				lookAroundActive = true
				lookAroundTS = derefTime(lookAroundSig.LastRunAt)
				if lookAroundTS.IsZero() {
					lookAroundTS = lookAroundSig.UpdatedAt
				}
			} else if lookAroundSig.LastStatus != "failed" &&
				lookAroundSig.LastStatus != "auto_disabled" &&
				lookAroundSig.LastRunAt != nil &&
				isWithinTTL(now, *lookAroundSig.LastRunAt, LookAroundRecentTTL) {
				lookAroundActive = true
				lookAroundTS = lookAroundSig.LastRunAt.UTC()
			}
			if lookAroundSig.LastStatus == "failed" && lookAroundSig.ConsecutiveFailures > 0 {
				if latestSucceededRunAt.IsZero() || !latestSucceededRunAt.After(lookAroundSig.UpdatedAt) {
					lookAroundErrorStreak = lookAroundSig.ConsecutiveFailures
				}
			}
		}

		// Combine error streak across runs, failed WorkItems, and Look Around failures.
		errorStreak := runErrorStreak
		if lookAroundErrorStreak > errorStreak {
			errorStreak = lookAroundErrorStreak
		}
		if failedWorkItem != nil && errorStreak == 0 {
			wiFailTS := failedWorkItem.UpdatedAt
			if failedWorkItem.TaskExecutionUpdatedAt != nil {
				wiFailTS = *failedWorkItem.TaskExecutionUpdatedAt
			}
			if latestSucceededRunAt.IsZero() || !latestSucceededRunAt.After(wiFailTS) {
				errorStreak = 1
			}
		}

		// Combine quota signals (explicit pool/workitem/run).
		// Drop stale WorkItem-derived quota waits when the agent is already
		// running a live turn or has completed a newer successful run after
		// the quota pause, matching failedWorkItem's recency semantics.
		if quotaWorkItemSignal != nil {
			if activeRun != nil || (!latestSucceededRunAt.IsZero() && latestSucceededRunAt.After(quotaWorkItemSignal.OccurredAt)) {
				quotaWorkItemSignal = nil
			}
		}
		var quotaSig *QuotaWaitSignal
		if explicit, ok := quotaByAgent[actorID]; ok {
			copyExplicit := explicit
			quotaSig = &copyExplicit
		}
		if quotaWorkItemSignal != nil && (quotaSig == nil || betterQuotaSignal(*quotaWorkItemSignal, *quotaSig, now)) {
			quotaSig = quotaWorkItemSignal
		}
		if quotaRunSignal != nil && quotaSig == nil {
			quotaSig = quotaRunSignal
		}

		entry := httpapi.LiveStudioAgentEntry{
			ActorId:     actorID,
			DisplayName: displayName,
			AvatarKey:   avatarKey,
			Role:        role,
			ErrorStreak: errorStreak,
			Compacting:  compactingByAgent[actorID] || runCompacting,
		}

		// Apply strict 7-state priority:
		// 1. needs_you > 2. error > 3. waiting_quota > 4. look_around > 5. working > 6. done (15s TTL) > 7. idle
		if ny, hasNeedsYou := needsYouByAgent[actorID]; hasNeedsYou {
			entry.State = httpapi.StudioAgentStateNeedsYou
			entry.DecisionId = optionalString(ny.DecisionID)
			entry.RoomId = optionalString(ny.RoomID)
			entry.WorkItemId = optionalString(ny.WorkItemID)
			entry.ActivityLabel = sanitizeOptionalWithDefault(ny.ActivityLabel, "Needs your approval", maxActivityLabelRunes)
			entry.UpdatedAt = optionalTimestamp(ny.OccurredAt)
		} else if errorStreak >= 1 {
			entry.State = httpapi.StudioAgentStateError
			switch {
			case latestFailedRun != nil:
				entry.RoomId = optionalString(latestFailedRun.RoomID)
				entry.WorkItemId = optionalString(latestFailedRun.WorkItemID)
				label := latestFailedRun.ErrorMessage
				if strings.TrimSpace(label) == "" {
					label = latestFailedRun.VisibilityTitle
				}
				entry.ActivityLabel = sanitizeOptionalWithDefault(label, "Run encountered an error", maxActivityLabelRunes)
				entry.UpdatedAt = optionalTimestamp(runActivityTime(*latestFailedRun))
			case failedWorkItem != nil:
				entry.RoomId = optionalString(preferredWorkItemRoom(*failedWorkItem))
				entry.WorkItemId = optionalString(failedWorkItem.ID)
				entry.ActivityLabel = sanitizeOptionalWithDefault(failedWorkItem.Title, "Task encountered an error", maxActivityLabelRunes)
				ts := failedWorkItem.UpdatedAt
				if failedWorkItem.TaskExecutionUpdatedAt != nil {
					ts = *failedWorkItem.TaskExecutionUpdatedAt
				}
				entry.UpdatedAt = optionalTimestamp(ts)
			default:
				entry.ActivityLabel = sanitizeOptionalWithDefault("Look Around sweep failed", "Encountered an error", maxActivityLabelRunes)
				entry.UpdatedAt = optionalTimestamp(lookAroundSig.UpdatedAt)
			}
		} else if quotaSig != nil {
			entry.State = httpapi.StudioAgentStateWaitingQuota
			entry.RoomId = optionalString(quotaSig.RoomID)
			entry.WorkItemId = optionalString(quotaSig.WorkItemID)
			entry.QuotaResetAt = normalizeOptionalTime(quotaSig.ResetAt)
			entry.ActivityLabel = sanitizeOptionalWithDefault(quotaSig.Reason, "Waiting for quota reset", maxActivityLabelRunes)
			entry.UpdatedAt = optionalTimestamp(quotaSig.OccurredAt)
			anyWaitingQuota = true
			lightingQuotaResetAt = pickEarlierResetAt(lightingQuotaResetAt, entry.QuotaResetAt, now)
		} else if lookAroundActive {
			entry.State = httpapi.StudioAgentStateLookAround
			entry.ActivityLabel = sanitizeOptionalWithDefault("Looking around for updates", "Looking around for updates", maxActivityLabelRunes)
			entry.UpdatedAt = optionalTimestamp(lookAroundTS)
		} else if activeRun != nil || activeWorkItem != nil {
			entry.State = httpapi.StudioAgentStateWorking
			if activeRun != nil {
				entry.RoomId = optionalString(activeRun.RoomID)
				entry.WorkItemId = optionalString(activeRun.WorkItemID)
				label := activeRun.VisibilityTitle
				if strings.TrimSpace(label) == "" && activeWorkItem != nil {
					label = activeWorkItem.Title
				}
				entry.ActivityLabel = sanitizeOptionalWithDefault(label, "Working on a task", maxActivityLabelRunes)
				entry.UpdatedAt = optionalTimestamp(runActivityTime(*activeRun))
			} else {
				entry.RoomId = optionalString(preferredWorkItemRoom(*activeWorkItem))
				entry.WorkItemId = optionalString(activeWorkItem.ID)
				entry.ActivityLabel = sanitizeOptionalWithDefault(activeWorkItem.Title, "Working on a task", maxActivityLabelRunes)
				entry.UpdatedAt = optionalTimestamp(activeWorkItem.UpdatedAt)
			}
		} else if recentDoneWorkItem != nil || recentDoneRun != nil {
			entry.State = httpapi.StudioAgentStateDone
			if recentDoneWorkItem != nil && (recentDoneRun == nil || !runActivityTime(*recentDoneRun).After(recentDoneWorkItem.UpdatedAt)) {
				entry.RoomId = optionalString(preferredWorkItemRoom(*recentDoneWorkItem))
				entry.WorkItemId = optionalString(recentDoneWorkItem.ID)
				title := SanitizeText(recentDoneWorkItem.Title, maxActivityLabelRunes-12)
				label := "Completed a task"
				if title != "" {
					label = "Completed: " + title
				}
				entry.ActivityLabel = sanitizeOptionalWithDefault(label, "Completed a task", maxActivityLabelRunes)
				entry.UpdatedAt = optionalTimestamp(recentDoneWorkItem.UpdatedAt)
			} else {
				entry.RoomId = optionalString(recentDoneRun.RoomID)
				entry.WorkItemId = optionalString(recentDoneRun.WorkItemID)
				entry.ActivityLabel = sanitizeOptionalWithDefault(recentDoneRun.VisibilityTitle, "Wrapped up a run", maxActivityLabelRunes)
				entry.UpdatedAt = optionalTimestamp(runActivityTime(*recentDoneRun))
			}
		} else {
			entry.State = httpapi.StudioAgentStateIdle
			entry.UpdatedAt = optionalTimestamp(profile.UpdatedAt)
		}

		agents = append(agents, entry)
	}

	lighting := httpapi.StudioLightingDay
	if anyWaitingQuota {
		lighting = httpapi.StudioLightingNightQuotaWait
	}

	handoffEdges := buildHandoffEdges(now, sortedProtocols, input.RecentHandoffs, visibleAgents)

	return httpapi.LiveStudioSnapshotResponse{
		GeneratedAt:    now,
		StudioLighting: lighting,
		QuotaResetAt:   lightingQuotaResetAt,
		Agents:         agents,
		HandoffEdges:   handoffEdges,
	}
}

func buildHandoffEdges(
	now time.Time,
	protocols []TeamProtocolRoom,
	recentHandoffs []HandoffSignal,
	visibleAgents map[string]struct{},
) []httpapi.LiveStudioHandoffEdge {
	edges := make([]httpapi.LiveStudioHandoffEdge, 0)
	seen := make(map[string]struct{})
	cutoff := now.Add(-RecentHandoffWindow)

	// 1. Recent cross-agent handoffs (newest first) within the last 10 minutes.
	sortedRecent := append([]HandoffSignal(nil), recentHandoffs...)
	sort.SliceStable(sortedRecent, func(i, j int) bool {
		if !sortedRecent[i].OccurredAt.Equal(sortedRecent[j].OccurredAt) {
			return sortedRecent[i].OccurredAt.After(sortedRecent[j].OccurredAt)
		}
		if sortedRecent[i].FromActorID != sortedRecent[j].FromActorID {
			return sortedRecent[i].FromActorID < sortedRecent[j].FromActorID
		}
		return sortedRecent[i].ToActorID < sortedRecent[j].ToActorID
	})

	for _, handoff := range sortedRecent {
		if len(edges) >= MaxHandoffEdges {
			return edges
		}
		if handoff.OccurredAt.IsZero() || handoff.OccurredAt.Before(cutoff) {
			continue
		}
		fromID := strings.TrimSpace(handoff.FromActorID)
		toID := strings.TrimSpace(handoff.ToActorID)
		roomID := strings.TrimSpace(handoff.RoomID)
		if fromID == "" || toID == "" || fromID == toID || roomID == "" {
			continue
		}
		if _, ok := visibleAgents[fromID]; !ok {
			continue
		}
		if _, ok := visibleAgents[toID]; !ok {
			continue
		}
		key := fmt.Sprintf("recent|%s|%s|%s", roomID, fromID, toID)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		ts := handoff.OccurredAt.UTC()
		edges = append(edges, httpapi.LiveStudioHandoffEdge{
			FromActorId: fromID,
			ToActorId:   toID,
			RoomId:      roomID,
			Kind:        httpapi.LiveStudioHandoffEdgeKindRecentHandoff,
			Label:       sanitizeOptional(handoff.Label, maxEdgeLabelRunes),
			OccurredAt:  &ts,
		})
	}

	// 2. Protocol edges from visible Rooms' team.md documents.
	for _, room := range protocols {
		if len(edges) >= MaxHandoffEdges {
			return edges
		}
		for _, edge := range ExtractTeamMdEdges(room.RoomID, room.Document, visibleAgents, room.UpdatedAt) {
			if len(edges) >= MaxHandoffEdges {
				return edges
			}
			key := fmt.Sprintf("protocol|%s|%s|%s", edge.RoomId, edge.FromActorId, edge.ToActorId)
			if _, dup := seen[key]; dup {
				continue
			}
			seen[key] = struct{}{}
			edges = append(edges, edge)
		}
	}

	return edges
}

// MergedActiveDurationSec computes the non-overlapping union duration in
// seconds of all intervals clamped to [windowStart, windowEnd].
func MergedActiveDurationSec(intervals []TimeInterval, windowStart, windowEnd time.Time) int {
	startBound := windowStart.UTC()
	endBound := windowEnd.UTC()
	if !endBound.After(startBound) || len(intervals) == 0 {
		return 0
	}

	clamped := make([]TimeInterval, 0, len(intervals))
	for _, iv := range intervals {
		s := iv.Start.UTC()
		e := iv.End.UTC()
		if s.IsZero() || e.IsZero() || !e.After(s) {
			continue
		}
		if e.Before(startBound) || s.After(endBound) {
			continue
		}
		if s.Before(startBound) {
			s = startBound
		}
		if e.After(endBound) {
			e = endBound
		}
		if e.After(s) {
			clamped = append(clamped, TimeInterval{Start: s, End: e})
		}
	}
	if len(clamped) == 0 {
		return 0
	}

	sort.Slice(clamped, func(i, j int) bool {
		if !clamped[i].Start.Equal(clamped[j].Start) {
			return clamped[i].Start.Before(clamped[j].Start)
		}
		return clamped[i].End.Before(clamped[j].End)
	})

	var total time.Duration
	cur := clamped[0]
	for i := 1; i < len(clamped); i++ {
		next := clamped[i]
		if !next.Start.After(cur.End) {
			if next.End.After(cur.End) {
				cur.End = next.End
			}
			continue
		}
		total += cur.End.Sub(cur.Start)
		cur = next
	}
	total += cur.End.Sub(cur.Start)

	seconds := int(total.Seconds())
	if seconds < 0 {
		return 0
	}
	return seconds
}

// RedactedEventLabel formats a strictly privacy-safe generic action string
// containing only the Agent's display name and generic event verb. It never
// includes repository names, client names, email subjects, or filesystem paths.
func RedactedEventLabel(displayName string, kind httpapi.LiveStudioTimelapseEventKind) string {
	name := SanitizeText(displayName, 80)
	if name == "" {
		name = "Agent"
	}
	var action string
	switch kind {
	case httpapi.LiveStudioTimelapseEventKindWorking:
		action = "started working"
	case httpapi.LiveStudioTimelapseEventKindHandoff:
		action = "handed off work"
	case httpapi.LiveStudioTimelapseEventKindLookAround:
		action = "swept inbox"
	case httpapi.LiveStudioTimelapseEventKindNeedsYou:
		action = "asked for approval"
	case httpapi.LiveStudioTimelapseEventKindError:
		action = "hit a snag"
	case httpapi.LiveStudioTimelapseEventKindCompacting:
		action = "compacted context"
	case httpapi.LiveStudioTimelapseEventKindWaitingQuota:
		action = "paused for quota cooldown"
	case httpapi.LiveStudioTimelapseEventKindDone:
		action = "wrapped up a task"
	default:
		action = "updated activity"
	}
	return truncateRunes(name+" "+action, maxActivityLabelRunes)
}

// BuildTimelapse deterministically assembles a zero-LLM chronological replay
// timeline and summary counters over [WindowStart, WindowEnd].
func BuildTimelapse(input TimelapseInput) httpapi.LiveStudioTimelapseResponse {
	windowStart := input.WindowStart.UTC()
	windowEnd := input.WindowEnd.UTC()
	now := input.Now.UTC()
	if now.IsZero() {
		now = windowEnd
	}
	inWindow := func(ts time.Time) bool {
		if ts.IsZero() {
			return false
		}
		utc := ts.UTC()
		return !utc.Before(windowStart) && !utc.After(windowEnd)
	}

	agentMap := make(map[string]AgentProfile, len(input.Agents))
	visibleAgents := make(map[string]struct{}, len(input.Agents))
	for _, agent := range input.Agents {
		id := strings.TrimSpace(agent.ActorID)
		if id == "" {
			continue
		}
		agent.ActorID = id
		agent.DisplayName = SanitizeText(agent.DisplayName, maxDisplayNameRunes)
		if agent.DisplayName == "" {
			agent.DisplayName = "Agent"
		}
		agent.AvatarKey = ResolveAvatarKey(agent.AvatarKey, id)
		agentMap[id] = agent
		visibleAgents[id] = struct{}{}
	}

	workItemMap := make(map[string]WorkItemSignal, len(input.WorkItems))
	completedWorkItemIDs := make(map[string]struct{})
	mergedPRWorkItemIDs := make(map[string]struct{})
	quotaWaitKeys := make(map[string]struct{})
	lookAroundSweepKeys := make(map[string]struct{})
	activeIntervals := make([]TimeInterval, 0)

	for _, wi := range input.WorkItems {
		if strings.TrimSpace(wi.ID) == "" {
			continue
		}
		workItemMap[wi.ID] = wi
		if wi.State == "resolved" && inWindow(wi.UpdatedAt) {
			completedWorkItemIDs[wi.ID] = struct{}{}
			if HasPRLink(wi.ExternalLinks) {
				mergedPRWorkItemIDs[wi.ID] = struct{}{}
			}
		}
	}

	events := make([]httpapi.LiveStudioTimelapseEvent, 0)
	seenEventIDs := make(map[string]struct{})
	workItemDoneEmitted := make(map[string]bool)
	workItemQuotaEmitted := make(map[string]bool)
	workItemErrorEmitted := make(map[string]bool)

	appendEvent := func(
		id string,
		occurredAt time.Time,
		actorID string,
		kind httpapi.LiveStudioTimelapseEventKind,
		rawLabel string,
		targetActorID string,
	) {
		if !inWindow(occurredAt) {
			return
		}
		agent, ok := agentMap[strings.TrimSpace(actorID)]
		if !ok {
			return
		}
		eventID := truncateBytes(strings.TrimSpace(id), maxEventIDBytes)
		if eventID == "" {
			return
		}
		if _, dup := seenEventIDs[eventID]; dup {
			return
		}
		seenEventIDs[eventID] = struct{}{}

		redactedLabel := RedactedEventLabel(agent.DisplayName, kind)
		label := redactedLabel
		if !input.Redact {
			if sanitized := SanitizeText(rawLabel, maxActivityLabelRunes); sanitized != "" {
				label = sanitized
			}
		}

		var targetPtr *string
		if t := strings.TrimSpace(targetActorID); t != "" {
			if _, ok := agentMap[t]; ok {
				targetPtr = &t
			}
		}

		events = append(events, httpapi.LiveStudioTimelapseEvent{
			Id:            eventID,
			OccurredAt:    occurredAt.UTC(),
			ActorId:       agent.ActorID,
			DisplayName:   agent.DisplayName,
			AvatarKey:     agent.AvatarKey,
			EventKind:     kind,
			Label:         label,
			RedactedLabel: redactedLabel,
			TargetActorId: targetPtr,
		})
	}

	// Track per-WorkItem in_progress intervals from activities so workspaces
	// without local run rows still get accurate merged active duration.
	sortedActivities := append([]WorkItemActivitySignal(nil), input.Activities...)
	sort.SliceStable(sortedActivities, func(i, j int) bool {
		if !sortedActivities[i].OccurredAt.Equal(sortedActivities[j].OccurredAt) {
			return sortedActivities[i].OccurredAt.Before(sortedActivities[j].OccurredAt)
		}
		return sortedActivities[i].ID < sortedActivities[j].ID
	})
	workItemActiveStart := make(map[string]time.Time)

	// 1. WorkItem timeline activities.
	for _, act := range sortedActivities {
		wi, hasWI := workItemMap[act.WorkItemID]
		title := act.WorkItemTitle
		if strings.TrimSpace(title) == "" && hasWI {
			title = wi.Title
		}
		actorID := resolveActivityAgent(act, wi, hasWI, visibleAgents)

		switch act.Kind {
		case "assignment_added":
			if _, fromOK := visibleAgents[act.ActorID]; fromOK {
				if _, toOK := visibleAgents[act.TargetActorID]; toOK && act.ActorID != act.TargetActorID {
					rawLabel := prefixTitle("Handed off: ", title, "Handed off work")
					appendEvent("act:"+act.ID, act.OccurredAt, act.ActorID, httpapi.LiveStudioTimelapseEventKindHandoff, rawLabel, act.TargetActorID)
				}
			}
		case "state_transitioned":
			switch act.ToState {
			case "in_progress":
				if !act.OccurredAt.IsZero() {
					workItemActiveStart[act.WorkItemID] = act.OccurredAt.UTC()
				}
				rawLabel := prefixTitle("Started: ", title, "Started working")
				appendEvent("act:"+act.ID, act.OccurredAt, actorID, httpapi.LiveStudioTimelapseEventKindWorking, rawLabel, "")
			case "waiting":
				if start, ok := workItemActiveStart[act.WorkItemID]; ok && act.OccurredAt.After(start) {
					activeIntervals = append(activeIntervals, TimeInterval{Start: start, End: act.OccurredAt.UTC()})
					delete(workItemActiveStart, act.WorkItemID)
				}
				wakeSource := act.WakeSource
				waitReason := act.WaitReason
				if wakeSource == "" && hasWI {
					wakeSource = wi.WakeSource
				}
				if waitReason == "" && hasWI {
					waitReason = wi.WaitReason
				}
				if isQuotaWaitReason(wakeSource, waitReason) {
					if inWindow(act.OccurredAt) {
						quotaWaitKeys["wi:"+act.WorkItemID+":"+act.OccurredAt.UTC().Truncate(time.Minute).Format(time.RFC3339)] = struct{}{}
						workItemQuotaEmitted[act.WorkItemID] = true
					}
					rawLabel := prefixTitle("Quota cooldown: ", title, "Paused for quota cooldown")
					appendEvent("act:"+act.ID, act.OccurredAt, actorID, httpapi.LiveStudioTimelapseEventKindWaitingQuota, rawLabel, "")
				} else {
					rawLabel := prefixTitle("Needs approval: ", title, "Waiting for approval")
					appendEvent("act:"+act.ID, act.OccurredAt, actorID, httpapi.LiveStudioTimelapseEventKindNeedsYou, rawLabel, "")
				}
			case "resolved":
				if start, ok := workItemActiveStart[act.WorkItemID]; ok && act.OccurredAt.After(start) {
					activeIntervals = append(activeIntervals, TimeInterval{Start: start, End: act.OccurredAt.UTC()})
					delete(workItemActiveStart, act.WorkItemID)
				}
				if inWindow(act.OccurredAt) {
					if act.WorkItemID != "" {
						completedWorkItemIDs[act.WorkItemID] = struct{}{}
						if hasWI && HasPRLink(wi.ExternalLinks) {
							mergedPRWorkItemIDs[act.WorkItemID] = struct{}{}
						}
						workItemDoneEmitted[act.WorkItemID] = true
					}
				}
				rawLabel := prefixTitle("Completed: ", title, "Wrapped up a task")
				appendEvent("act:"+act.ID, act.OccurredAt, actorID, httpapi.LiveStudioTimelapseEventKindDone, rawLabel, "")
			}
		case "created":
			if _, ok := visibleAgents[act.ActorID]; ok {
				rawLabel := prefixTitle("Picked up: ", title, "Started a task")
				appendEvent("act:"+act.ID, act.OccurredAt, act.ActorID, httpapi.LiveStudioTimelapseEventKindWorking, rawLabel, "")
			}
		}
	}
	// Close any still-open in_progress activity intervals cleanly against min(now, windowEnd).
	activeEndCap := minTime(now, windowEnd)
	for _, start := range workItemActiveStart {
		if activeEndCap.After(start) {
			activeIntervals = append(activeIntervals, TimeInterval{Start: start, End: activeEndCap})
		}
	}

	// 2. Deterministic completion journals (agent_memory_journal_entries).
	for _, entry := range input.JournalEntries {
		if !inWindow(entry.OccurredAt) {
			continue
		}
		if _, visible := visibleAgents[entry.AgentActorID]; !visible {
			continue
		}
		keyID := entry.WorkItemID
		if keyID == "" {
			keyID = "journal:" + entry.ID
		}
		completedWorkItemIDs[keyID] = struct{}{}
		wi, hasWI := workItemMap[entry.WorkItemID]
		if (hasWI && HasPRLink(wi.ExternalLinks)) || prRefPattern.MatchString(entry.EntryLine) {
			mergedPRWorkItemIDs[keyID] = struct{}{}
		}
		if entry.WorkItemID != "" && workItemDoneEmitted[entry.WorkItemID] {
			continue
		}
		rawLabel := entry.EntryLine
		if hasWI && strings.TrimSpace(wi.Title) != "" {
			rawLabel = prefixTitle("Completed: ", wi.Title, entry.EntryLine)
		}
		appendEvent("amj:"+entry.ID, entry.OccurredAt, entry.AgentActorID, httpapi.LiveStudioTimelapseEventKindDone, rawLabel, "")
		if entry.WorkItemID != "" {
			workItemDoneEmitted[entry.WorkItemID] = true
		}
	}

	// 3. WorkItem snapshot fallbacks (for resolved / quota-waiting / failed WorkItems
	// whose state updated in window without a matching activity row).
	for _, wi := range input.WorkItems {
		agentID := primaryWorkItemAgent(wi, visibleAgents)
		if wi.State == "resolved" && inWindow(wi.UpdatedAt) {
			if agentID != "" && !workItemDoneEmitted[wi.ID] {
				rawLabel := prefixTitle("Completed: ", wi.Title, "Wrapped up a task")
				appendEvent("wi_done:"+wi.ID, wi.UpdatedAt, agentID, httpapi.LiveStudioTimelapseEventKindDone, rawLabel, "")
				workItemDoneEmitted[wi.ID] = true
			}
		}
		if isWorkItemQuotaWaiting(wi) {
			ts := wi.UpdatedAt
			if wi.TaskExecutionUpdatedAt != nil && wi.TaskExecutionUpdatedAt.After(ts) {
				ts = *wi.TaskExecutionUpdatedAt
			}
			if inWindow(ts) {
				if !workItemQuotaEmitted[wi.ID] {
					quotaWaitKeys["wi:"+wi.ID] = struct{}{}
					if agentID != "" {
						rawLabel := prefixTitle("Quota cooldown: ", wi.Title, "Paused for quota cooldown")
						appendEvent("wi_quota:"+wi.ID, ts, agentID, httpapi.LiveStudioTimelapseEventKindWaitingQuota, rawLabel, "")
					}
					workItemQuotaEmitted[wi.ID] = true
				}
			}
		} else if wi.TaskExecutionStatus == "failed" && wi.TaskExecutionUpdatedAt != nil && inWindow(*wi.TaskExecutionUpdatedAt) {
			if agentID != "" && !workItemErrorEmitted[wi.ID] {
				rawLabel := prefixTitle("Failed: ", wi.Title, "Hit an execution error")
				appendEvent("wi_err:"+wi.ID, *wi.TaskExecutionUpdatedAt, agentID, httpapi.LiveStudioTimelapseEventKindError, rawLabel, "")
				workItemErrorEmitted[wi.ID] = true
			}
		}
	}

	// 4. Local execution runs (exact active intervals + error / quota / compaction / standalone completion events).
	for _, run := range input.Runs {
		if _, visible := visibleAgents[run.AgentActorID]; !visible {
			continue
		}
		start := run.CreatedAt.UTC()
		if run.StartedAt != nil && !run.StartedAt.IsZero() {
			start = run.StartedAt.UTC()
		}
		end := run.UpdatedAt.UTC()
		if run.FinishedAt != nil && !run.FinishedAt.IsZero() {
			end = run.FinishedAt.UTC()
		} else if run.Status == "running" {
			end = activeEndCap
		}
		if !start.IsZero() && end.After(start) {
			activeIntervals = append(activeIntervals, TimeInterval{Start: start, End: end})
		}

		eventTS := runActivityTime(run)
		if run.CompactionCount > 0 && inWindow(eventTS) {
			appendEvent("run_compact:"+run.RunID, eventTS, run.AgentActorID, httpapi.LiveStudioTimelapseEventKindCompacting, "Compacted context", "")
		}
		switch run.Status {
		case "failed":
			if !inWindow(eventTS) {
				continue
			}
			if run.QuotaRateLimited {
				quotaWaitKeys["run:"+run.RunID] = struct{}{}
				rawLabel := nonEmptyOr(run.ErrorMessage, "Paused for quota cooldown")
				appendEvent("run_quota:"+run.RunID, eventTS, run.AgentActorID, httpapi.LiveStudioTimelapseEventKindWaitingQuota, rawLabel, "")
			} else {
				rawLabel := nonEmptyOr(run.ErrorMessage, run.VisibilityTitle)
				appendEvent("run_err:"+run.RunID, eventTS, run.AgentActorID, httpapi.LiveStudioTimelapseEventKindError, rawLabel, "")
			}
		case "running":
			if inWindow(start) {
				rawLabel := nonEmptyOr(run.VisibilityTitle, "Working on a task")
				appendEvent("run_work:"+run.RunID, start, run.AgentActorID, httpapi.LiveStudioTimelapseEventKindWorking, rawLabel, "")
			}
		case "succeeded":
			if inWindow(eventTS) && (run.WorkItemID == "" || !workItemDoneEmitted[run.WorkItemID]) {
				rawLabel := nonEmptyOr(run.VisibilityTitle, "Wrapped up a run")
				appendEvent("run_done:"+run.RunID, eventTS, run.AgentActorID, httpapi.LiveStudioTimelapseEventKindDone, rawLabel, "")
			}
		}
	}

	// 5. Look Around sweeps / discoveries.
	for _, la := range input.LookAroundEvents {
		if !inWindow(la.OccurredAt) {
			continue
		}
		if _, visible := visibleAgents[la.AgentActorID]; !visible {
			continue
		}
		sweepKey := strings.TrimSpace(la.ID)
		if sweepKey == "" {
			sweepKey = la.AgentActorID + ":" + la.OccurredAt.UTC().Format(time.RFC3339)
		}
		lookAroundSweepKeys[sweepKey] = struct{}{}
		rawLabel := prefixTitle("Look Around: ", la.Title, "Completed a Look Around sweep")
		appendEvent("la:"+sweepKey, la.OccurredAt, la.AgentActorID, httpapi.LiveStudioTimelapseEventKindLookAround, rawLabel, "")
	}

	// Sort ascending by occurred_at, then id for deterministic replay order.
	sort.Slice(events, func(i, j int) bool {
		if !events[i].OccurredAt.Equal(events[j].OccurredAt) {
			return events[i].OccurredAt.Before(events[j].OccurredAt)
		}
		return events[i].Id < events[j].Id
	})

	// Downsample cleanly to <= MaxTimelapseEvents while preserving milestones
	// and exact summary counts computed over all events.
	if len(events) > MaxTimelapseEvents {
		events = downsampleTimelapseEvents(events, MaxTimelapseEvents)
	}

	summary := httpapi.LiveStudioTimelapseSummary{
		ActiveDurationSec:  MergedActiveDurationSec(activeIntervals, windowStart, windowEnd),
		CompletedWorkItems: len(completedWorkItemIDs),
		MergedPrs:          len(mergedPRWorkItemIDs),
		LookAroundSweeps:   len(lookAroundSweepKeys),
		QuotaWaits:         len(quotaWaitKeys),
		LocalSavingsUsd:    formatOptionalLocalSavings(input.LocalSavingsUSD),
	}

	return httpapi.LiveStudioTimelapseResponse{
		WindowStart: windowStart,
		WindowEnd:   windowEnd,
		Redacted:    input.Redact,
		Summary:     summary,
		Events:      events,
	}
}

func formatOptionalLocalSavings(raw float64) *float32 {
	if math.IsNaN(raw) || math.IsInf(raw, 0) || raw <= 0 {
		return nil
	}
	rounded := math.Round(raw*100) / 100
	if rounded <= 0 {
		return nil
	}
	val := float32(rounded)
	return &val
}

func downsampleTimelapseEvents(events []httpapi.LiveStudioTimelapseEvent, limit int) []httpapi.LiveStudioTimelapseEvent {
	if len(events) <= limit || limit <= 0 {
		return events
	}
	// First prefer keeping non-working milestones if dropping working ticks brings
	// us within limit.
	milestones := make([]httpapi.LiveStudioTimelapseEvent, 0, len(events))
	working := make([]httpapi.LiveStudioTimelapseEvent, 0, len(events))
	for _, ev := range events {
		if ev.EventKind == httpapi.LiveStudioTimelapseEventKindWorking {
			working = append(working, ev)
		} else {
			milestones = append(milestones, ev)
		}
	}
	if len(milestones) <= limit {
		remaining := limit - len(milestones)
		sampledWorking := strideSample(working, remaining)
		merged := make([]httpapi.LiveStudioTimelapseEvent, 0, len(milestones)+len(sampledWorking))
		merged = append(merged, milestones...)
		merged = append(merged, sampledWorking...)
		sort.Slice(merged, func(i, j int) bool {
			if !merged[i].OccurredAt.Equal(merged[j].OccurredAt) {
				return merged[i].OccurredAt.Before(merged[j].OccurredAt)
			}
			return merged[i].Id < merged[j].Id
		})
		return merged
	}
	return strideSample(milestones, limit)
}

func strideSample(items []httpapi.LiveStudioTimelapseEvent, limit int) []httpapi.LiveStudioTimelapseEvent {
	if limit <= 0 || len(items) == 0 {
		return []httpapi.LiveStudioTimelapseEvent{}
	}
	if len(items) <= limit {
		return items
	}
	if limit == 1 {
		return []httpapi.LiveStudioTimelapseEvent{items[len(items)-1]}
	}
	out := make([]httpapi.LiveStudioTimelapseEvent, 0, limit)
	lastIdx := len(items) - 1
	for i := 0; i < limit; i++ {
		idx := i * lastIdx / (limit - 1)
		out = append(out, items[idx])
	}
	return out
}

func resolveAgentRole(profile AgentProfile, teamMdRole string) *string {
	if role := SanitizeText(profile.Role, maxRoleRunes); role != "" {
		return &role
	}
	if role := SanitizeText(teamMdRole, maxRoleRunes); role != "" {
		return &role
	}
	if desc := firstLineOrSentence(profile.Description); desc != "" {
		if role := SanitizeText(desc, 80); role != "" {
			return &role
		}
	}
	if strings.EqualFold(strings.TrimSpace(profile.AgentType), "anotherme") {
		role := "Another Me"
		return &role
	}
	return nil
}

func firstLineOrSentence(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if idx := strings.IndexAny(trimmed, "\r\n"); idx >= 0 {
		trimmed = strings.TrimSpace(trimmed[:idx])
	}
	if idx := strings.Index(trimmed, ". "); idx > 0 && idx < 90 {
		return strings.TrimSpace(trimmed[:idx])
	}
	return trimmed
}

func betterNeedsYouSignal(candidate, current NeedsYouSignal) bool {
	candHasDecision := strings.TrimSpace(candidate.DecisionID) != ""
	currHasDecision := strings.TrimSpace(current.DecisionID) != ""
	if candHasDecision != currHasDecision {
		return candHasDecision
	}
	return candidate.OccurredAt.After(current.OccurredAt)
}

func betterQuotaSignal(candidate, current QuotaWaitSignal, now time.Time) bool {
	if candidate.ResetAt != nil && current.ResetAt == nil {
		return true
	}
	if candidate.ResetAt == nil && current.ResetAt != nil {
		return false
	}
	if candidate.ResetAt != nil && current.ResetAt != nil {
		candFuture := candidate.ResetAt.After(now)
		currFuture := current.ResetAt.After(now)
		if candFuture != currFuture {
			return candFuture
		}
		if !candidate.ResetAt.Equal(*current.ResetAt) {
			return candidate.ResetAt.Before(*current.ResetAt)
		}
	}
	return candidate.OccurredAt.After(current.OccurredAt)
}

func pickEarlierResetAt(current, candidate *time.Time, now time.Time) *time.Time {
	if candidate == nil || candidate.IsZero() {
		return current
	}
	candUTC := candidate.UTC()
	if current == nil || current.IsZero() {
		return &candUTC
	}
	currUTC := current.UTC()
	candFuture := candUTC.After(now)
	currFuture := currUTC.After(now)
	if candFuture && !currFuture {
		return &candUTC
	}
	if !candFuture && currFuture {
		return &currUTC
	}
	if candUTC.Before(currUTC) {
		return &candUTC
	}
	return &currUTC
}

func runActivityTime(run RunSignal) time.Time {
	if run.FinishedAt != nil && !run.FinishedAt.IsZero() {
		return run.FinishedAt.UTC()
	}
	if !run.UpdatedAt.IsZero() {
		return run.UpdatedAt.UTC()
	}
	if run.StartedAt != nil && !run.StartedAt.IsZero() {
		return run.StartedAt.UTC()
	}
	return run.CreatedAt.UTC()
}

func isWithinTTL(now, occurredAt time.Time, ttl time.Duration) bool {
	if occurredAt.IsZero() {
		return false
	}
	age := now.UTC().Sub(occurredAt.UTC())
	return age >= -5*time.Second && age <= ttl
}

func isWorkItemQuotaWaiting(wi WorkItemSignal) bool {
	if wi.TaskExecutionStatus == "canceled" {
		return false
	}
	if wi.TaskExecutionReasonCode == taskexecution.QuotaStopReasonCode {
		return true
	}
	if wi.State == "waiting" && isQuotaWaitReason(wi.WakeSource, wi.WaitReason) {
		return true
	}
	return false
}

func isQuotaWaitReason(wakeSource, waitReason string) bool {
	if strings.EqualFold(strings.TrimSpace(wakeSource), taskexecution.QuotaWakeSource) {
		return true
	}
	lower := strings.ToLower(waitReason)
	return strings.Contains(lower, "quota") || strings.Contains(lower, "rate_limit") || strings.Contains(lower, "rate limit")
}

func workItemVisibleAgents(wi WorkItemSignal, visibleAgents map[string]struct{}) []string {
	out := make([]string, 0, len(wi.AssigneeActorIDs))
	seen := make(map[string]struct{}, len(wi.AssigneeActorIDs))
	for _, id := range wi.AssigneeActorIDs {
		trimmed := strings.TrimSpace(id)
		if _, ok := visibleAgents[trimmed]; !ok {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	if len(out) == 0 {
		updatedBy := strings.TrimSpace(wi.UpdatedByActorID)
		if _, ok := visibleAgents[updatedBy]; ok {
			out = append(out, updatedBy)
		}
	}
	return out
}

func primaryWorkItemAgent(wi WorkItemSignal, visibleAgents map[string]struct{}) string {
	agents := workItemVisibleAgents(wi, visibleAgents)
	if len(agents) == 0 {
		return ""
	}
	return agents[0]
}

func resolveActivityAgent(act WorkItemActivitySignal, wi WorkItemSignal, hasWI bool, visibleAgents map[string]struct{}) string {
	if _, ok := visibleAgents[act.ActorID]; ok {
		return act.ActorID
	}
	if _, ok := visibleAgents[act.TargetActorID]; ok {
		return act.TargetActorID
	}
	if hasWI {
		return primaryWorkItemAgent(wi, visibleAgents)
	}
	return ""
}

func preferredWorkItemRoom(wi WorkItemSignal) string {
	if strings.TrimSpace(wi.OriginRoomID) != "" {
		return strings.TrimSpace(wi.OriginRoomID)
	}
	return strings.TrimSpace(wi.WorkRoomID)
}

func prefixTitle(prefix, title, fallback string) string {
	clean := strings.TrimSpace(title)
	if clean == "" {
		return fallback
	}
	return prefix + clean
}

func nonEmptyOr(value, fallback string) string {
	if strings.TrimSpace(value) != "" {
		return value
	}
	return fallback
}

func optionalString(value string) *string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return nil
	}
	return &trimmed
}

func sanitizeOptional(raw string, maxRunes int) *string {
	clean := SanitizeText(raw, maxRunes)
	if clean == "" {
		return nil
	}
	return &clean
}

func sanitizeOptionalWithDefault(raw, fallback string, maxRunes int) *string {
	clean := SanitizeText(raw, maxRunes)
	if clean == "" {
		clean = SanitizeText(fallback, maxRunes)
	}
	if clean == "" {
		return nil
	}
	return &clean
}

func optionalTimestamp(ts time.Time) *time.Time {
	if ts.IsZero() {
		return nil
	}
	utc := ts.UTC()
	return &utc
}

func normalizeOptionalTime(ts *time.Time) *time.Time {
	if ts == nil || ts.IsZero() {
		return nil
	}
	utc := ts.UTC()
	return &utc
}

func derefTime(ts *time.Time) time.Time {
	if ts == nil {
		return time.Time{}
	}
	return ts.UTC()
}

func minTime(a, b time.Time) time.Time {
	if a.IsZero() {
		return b
	}
	if b.IsZero() {
		return a
	}
	if a.Before(b) {
		return a
	}
	return b
}

func truncateRunes(value string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(value) <= maxRunes {
		return value
	}
	runes := []rune(value)
	if maxRunes <= 3 {
		return string(runes[:maxRunes])
	}
	return string(runes[:maxRunes-3]) + "..."
}

func truncateBytes(value string, maxBytes int) string {
	if maxBytes <= 0 || len(value) <= maxBytes {
		return value
	}
	return value[:maxBytes]
}
