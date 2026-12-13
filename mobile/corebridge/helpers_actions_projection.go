package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/helpers"
	"github.com/oldwinter/linger/mobile/internal/state"
)

func mergeOverviewIntoHelper(base helpers.Helper, ov api.HelperOverview) helpers.Helper {
	out := base
	if ov.DirectRoomID != nil && strings.TrimSpace(*ov.DirectRoomID) != "" {
		out.RoomID = strings.TrimSpace(*ov.DirectRoomID)
	}
	if ov.Agent.HelperPurpose != nil {
		if k, ok := helpers.NormalizeKind(*ov.Agent.HelperPurpose); ok {
			out.Kind = k
		}
	}
	if ov.Agent.HelperRule != nil {
		out.Rule = strings.TrimSpace(*ov.Agent.HelperRule)
	}
	if ov.Agent.ArchivedAt != nil {
		cp := *ov.Agent.ArchivedAt
		out.ArchivedAt = &cp
		out.ReadOnly = true
	} else if strings.EqualFold(strings.TrimSpace(ov.Agent.Status), "archived") {
		ts := ov.Agent.UpdatedAt
		if ts.IsZero() {
			ts = time.Now().UTC()
		}
		out.ArchivedAt = &ts
		out.ReadOnly = true
	}

	goals := make([]helpers.Goal, 0, len(ov.Goals))
	activeGoals := 0
	for _, g := range ov.Goals {
		status := "idle"
		switch strings.ToLower(strings.TrimSpace(g.State)) {
		case "resolved":
			status = "completed"
		case "in_progress":
			status = "running"
		}
		if g.PendingDecisionCount > 0 && status != "completed" {
			status = "waiting_decision"
		}
		if status != "completed" {
			activeGoals++
		}
		resItems := make([]string, 0, len(g.Deliverables))
		for _, del := range g.Deliverables {
			line := strings.TrimSpace(del.Label)
			if del.Summary != nil && strings.TrimSpace(*del.Summary) != "" {
				line += ": " + strings.TrimSpace(*del.Summary)
			}
			if line != "" {
				resItems = append(resItems, line)
			}
		}
		parallelRunning := 0
		if status == "running" {
			parallelRunning = 1
		}
		goals = append(goals, helpers.Goal{
			ID:              g.ID,
			WorkItemID:      g.ID,
			Title:           g.Title,
			Description:     g.Description,
			DoneCriteria:    g.Description,
			Status:          status,
			ParallelRunning: parallelRunning,
			ParallelTotal:   max(parallelRunning+g.UnresolvedChildCount, 1),
			Summary:         g.Description,
			ResultItems:     resItems,
			UpdatedAt:       g.UpdatedAt,
		})
	}
	out.Goals = goals
	out.ActiveGoalCount = activeGoals

	pds := make([]helpers.PendingDecision, 0, len(ov.PendingDecisions))
	for _, pd := range ov.PendingDecisions {
		pds = append(pds, helpers.PendingDecision{
			DecisionID: pd.DecisionID,
			RoomID:     pd.RoomID,
			MessageID:  pd.MessageID,
			Title:      pd.Title,
			Summary:    pd.RoomName,
			CreatedAt:  pd.CreatedAt,
		})
	}
	out.PendingDecisions = pds
	out.PendingDecisionCount = len(pds)

	rems := make([]helpers.Reminder, 0, len(ov.Routines))
	activeRems := 0
	for _, rt := range ov.Routines {
		enabled := rt.Enabled && !out.IsArchived()
		if enabled {
			activeRems++
		}
		var cad struct {
			Kind string `json:"kind"`
		}
		_ = json.Unmarshal(rt.Cadence, &cad)
		rems = append(rems, helpers.Reminder{
			ID:              rt.ID,
			RoutineID:       rt.ID,
			RoomID:          rt.RoomID,
			Name:            rt.Name,
			ScheduleSummary: strings.TrimSpace(cad.Kind),
			Instruction:     rt.Instruction,
			Enabled:         enabled,
			Revision:        rt.Revision,
			NextRunAt:       rt.NextRunAt,
			PausedByArchive: out.IsArchived() && !enabled,
		})
	}
	out.Reminders = rems
	out.ActiveReminderCount = activeRems

	srcs := make([]helpers.SourceNote, 0, len(ov.KnowledgeSources))
	for _, ks := range ov.KnowledgeSources {
		docID := ""
		if ks.DocumentID != nil {
			docID = *ks.DocumentID
		}
		citation := ks.ProvenanceLabel
		if citation == "" && ks.WikiPageKey != nil {
			citation = *ks.WikiPageKey
		}
		srcs = append(srcs, helpers.SourceNote{
			ID:         ks.ID,
			DocumentID: docID,
			Title:      ks.Title,
			Content:    ks.Content,
			Citation:   citation,
			UpdatedAt:  ks.UpdatedAt,
		})
	}
	out.Sources = srcs
	out.SourceCount = len(srcs)
	out.RunningCount = ov.ActiveRunCount
	return out
}

func mapServerArchivePreviewToImpact(h helpers.Helper, prev api.AgentArchivePreview) helpers.ArchiveImpact {
	runningItems := make([]string, 0, len(prev.ActiveRuns))
	for _, run := range prev.ActiveRuns {
		runningItems = append(runningItems, run.RunID)
	}
	openGoals := make([]string, 0, len(prev.OpenWorkItems))
	for _, wi := range prev.OpenWorkItems {
		openGoals = append(openGoals, wi.Title)
	}
	remLabels := make([]string, 0, len(prev.RoutinesToPause))
	for _, rt := range prev.RoutinesToPause {
		if rt.Enabled {
			remLabels = append(remLabels, rt.Name)
		}
	}

	dispositions := make([]helpers.ArchiveDisposition, 0, 3)
	if !prev.CanArchiveImmediately && len(prev.ActiveRuns) > 0 {
		dispositions = append(dispositions,
			helpers.ArchiveDisposition{ID: "wait", LabelKey: "helpers.archive.disposition.wait"},
			helpers.ArchiveDisposition{ID: "stop_and_archive", LabelKey: "helpers.archive.disposition.stop_and_archive", Destructive: true},
		)
	} else if len(remLabels) > 0 {
		dispositions = append(dispositions,
			helpers.ArchiveDisposition{ID: "pause_reminders_and_archive", LabelKey: "helpers.archive.disposition.pause_reminders_and_archive"},
		)
	} else if len(openGoals) > 0 || len(prev.PendingDecisions) > 0 {
		dispositions = append(dispositions,
			helpers.ArchiveDisposition{ID: "archive_keep_drafts", LabelKey: "helpers.archive.disposition.archive_keep_drafts"},
		)
	} else {
		dispositions = append(dispositions,
			helpers.ArchiveDisposition{ID: "archive", LabelKey: "helpers.archive.disposition.archive"},
		)
	}

	return helpers.ArchiveImpact{
		HelperID:               h.ID,
		HelperName:             h.Name,
		Kind:                   h.Kind,
		RunningCount:           len(prev.ActiveRuns),
		RunningItems:           runningItems,
		IncompleteGoalCount:    len(prev.OpenWorkItems),
		IncompleteGoals:        openGoals,
		PendingDecisionCount:   len(prev.PendingDecisions),
		ActiveReminderCount:    len(remLabels),
		ActiveReminders:        remLabels,
		CollaborationRoomCount: len(prev.SharedRooms),
		CanArchiveImmediately:  prev.CanArchiveImmediately,
		Dispositions:           dispositions,
	}
}

func classifyHelperAPIError(err error) string {
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		if code := strings.ToUpper(strings.TrimSpace(apiErr.Code)); code != "" {
			return code
		}
	}
	return ""
}

func (r *Runtime) requireHelpersClient() (*api.Client, string, error) {
	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		return nil, "", errors.New("corebridge: not connected to a host")
	}
	return client, snap.TenantID, nil
}

func (r *Runtime) optionalHelpersClient(snap state.Snapshot) (*api.Client, string) {
	if r.hasDemo() {
		return nil, ""
	}
	tenantID := strings.TrimSpace(snap.TenantID)
	client := r.store.Client()
	if client == nil || tenantID == "" {
		return nil, ""
	}
	return client, tenantID
}

func isHelpersSnapshotOffline(snap state.Snapshot) bool {
	return snap.OfflineViewingCache || !snap.Online || snap.Phase != state.PhaseConnected
}

func helperAvatarsForSnapshot(snap state.Snapshot) map[string]ResolvedAvatar {
	return BuildActorAvatarMap(snap.Agents, snap.Actors, snap.Rooms, nil)
}

// ErrRuntimePlacementRequired indicates that no local computer with a ready
// runtime, model, and workspace grant is available to host a new helper.
var ErrRuntimePlacementRequired = errors.New("corebridge: connect a computer with a configured runtime, model, and workspace access before creating a helper")

func validLocalRuntimeType(rt string) bool {
	return validOpsModelSourceRuntime(strings.ToLower(strings.TrimSpace(rt)))
}

// resolveDefaultHelperRuntime reuses the existing local device and model selection
// (configured ModelSource / LocalModels, sponsor's anotherme or active agent, or
// an enrolled LocalComputer with workspace grant and configured model) to satisfy
// TeamHub's agent registration contract. It never silently switches to cloud
// placement or fabricates an unconfigured model.
func resolveDefaultHelperRuntime(
	ctx context.Context,
	client *api.Client,
	tenantID string,
	snap state.Snapshot,
	preferredComputerID string,
	preferredModel string,
) *api.AgentRuntimeConfig {
	prefComp := strings.TrimSpace(preferredComputerID)
	prefModel := strings.TrimSpace(preferredModel)

	computers := snap.Computers
	if !hasComputerWithGrant(computers) && client != nil && tenantID != "" {
		if listed, err := client.ListLocalComputers(ctx, tenantID); err == nil && len(listed) > 0 {
			computers = listed
		}
	}

	// 1. Honor explicit computer/model preference or active ModelSource device selection.
	if prefComp != "" {
		if cfg := runtimeForComputerID(computers, prefComp, "", prefModel); cfg != nil {
			return cfg
		}
	}
	if snap.ModelSource != nil && strings.TrimSpace(snap.ModelSource.ComputerID) != "" {
		msRuntime := ""
		msModel := prefModel
		if snap.ModelSource.Status != nil {
			msRuntime = strings.TrimSpace(snap.ModelSource.Status.Runtime)
			if msModel == "" {
				msModel = strings.TrimSpace(snap.ModelSource.Status.RuntimeModel)
			}
		}
		if cfg := runtimeForComputerID(computers, snap.ModelSource.ComputerID, msRuntime, msModel); cfg != nil {
			return cfg
		}
	}
	if snap.LocalModels != nil && strings.TrimSpace(snap.LocalModels.Computer.ComputerID) != "" {
		loadedModel := prefModel
		if loadedModel == "" {
			for _, m := range snap.LocalModels.Models {
				if strings.EqualFold(strings.TrimSpace(m.Model.State), "loaded") && strings.TrimSpace(m.Model.ID) != "" {
					loadedModel = strings.TrimSpace(m.Model.ID)
					break
				}
			}
		}
		if cfg := runtimeForComputerID(computers, snap.LocalModels.Computer.ComputerID, "", loadedModel); cfg != nil {
			return cfg
		}
	}

	// 2. Reuse sponsor's anotherme agent placement first, then any active agent with valid local placement.
	for _, ag := range snap.Agents {
		if strings.EqualFold(strings.TrimSpace(ag.AgentType), "anotherme") && ag.ArchivedAt == nil {
			if cfg := validCompleteRuntime(ag.Runtime); cfg != nil {
				if prefModel != "" && len(prefModel) <= 120 {
					cfg.Model = prefModel
				}
				return cfg
			}
		}
	}
	for _, ag := range snap.Agents {
		if ag.ArchivedAt != nil || strings.EqualFold(strings.TrimSpace(ag.Status), "archived") {
			continue
		}
		if cfg := validCompleteRuntime(ag.Runtime); cfg != nil {
			if prefModel != "" && len(prefModel) <= 120 {
				cfg.Model = prefModel
			}
			return cfg
		}
	}

	// 3. Select from enrolled local computers (online first, then configured offline).
	if cfg := runtimeFromComputers(computers, true, prefModel); cfg != nil {
		return cfg
	}
	return runtimeFromComputers(computers, false, prefModel)
}

func hasComputerWithGrant(computers []api.LocalComputer) bool {
	for _, c := range computers {
		for _, g := range c.WorkspaceGrants {
			if strings.TrimSpace(g.GrantID) != "" {
				return true
			}
		}
	}
	return false
}

func validCompleteRuntime(rt api.AgentRuntimeConfig) *api.AgentRuntimeConfig {
	model := strings.TrimSpace(rt.Model)
	if model == "" || len(model) > 120 || rt.Placement == nil || rt.Placement.ComputerID == nil || rt.Placement.WorkspaceGrantID == nil {
		return nil
	}
	ptype := strings.ToLower(strings.TrimSpace(rt.Placement.Type))
	if ptype != "" && ptype != "local" {
		return nil
	}
	cid := strings.TrimSpace(*rt.Placement.ComputerID)
	rtype := strings.ToLower(strings.TrimSpace(rt.Placement.RuntimeType))
	gid := strings.TrimSpace(*rt.Placement.WorkspaceGrantID)
	if cid == "" || gid == "" || !validLocalRuntimeType(rtype) {
		return nil
	}
	return &api.AgentRuntimeConfig{
		Model:           model,
		ReasoningEffort: rt.ReasoningEffort,
		Placement: &api.AgentRuntimePlacement{
			Type:             "local",
			ComputerID:       &cid,
			RuntimeType:      rtype,
			WorkspaceGrantID: &gid,
		},
	}
}

func runtimeForComputerID(computers []api.LocalComputer, computerID, preferredRuntime, preferredModel string) *api.AgentRuntimeConfig {
	targetID := strings.TrimSpace(computerID)
	if targetID == "" {
		return nil
	}
	for _, comp := range computers {
		if strings.TrimSpace(comp.ComputerID) == targetID {
			return runtimeFromSingleComputer(comp, preferredRuntime, preferredModel)
		}
	}
	return nil
}

func runtimeFromComputers(computers []api.LocalComputer, requireOnline bool, preferredModel string) *api.AgentRuntimeConfig {
	for _, comp := range computers {
		if requireOnline && !strings.EqualFold(strings.TrimSpace(comp.Status), "online") {
			continue
		}
		if cfg := runtimeFromSingleComputer(comp, "", preferredModel); cfg != nil {
			return cfg
		}
	}
	return nil
}

func runtimeFromSingleComputer(comp api.LocalComputer, preferredRuntime, preferredModel string) *api.AgentRuntimeConfig {
	cid := strings.TrimSpace(comp.ComputerID)
	if cid == "" {
		return nil
	}
	grantID := ""
	for _, g := range comp.WorkspaceGrants {
		if id := strings.TrimSpace(g.GrantID); id != "" {
			grantID = id
			break
		}
	}
	if grantID == "" {
		return nil
	}

	prefRT := strings.ToLower(strings.TrimSpace(preferredRuntime))
	prefModel := strings.TrimSpace(preferredModel)
	var chosen *api.LocalComputerRuntime
	for i := range comp.Runtimes {
		rt := &comp.Runtimes[i]
		rtype := strings.ToLower(strings.TrimSpace(rt.Type))
		if !validLocalRuntimeType(rtype) {
			continue
		}
		if prefRT != "" && rtype == prefRT {
			chosen = rt
			break
		}
		if strings.EqualFold(strings.TrimSpace(rt.Status), "ready") {
			if chosen == nil || !strings.EqualFold(strings.TrimSpace(chosen.Status), "ready") {
				chosen = rt
			}
			continue
		}
		if chosen == nil {
			chosen = rt
		}
	}
	if chosen == nil {
		if validLocalRuntimeType(prefRT) && prefModel != "" && len(prefModel) <= 120 {
			cidCopy, gidCopy := cid, grantID
			return &api.AgentRuntimeConfig{
				Model: prefModel,
				Placement: &api.AgentRuntimePlacement{
					Type:             "local",
					ComputerID:       &cidCopy,
					RuntimeType:      prefRT,
					WorkspaceGrantID: &gidCopy,
				},
			}
		}
		return nil
	}

	model := pickRuntimeModel(chosen.Models, prefModel)
	if model == "" {
		return nil
	}
	rtype := strings.ToLower(strings.TrimSpace(chosen.Type))
	cidCopy, gidCopy := cid, grantID
	return &api.AgentRuntimeConfig{
		Model: model,
		Placement: &api.AgentRuntimePlacement{
			Type:             "local",
			ComputerID:       &cidCopy,
			RuntimeType:      rtype,
			WorkspaceGrantID: &gidCopy,
		},
	}
}

func pickRuntimeModel(models []api.AgentModel, preferredModel string) string {
	pref := strings.TrimSpace(preferredModel)
	if pref != "" && len(pref) <= 120 {
		for _, m := range models {
			if strings.TrimSpace(m.ID) == pref {
				return pref
			}
		}
		return pref
	}
	for _, m := range models {
		id := strings.TrimSpace(m.ID)
		if m.IsDefault != nil && *m.IsDefault && id != "" && len(id) <= 120 {
			return id
		}
	}
	for _, m := range models {
		id := strings.TrimSpace(m.ID)
		if id != "" && len(id) <= 120 {
			return id
		}
	}
	return ""
}

func normalizeHandoffSourceKind(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "work_item_summary", "summary":
		return "work_item_summary"
	case "deliverable":
		return "deliverable"
	case "knowledge_note", "note":
		return "knowledge_note"
	case "memory_summary":
		return "memory_summary"
	case "helper_rule":
		return "helper_rule"
	default:
		return "custom"
	}
}

// filterGlobalRoutinesForActiveHelpers excludes routines belonging to archived
// Helpers from Global Routines views (matching TeamHub GET /v0/tenants/:id/routines),
// while per-room and archived-helper detail views remain intact.
func filterGlobalRoutinesForActiveHelpers(snap state.Snapshot, routines []api.Routine) []api.Routine {
	if len(routines) == 0 {
		return routines
	}
	archivedAgents := map[string]bool{}
	archivedRooms := map[string]bool{}
	for _, h := range snap.Helpers {
		if h.IsArchived() {
			if h.AgentID != "" {
				archivedAgents[h.AgentID] = true
			}
			if h.ID != "" {
				archivedAgents[h.ID] = true
			}
			if h.RoomID != "" {
				archivedRooms[h.RoomID] = true
			}
		}
	}
	for _, rm := range snap.Rooms {
		if rm.DirectPeerArchived != nil && *rm.DirectPeerArchived && rm.ID != "" {
			archivedRooms[rm.ID] = true
			if rm.DirectPeer != nil && rm.DirectPeer.ID != "" {
				archivedAgents[rm.DirectPeer.ID] = true
			}
		}
	}
	if len(archivedAgents) == 0 && len(archivedRooms) == 0 {
		return routines
	}
	out := make([]api.Routine, 0, len(routines))
	for _, rt := range routines {
		if archivedRooms[rt.RoomID] {
			continue
		}
		if rt.MentionActorID != nil && archivedAgents[strings.TrimSpace(*rt.MentionActorID)] {
			continue
		}
		out = append(out, rt)
	}
	return out
}

func findHelperInSnapshot(snap state.Snapshot, helperID string) (helpers.Helper, bool) {
	for _, h := range snap.Helpers {
		if h.ID == helperID || h.AgentID == helperID {
			return h, true
		}
	}
	return helpers.Helper{}, false
}

func helperMatchesQuery(h helpers.Helper, lowQuery string) bool {
	if strings.Contains(strings.ToLower(h.Name), lowQuery) ||
		strings.Contains(strings.ToLower(h.Description), lowQuery) ||
		strings.Contains(strings.ToLower(h.Rule), lowQuery) ||
		strings.Contains(strings.ToLower(h.LatestSummary), lowQuery) {
		return true
	}
	for _, g := range h.Goals {
		if strings.Contains(strings.ToLower(g.Title), lowQuery) ||
			strings.Contains(strings.ToLower(g.Summary), lowQuery) ||
			strings.Contains(strings.ToLower(g.DoneCriteria), lowQuery) {
			return true
		}
	}
	for _, src := range h.Sources {
		if strings.Contains(strings.ToLower(src.Title), lowQuery) ||
			strings.Contains(strings.ToLower(src.Content), lowQuery) ||
			strings.Contains(strings.ToLower(src.Citation), lowQuery) {
			return true
		}
	}
	return false
}

func buildHelperInstructions(kind helpers.Kind, description, rule, followUp string, reusedLessons []string) string {
	var parts []string
	switch kind {
	case helpers.KindOngoing:
		parts = append(parts, "Role: Ongoing helper.")
	case helpers.KindReference:
		parts = append(parts, "Role: On-demand reference helper. Cite saved materials and sources when answering.")
	default:
		parts = append(parts, "Role: Goal-focused helper.")
	}
	if d := strings.TrimSpace(description); d != "" {
		parts = append(parts, "Focus: "+d)
	}
	if r := strings.TrimSpace(rule); r != "" {
		parts = append(parts, "Guidance: "+r)
	}
	if f := strings.TrimSpace(followUp); f != "" {
		parts = append(parts, "Details: "+f)
	}
	if len(reusedLessons) > 0 {
		lines := make([]string, 0, len(reusedLessons))
		for _, l := range reusedLessons {
			if t := strings.TrimSpace(l); t != "" {
				lines = append(lines, "- "+t)
			}
		}
		if len(lines) > 0 {
			parts = append(parts, "Confirmed lessons from prior work:\n"+strings.Join(lines, "\n"))
		}
	}
	return strings.Join(parts, "\n\n")
}

func buildRoutineCadence(kind string, hour, minute int, weekdays []string, timezone string) api.RoutineCadence {
	k := strings.ToLower(strings.TrimSpace(kind))
	switch k {
	case "daily", "weekly", "every_n_hours", "every_n_minutes", "once":
	default:
		k = "daily"
	}
	tz := strings.TrimSpace(timezone)
	if tz == "" {
		tz = "UTC"
	}
	if hour < 0 || hour > 23 {
		hour = 9
	}
	if minute < 0 || minute > 59 {
		minute = 0
	}
	hVal := hour
	mVal := minute
	cad := api.RoutineCadence{
		Kind:     k,
		Timezone: tz,
		Hour:     &hVal,
		Minute:   &mVal,
	}
	if k == "weekly" {
		if len(weekdays) == 0 {
			cad.Weekdays = []string{"monday"}
		} else {
			cad.Weekdays = weekdays
		}
	}
	return cad
}

func uploadHelperNoteDocument(ctx context.Context, client *api.Client, tenantID, title, content, citation, idempotencyKey string) (api.Document, error) {
	filename := strings.TrimSpace(title)
	if filename == "" {
		filename = "Helper Note.md"
	}
	if !strings.HasSuffix(strings.ToLower(filename), ".md") {
		filename += ".md"
	}
	var body strings.Builder
	body.WriteString("# ")
	body.WriteString(strings.TrimSuffix(filename, ".md"))
	body.WriteString("\n\n")
	body.WriteString(content)
	if citation != "" {
		body.WriteString("\n\n---\nSource: ")
		body.WriteString(citation)
	}
	body.WriteString("\n")
	idem := strings.TrimSpace(idempotencyKey)
	if len(idem) < 8 {
		idem = newDocIdempotencyKey("hlpnote_")
	}
	return client.UploadTenantDocument(ctx, tenantID, filename, "md", "text/markdown", nil, []byte(body.String()), idem)
}
