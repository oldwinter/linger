package opscanvas

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sort"
	"strings"
)

func buildExportWorkflowTemplate(
	scope Scope,
	raw RawState,
	wires []HandoffWire,
	stored persistedWorkflowState,
) WorkflowTemplate {
	if stored.ActiveTemplate != nil && len(stored.ActiveTemplate.Steps) > 0 {
		tpl := *stored.ActiveTemplate
		tpl.Steps = append([]WorkflowStep(nil), stored.ActiveTemplate.Steps...)
		tpl.Handoffs = append([]WorkflowHandoff(nil), stored.ActiveTemplate.Handoffs...)
		// Overlay live wire settings (you_review, send_back_limit, max_hops, prompt)
		// onto matching workflow handoffs so edits made via wire PATCH reflect in export.
		wireByStepPair := make(map[string]HandoffWire, len(wires))
		for _, w := range wires {
			if w.SourceStepID != "" && w.TargetStepID != "" && (w.WorkflowTemplateID == "" || w.WorkflowTemplateID == tpl.ID) {
				wireByStepPair[w.SourceStepID+"\x00"+w.TargetStepID+"\x00"+string(w.Trigger)] = w
			}
		}
		if len(wireByStepPair) > 0 {
			stepIdxByID := make(map[string]int, len(tpl.Steps))
			origStepReview := make(map[string]bool, len(tpl.Steps))
			for i, st := range tpl.Steps {
				stepIdxByID[st.ID] = i
				origStepReview[st.ID] = st.YouReview
			}
			updatedHandoffs := make([]WorkflowHandoff, len(tpl.Handoffs))
			matchedWire := make([]bool, len(tpl.Handoffs))
			outgoingCount := make(map[string]int, len(tpl.Steps))
			hasUnreviewedOutgoing := make(map[string]bool, len(tpl.Steps))
			minSendBackByStep := make(map[string]int, len(tpl.Steps))
			for i, h := range tpl.Handoffs {
				key := h.From + "\x00" + h.To + "\x00" + string(h.Trigger)
				var effReview bool
				if w, ok := wireByStepPair[key]; ok {
					matchedWire[i] = true
					yr := w.YouReview
					sbl := clampSendBackLimit(w.SendBackLimit)
					h.YouReview = &yr
					h.SendBackLimit = &sbl
					h.MaxHops = clampHandoffHops(w.MaxHops)
					if w.HandoffPromptTemplate != "" {
						h.Prompt = w.HandoffPromptTemplate
					}
					if prev, exists := minSendBackByStep[h.From]; !exists || sbl < prev {
						minSendBackByStep[h.From] = sbl
					}
					effReview = w.YouReview
				} else {
					effReview = origStepReview[h.From] || (h.YouReview != nil && *h.YouReview)
				}
				outgoingCount[h.From]++
				if !effReview {
					hasUnreviewedOutgoing[h.From] = true
				}
				updatedHandoffs[i] = h
			}
			for i := range tpl.Steps {
				stepID := tpl.Steps[i].ID
				if sbl, ok := minSendBackByStep[stepID]; ok {
					tpl.Steps[i].SendBackLimit = sbl
				}
				// A step enforces you_review: true iff every outgoing handoff from that
				// step requires review; mixed outgoing wires preserve per-handoff gates
				// without contradicting review_gate_bypass_forbidden.
				if outgoingCount[stepID] > 0 {
					tpl.Steps[i].YouReview = !hasUnreviewedOutgoing[stepID]
				}
			}
			// Preserve review gate on any unmatched handoff that inherited you_review: true
			// from its source step if another outgoing wire downgraded the step to false.
			for i, h := range updatedHandoffs {
				if !matchedWire[i] && h.YouReview == nil && origStepReview[h.From] {
					if idx, ok := stepIdxByID[h.From]; ok && !tpl.Steps[idx].YouReview {
						tVal := true
						updatedHandoffs[i].YouReview = &tVal
					}
				}
			}
			tpl.Handoffs = updatedHandoffs
		}
		return sanitizeWorkflowForLiveExport(tpl)
	}

	// Synthesize a clean, valid everyday .linger-workflow.yaml from the caller's
	// current live owned handoff wires and visible rooms/agents/tasks.
	roomTitles := make(map[string]string, len(raw.Rooms))
	for _, rm := range raw.Rooms {
		mergeExportTitle(roomTitles, rm.ID, rm.Name)
	}
	agentTitles := make(map[string]string, len(raw.Agents))
	for _, ag := range raw.Agents {
		mergeExportTitle(agentTitles, ag.ActorID, ag.DisplayName)
	}
	taskTitles := make(map[string]string, len(raw.Tasks))
	for _, tk := range raw.Tasks {
		mergeExportTitle(taskTitles, tk.ID, tk.Title)
	}

	sortedWires := append([]HandoffWire(nil), wires...)
	sortHandoffWires(sortedWires)

	// Precompute collision-free step IDs and per-step outgoing wire aggregates so
	// step-level you_review and step IDs are deterministic and order-independent.
	var (
		starterEndpoints  []HandoffEndpoint
		stepIDByCanonical map[string]string
	)
	outgoingCount := make(map[string]int)
	hasUnreviewedOutgoing := make(map[string]bool)
	minSendBackByStep := make(map[string]int)
	handInByStep := make(map[string]WorkflowHandInKind)

	if len(sortedWires) > 0 {
		wireEndpoints := make([]HandoffEndpoint, 0, len(sortedWires)*2)
		for _, w := range sortedWires {
			wireEndpoints = append(wireEndpoints, w.Source, w.Target)
		}
		stepIDByCanonical = buildWorkflowEndpointStepIDs(wireEndpoints)
		for _, w := range sortedWires {
			fromID := stepIDByCanonical[w.Source.Normalize().CanonicalNodeID()]
			outgoingCount[fromID]++
			if !w.YouReview {
				hasUnreviewedOutgoing[fromID] = true
			}
			if w.SendBackLimit >= MinSendBackLimit && w.SendBackLimit <= MaxSendBackLimit {
				if prev, ok := minSendBackByStep[fromID]; !ok || w.SendBackLimit < prev {
					minSendBackByStep[fromID] = w.SendBackLimit
				}
			}
			if hi := WorkflowHandInKind(w.HandIn); ValidWorkflowHandInKind(hi) {
				if _, exists := handInByStep[fromID]; !exists {
					handInByStep[fromID] = hi
				}
			}
		}
	} else {
		starterEndpoints = selectDeterministicStarterEndpoints(raw.Rooms, raw.Agents, maxExportStarterSteps)
		stepIDByCanonical = buildWorkflowEndpointStepIDs(starterEndpoints)
	}

	stepMap := make(map[string]WorkflowStep, len(stepIDByCanonical))
	stepOrder := make([]string, 0, len(stepIDByCanonical))
	ensureStep := func(ep HandoffEndpoint, defaultYouReview bool, fallbackPrompt string) string {
		norm := ep.Normalize()
		canonical := norm.CanonicalNodeID()
		stepID := stepIDByCanonical[canonical]
		if stepID == "" {
			stepID = sanitizeWorkflowStepID(string(norm.Kind) + "_" + norm.ID)
		}
		if _, ok := stepMap[stepID]; ok {
			return stepID
		}
		var title, role string
		switch norm.Kind {
		case HandoffEndpointKindRoom:
			title = roomTitles[norm.ID]
			role = "collaborator"
		case HandoffEndpointKindAgent:
			title = agentTitles[norm.ID]
			role = "assistant"
		case HandoffEndpointKindTask:
			title = taskTitles[norm.ID]
			role = "owner"
		}
		if title == "" {
			kindLabel := "Workspace"
			if len(norm.Kind) > 0 {
				kindLabel = strings.ToUpper(string(norm.Kind[:1])) + string(norm.Kind[1:])
			}
			title = sanitizeExportWorkflowText(kindLabel+" "+norm.ID, false, MaxWorkflowNameRunes, "Workspace Step")
		}
		hi := WorkflowHandInNote
		if mapped, ok := handInByStep[stepID]; ok {
			hi = mapped
		}
		youReview := defaultYouReview
		if len(sortedWires) > 0 {
			youReview = outgoingCount[stepID] > 0 && !hasUnreviewedOutgoing[stepID]
		}
		sendBackLimit := DefaultSendBackLimit
		if sbl, ok := minSendBackByStep[stepID]; ok {
			sendBackLimit = sbl
		}
		prompt := sanitizeExportWorkflowText(fallbackPrompt, true, MaxHandoffPromptRunes, "")
		if prompt == "" {
			prompt = sanitizeExportWorkflowText(
				fmt.Sprintf("Complete work for %s and share the deliverable.", title),
				true,
				MaxHandoffPromptRunes,
				"Complete work and share the deliverable.",
			)
		}
		stepOrder = append(stepOrder, stepID)
		stepMap[stepID] = WorkflowStep{
			ID:            stepID,
			Name:          title,
			AgentRole:     role,
			AssigneeHint:  canonical,
			HandIn:        hi,
			YouReview:     youReview,
			SendBackLimit: clampSendBackLimit(sendBackLimit),
			Prompt:        prompt,
		}
		return stepID
	}

	handoffs := make([]WorkflowHandoff, 0, len(sortedWires))
	for _, w := range sortedWires {
		fromID := ensureStep(w.Source, false, w.HandoffPromptTemplate)
		toID := ensureStep(w.Target, false, w.HandoffPromptTemplate)
		yr := w.YouReview
		sbl := clampSendBackLimit(w.SendBackLimit)
		handoffs = append(handoffs, WorkflowHandoff{
			From:          fromID,
			To:            toID,
			Trigger:       w.Trigger,
			Prompt:        sanitizeExportWorkflowText(w.HandoffPromptTemplate, true, MaxHandoffPromptRunes, ""),
			YouReview:     &yr,
			SendBackLimit: &sbl,
			MaxHops:       clampHandoffHops(w.MaxHops),
		})
	}

	// If the caller has no wires yet, include visible rooms/agents (capped at 10)
	// or a single starter step so the exported YAML is always schema-valid.
	if len(stepOrder) == 0 {
		for _, ep := range starterEndpoints {
			ensureStep(ep, ep.Kind == HandoffEndpointKindRoom, "")
		}
		if len(stepOrder) == 0 {
			stepOrder = append(stepOrder, "draft_step")
			stepMap["draft_step"] = WorkflowStep{
				ID:            "draft_step",
				Name:          "Starter Collaboration Step",
				AgentRole:     "assistant",
				HandIn:        WorkflowHandInNote,
				YouReview:     true,
				SendBackLimit: DefaultSendBackLimit,
				Prompt:        "Prepare a concise summary note for owner review.",
			}
		}
	}

	steps := make([]WorkflowStep, 0, len(stepOrder))
	for _, id := range stepOrder {
		steps = append(steps, stepMap[id])
	}

	wfID := "canvas-workflow-" + sanitizeWorkflowStepID(scope.TenantID)
	if len(wfID) > MaxWorkflowIDLength {
		wfID = wfID[:MaxWorkflowIDLength]
	}

	return sanitizeWorkflowForLiveExport(WorkflowTemplate{
		SchemaVersion: WorkflowSchemaVersionV1,
		ID:            wfID,
		Name:          "Ops Canvas Collaboration Workflow",
		Description:   "Exported everyday collaboration workflow from Ops Canvas.",
		Steps:         steps,
		Handoffs:      handoffs,
	})
}

const (
	workflowStepIDHashHexLen = 12
	maxExportStarterSteps    = 10
)

func mergeExportTitle(titles map[string]string, rawID, rawName string) {
	id := strings.TrimSpace(rawID)
	if id == "" {
		return
	}
	sanitized := sanitizeExportWorkflowText(rawName, false, MaxWorkflowNameRunes, "")
	existing, exists := titles[id]
	if !exists || (existing == "" && sanitized != "") || (sanitized != "" && sanitized < existing) {
		titles[id] = sanitized
	}
}

func selectDeterministicStarterEndpoints(rooms []RoomRecord, agents []AgentRecord, limit int) []HandoffEndpoint {
	if limit <= 0 {
		return nil
	}
	collectSorted := func(kind HandoffEndpointKind, ids []string) []HandoffEndpoint {
		seen := make(map[string]struct{}, len(ids))
		eps := make([]HandoffEndpoint, 0, len(ids))
		for _, id := range ids {
			ep := (HandoffEndpoint{Kind: kind, ID: id}).Normalize()
			key := ep.CanonicalNodeID()
			if key == "" {
				continue
			}
			if _, dup := seen[key]; dup {
				continue
			}
			seen[key] = struct{}{}
			eps = append(eps, ep)
		}
		sort.Slice(eps, func(i, j int) bool {
			return eps[i].CanonicalNodeID() < eps[j].CanonicalNodeID()
		})
		return eps
	}

	roomIDs := make([]string, 0, len(rooms))
	for _, rm := range rooms {
		roomIDs = append(roomIDs, rm.ID)
	}
	selected := collectSorted(HandoffEndpointKindRoom, roomIDs)
	if len(selected) >= limit {
		return selected[:limit]
	}

	agentIDs := make([]string, 0, len(agents))
	for _, ag := range agents {
		agentIDs = append(agentIDs, ag.ActorID)
	}
	agentEps := collectSorted(HandoffEndpointKindAgent, agentIDs)
	remaining := limit - len(selected)
	if len(agentEps) > remaining {
		agentEps = agentEps[:remaining]
	}
	return append(selected, agentEps...)
}

func sanitizeWorkflowStepIDRaw(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := strings.TrimLeft(b.String(), "._-")
	if out == "" {
		return "step"
	}
	return out
}

func hashWorkflowStepID(sanitizedFull, hashInput string, salt int) string {
	payload := hashInput
	if salt > 0 {
		payload = fmt.Sprintf("%s\x00%d", hashInput, salt)
	}
	sum := sha256.Sum256([]byte(payload))
	suffix := hex.EncodeToString(sum[:])[:workflowStepIDHashHexLen]
	maxPrefix := MaxWorkflowStepIDLength - 1 - workflowStepIDHashHexLen
	prefix := sanitizedFull
	if len(prefix) > maxPrefix {
		prefix = prefix[:maxPrefix]
	}
	prefix = strings.TrimRight(prefix, "._-")
	if prefix == "" {
		prefix = "step"
	}
	return prefix + "_" + suffix
}

func sanitizeWorkflowStepID(raw string) string {
	full := sanitizeWorkflowStepIDRaw(raw)
	if len(full) <= MaxWorkflowStepIDLength {
		return full
	}
	return hashWorkflowStepID(full, raw, 0)
}

func buildWorkflowEndpointStepIDs(endpoints []HandoffEndpoint) map[string]string {
	byCanonical := make(map[string]HandoffEndpoint, len(endpoints))
	canonicals := make([]string, 0, len(endpoints))
	for _, ep := range endpoints {
		norm := ep.Normalize()
		key := norm.CanonicalNodeID()
		if key == "" {
			continue
		}
		if _, seen := byCanonical[key]; !seen {
			byCanonical[key] = norm
			canonicals = append(canonicals, key)
		}
	}
	sort.Strings(canonicals)

	fullByCanonical := make(map[string]string, len(canonicals))
	candidateByCanonical := make(map[string]string, len(canonicals))
	hashedByCanonical := make(map[string]bool, len(canonicals))
	saltByCanonical := make(map[string]int, len(canonicals))

	for _, key := range canonicals {
		norm := byCanonical[key]
		full := sanitizeWorkflowStepIDRaw(string(norm.Kind) + "_" + norm.ID)
		fullByCanonical[key] = full
		if len(full) <= MaxWorkflowStepIDLength {
			candidateByCanonical[key] = full
		} else {
			candidateByCanonical[key] = hashWorkflowStepID(full, key, 0)
			hashedByCanonical[key] = true
		}
	}

	// Deterministically disambiguate any sanitization or hash-prefix collisions
	// across distinct canonical endpoints without depending on wire iteration order.
	for {
		counts := make(map[string]int, len(canonicals))
		for _, key := range canonicals {
			counts[candidateByCanonical[key]]++
		}
		anyCollision := false
		for _, key := range canonicals {
			if counts[candidateByCanonical[key]] <= 1 {
				continue
			}
			anyCollision = true
			if !hashedByCanonical[key] {
				hashedByCanonical[key] = true
				saltByCanonical[key] = 0
			} else {
				saltByCanonical[key]++
			}
			candidateByCanonical[key] = hashWorkflowStepID(fullByCanonical[key], key, saltByCanonical[key])
		}
		if !anyCollision {
			break
		}
	}

	return candidateByCanonical
}

func sanitizeWorkflowForLiveExport(tpl WorkflowTemplate) WorkflowTemplate {
	tpl.Name = sanitizeExportWorkflowText(tpl.Name, false, MaxWorkflowNameRunes, "Ops Canvas Collaboration Workflow")
	tpl.Description = sanitizeExportWorkflowText(tpl.Description, false, MaxWorkflowDescRunes, "")
	steps := make([]WorkflowStep, len(tpl.Steps))
	for i, s := range tpl.Steps {
		s.Name = sanitizeExportWorkflowText(s.Name, false, MaxWorkflowNameRunes, "Workspace Step")
		s.Description = sanitizeExportWorkflowText(s.Description, false, MaxWorkflowDescRunes, "")
		s.AgentRole = sanitizeExportWorkflowText(s.AgentRole, false, MaxWorkflowRoleRunes, "")
		s.Prompt = sanitizeExportWorkflowText(s.Prompt, true, MaxHandoffPromptRunes, "Complete work and share the deliverable.")
		if len(s.Outcomes) > 0 {
			seen := make(map[string]struct{}, len(s.Outcomes))
			sanitizedOutcomes := make([]string, 0, len(s.Outcomes))
			for _, outcome := range s.Outcomes {
				norm := sanitizeExportWorkflowText(outcome, false, MaxWorkflowOutcomeRunes, "")
				if norm == "" {
					continue
				}
				if _, dup := seen[norm]; dup {
					continue
				}
				seen[norm] = struct{}{}
				sanitizedOutcomes = append(sanitizedOutcomes, norm)
			}
			sort.Strings(sanitizedOutcomes)
			s.Outcomes = sanitizedOutcomes
		}
		steps[i] = s
	}
	handoffs := make([]WorkflowHandoff, len(tpl.Handoffs))
	for i, h := range tpl.Handoffs {
		h.Prompt = sanitizeExportWorkflowText(h.Prompt, true, MaxHandoffPromptRunes, "")
		h.WhenOutcome = sanitizeExportWorkflowText(h.WhenOutcome, false, MaxWorkflowOutcomeRunes, "")
		handoffs[i] = h
	}
	tpl.Steps = steps
	tpl.Handoffs = handoffs
	return sanitizeWorkflowForExport(tpl)
}

func sanitizeExportWorkflowText(input string, multiline bool, maxRunes int, fallback string) string {
	var cleaned string
	if multiline {
		cleaned = SanitizeExportMultiline(input, 0)
	} else {
		cleaned = SanitizeExportSingleLine(input, 0)
	}
	if cleaned != "" {
		cleaned = replaceForbiddenEngineeringTerms(cleaned, everydayReplacementForForbiddenTerm)
		if multiline {
			cleaned = SanitizeMultiline(cleaned, maxRunes)
		} else {
			cleaned = SanitizeSingleLine(cleaned, maxRunes)
		}
		// Truncation at maxRunes can expose a forbidden prefix (for example,
		// "report" truncated to "repo..."). Replace any post-truncation match
		// with a 3-char everyday token ("ops"), which never increases rune length.
		if findForbiddenEngineeringTerm(cleaned) != "" {
			cleaned = replaceForbiddenEngineeringTerms(cleaned, func(matched string) string {
				return matchASCIIWordCase(matched, "ops")
			})
			if multiline {
				cleaned = SanitizeMultiline(cleaned, maxRunes)
			} else {
				cleaned = SanitizeSingleLine(cleaned, maxRunes)
			}
		}
	}
	if cleaned == "" || findForbiddenEngineeringTerm(cleaned) != "" {
		return fallback
	}
	return cleaned
}

func replaceForbiddenEngineeringTerms(input string, replace func(matched string) string) string {
	if input == "" || findForbiddenEngineeringTerm(input) == "" {
		return input
	}
	var b strings.Builder
	b.Grow(len(input))
	pos := 0
	for pos < len(input) {
		rem := input[pos:]
		loc := forbiddenWorkflowContentPattern.FindStringSubmatchIndex(rem)
		if len(loc) < 4 || loc[2] < 0 || loc[3] <= loc[2] {
			b.WriteString(rem)
			break
		}
		b.WriteString(rem[:loc[2]])
		b.WriteString(replace(rem[loc[2]:loc[3]]))
		pos += loc[3]
	}
	return b.String()
}

func everydayReplacementForForbiddenTerm(matched string) string {
	lower := strings.ToLower(strings.TrimSpace(matched))
	var base string
	switch {
	case lower == "branch":
		base = "division"
	case lower == "branches":
		base = "divisions"
	case lower == "repo" || lower == "repository":
		base = "archive"
	case lower == "repos" || lower == "repositories":
		base = "archives"
	case lower == "worktree":
		base = "workspace"
	case lower == "worktrees":
		base = "workspaces"
	case lower == "git":
		base = "version"
	case lower == "ssh":
		base = "remote"
	case lower == "kubectl" || lower == "terraform" || lower == "dockerfile":
		base = "service"
	case strings.HasPrefix(lower, "code") || strings.HasPrefix(lower, "allowlist"):
		base = "resource"
	default:
		base = "operation"
	}
	return matchASCIIWordCase(matched, base)
}

func matchASCIIWordCase(sample, replacement string) string {
	if sample == "" || replacement == "" {
		return replacement
	}
	hasUpper := false
	hasLower := false
	for i := 0; i < len(sample); i++ {
		c := sample[i]
		if c >= 'A' && c <= 'Z' {
			hasUpper = true
		} else if c >= 'a' && c <= 'z' {
			hasLower = true
		}
	}
	if hasUpper && !hasLower {
		return strings.ToUpper(replacement)
	}
	if sample[0] >= 'A' && sample[0] <= 'Z' {
		return strings.ToUpper(replacement[:1]) + replacement[1:]
	}
	return replacement
}
