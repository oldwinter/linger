package opscanvas

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"regexp"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

var (
	workflowIDPattern     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]*$`)
	workflowStepIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)
)

var allowedWorkflowRootKeys = map[string]struct{}{
	"schema_version": {},
	"id":             {},
	"name":           {},
	"description":    {},
	"steps":          {},
	"handoffs":       {},
}

var allowedWorkflowStepKeys = map[string]struct{}{
	"id":              {},
	"name":            {},
	"description":     {},
	"agent_role":      {},
	"assignee_hint":   {},
	"hand_in":         {},
	"you_review":      {},
	"send_back_limit": {},
	"outcomes":        {},
	"prompt":          {},
	"tools":           {},
	"permissions":     {},
}

var allowedWorkflowHandoffKeys = map[string]struct{}{
	"from":            {},
	"to":              {},
	"trigger":         {},
	"prompt":          {},
	"you_review":      {},
	"send_back_limit": {},
	"max_hops":        {},
	"when_outcome":    {},
}

type rawWorkflowStep struct {
	ID            string   `yaml:"id"`
	Name          string   `yaml:"name"`
	Description   string   `yaml:"description"`
	AgentRole     string   `yaml:"agent_role"`
	AssigneeHint  string   `yaml:"assignee_hint"`
	HandIn        string   `yaml:"hand_in"`
	YouReview     *bool    `yaml:"you_review"`
	SendBackLimit *int     `yaml:"send_back_limit"`
	Outcomes      []string `yaml:"outcomes"`
	Prompt        string   `yaml:"prompt"`
	Tools         []string `yaml:"tools"`
	Permissions   []string `yaml:"permissions"`
}

type rawWorkflowHandoff struct {
	From          string `yaml:"from"`
	To            string `yaml:"to"`
	Trigger       string `yaml:"trigger"`
	Prompt        string `yaml:"prompt"`
	YouReview     *bool  `yaml:"you_review"`
	SendBackLimit *int   `yaml:"send_back_limit"`
	MaxHops       *int   `yaml:"max_hops"`
	WhenOutcome   string `yaml:"when_outcome"`
}

type rawWorkflowDocument struct {
	SchemaVersion string               `yaml:"schema_version"`
	ID            string               `yaml:"id"`
	Name          string               `yaml:"name"`
	Description   string               `yaml:"description"`
	Steps         []rawWorkflowStep    `yaml:"steps"`
	Handoffs      []rawWorkflowHandoff `yaml:"handoffs"`
}

// ParseWorkflowYAML strictly parses and validates a .linger-workflow.yaml
// document fail-closed. It enforces the 256 KiB byte cap, rejects YAML
// anchors/aliases/merge keys/bombs/multiple documents/duplicate keys/unknown
// fields, rejects developer/infrastructure vocabulary, validates everyday
// collaboration fields and allowlists, rejects directed cycles, and enforces
// maximum directed chain depth <= 5 hops.
func ParseWorkflowYAML(raw string) (WorkflowTemplate, error) {
	if len(raw) > MaxWorkflowYAMLBytes {
		return WorkflowTemplate{}, ErrWorkflowPayloadTooLarge
	}
	if !utf8.ValidString(raw) {
		return WorkflowTemplate{}, &WorkflowValidationError{Issues: []WorkflowValidationIssue{{
			Field:   "yaml",
			Code:    "invalid_utf8",
			Message: "workflow YAML must be valid UTF-8",
		}}}
	}
	for _, r := range raw {
		if r == 0 || (unicode.IsControl(r) && r != '\n' && r != '\r' && r != '\t') {
			return WorkflowTemplate{}, &WorkflowValidationError{Issues: []WorkflowValidationIssue{{
				Field:   "yaml",
				Code:    "illegal_control_character",
				Message: "workflow YAML contains illegal control characters",
			}}}
		}
	}
	if strings.TrimSpace(raw) == "" {
		return WorkflowTemplate{}, &WorkflowValidationError{Issues: []WorkflowValidationIssue{{
			Field:   "yaml",
			Code:    "empty_document",
			Message: "workflow YAML must not be empty",
		}}}
	}

	dec := yaml.NewDecoder(strings.NewReader(raw))
	var rootDoc yaml.Node
	if err := dec.Decode(&rootDoc); err != nil {
		return WorkflowTemplate{}, &WorkflowValidationError{Issues: []WorkflowValidationIssue{{
			Field:   "yaml",
			Code:    "yaml_syntax_error",
			Message: SanitizeSingleLine(fmt.Sprintf("invalid YAML syntax: %v", err), 200),
		}}}
	}
	// Reject trailing second YAML documents fail-closed.
	var extraDoc yaml.Node
	if err := dec.Decode(&extraDoc); !errors.Is(err, io.EOF) {
		return WorkflowTemplate{}, &WorkflowValidationError{Issues: []WorkflowValidationIssue{{
			Field:   "yaml",
			Code:    "multiple_documents",
			Message: "workflow YAML must contain exactly one document",
		}}}
	}

	// Inspect the raw YAML AST before decoding to reject anchors, aliases, merge
	// keys, deeply nested bombs, excessive node counts, duplicate keys, and
	// unknown/forbidden keys.
	var astIssues []WorkflowValidationIssue
	nodeCount := 0
	inspectWorkflowYAMLNode(&rootDoc, 0, &nodeCount, "yaml", &astIssues)
	if len(astIssues) > 0 {
		return WorkflowTemplate{}, &WorkflowValidationError{Issues: astIssues}
	}

	if rootDoc.Kind != yaml.DocumentNode || len(rootDoc.Content) != 1 || rootDoc.Content[0].Kind != yaml.MappingNode {
		return WorkflowTemplate{}, &WorkflowValidationError{Issues: []WorkflowValidationIssue{{
			Field:   "yaml",
			Code:    "root_not_mapping",
			Message: "workflow YAML root must be a mapping object",
		}}}
	}
	validateWorkflowASTSchema(rootDoc.Content[0], &astIssues)
	if len(astIssues) > 0 {
		return WorkflowTemplate{}, &WorkflowValidationError{Issues: astIssues}
	}

	// Decode strictly with KnownFields(true) into typed raw structs.
	var parsed rawWorkflowDocument
	strictDec := yaml.NewDecoder(strings.NewReader(raw))
	strictDec.KnownFields(true)
	if err := strictDec.Decode(&parsed); err != nil {
		return WorkflowTemplate{}, &WorkflowValidationError{Issues: []WorkflowValidationIssue{{
			Field:   "yaml",
			Code:    "schema_decode_error",
			Message: SanitizeSingleLine(fmt.Sprintf("workflow YAML violates schema: %v", err), 200),
		}}}
	}

	return validateAndNormalizeWorkflow(parsed)
}

func inspectWorkflowYAMLNode(node *yaml.Node, depth int, nodeCount *int, path string, issues *[]WorkflowValidationIssue) {
	if node == nil || len(*issues) >= 20 {
		return
	}
	*nodeCount++
	if *nodeCount > MaxWorkflowYAMLNodes {
		*issues = append(*issues, WorkflowValidationIssue{
			Field:   path,
			Code:    "yaml_node_limit_exceeded",
			Message: fmt.Sprintf("workflow YAML exceeds maximum allowed node count (%d)", MaxWorkflowYAMLNodes),
		})
		return
	}
	if depth > MaxWorkflowYAMLDepth {
		*issues = append(*issues, WorkflowValidationIssue{
			Field:   path,
			Code:    "yaml_depth_exceeded",
			Message: fmt.Sprintf("workflow YAML exceeds maximum allowed nesting depth (%d)", MaxWorkflowYAMLDepth),
		})
		return
	}
	if node.Anchor != "" {
		*issues = append(*issues, WorkflowValidationIssue{
			Field:   path,
			Code:    "yaml_anchor_forbidden",
			Message: "YAML anchors are not permitted in workflow templates",
		})
		return
	}
	if node.Kind == yaml.AliasNode {
		*issues = append(*issues, WorkflowValidationIssue{
			Field:   path,
			Code:    "yaml_alias_forbidden",
			Message: "YAML aliases are not permitted in workflow templates",
		})
		return
	}
	if node.Kind == yaml.MappingNode {
		seenKeys := make(map[string]struct{}, len(node.Content)/2)
		for i := 0; i+1 < len(node.Content); i += 2 {
			k := node.Content[i]
			v := node.Content[i+1]
			if k.Value == "<<" || k.Tag == "!!merge" {
				*issues = append(*issues, WorkflowValidationIssue{
					Field:   path,
					Code:    "yaml_merge_forbidden",
					Message: "YAML merge keys (<<) are not permitted in workflow templates",
				})
				continue
			}
			if k.Kind != yaml.ScalarNode || (k.Tag != "" && k.Tag != "!!str") {
				*issues = append(*issues, WorkflowValidationIssue{
					Field:   path,
					Code:    "non_string_key",
					Message: "mapping keys must be plain strings",
				})
				continue
			}
			if _, dup := seenKeys[k.Value]; dup {
				*issues = append(*issues, WorkflowValidationIssue{
					Field:   path + "." + k.Value,
					Code:    "duplicate_key",
					Message: fmt.Sprintf("duplicate YAML key %q", k.Value),
				})
				continue
			}
			seenKeys[k.Value] = struct{}{}
			inspectWorkflowYAMLNode(k, depth+1, nodeCount, path+"."+k.Value, issues)
			inspectWorkflowYAMLNode(v, depth+1, nodeCount, path+"."+k.Value, issues)
		}
		return
	}
	for idx, child := range node.Content {
		childPath := path
		if node.Kind == yaml.SequenceNode {
			childPath = fmt.Sprintf("%s[%d]", path, idx)
		}
		inspectWorkflowYAMLNode(child, depth+1, nodeCount, childPath, issues)
	}
}

func validateWorkflowASTSchema(rootMap *yaml.Node, issues *[]WorkflowValidationIssue) {
	checkKeys := func(m *yaml.Node, allowed map[string]struct{}, prefix string) {
		if m == nil || m.Kind != yaml.MappingNode {
			return
		}
		for i := 0; i+1 < len(m.Content); i += 2 {
			key := m.Content[i].Value
			if _, ok := allowed[key]; !ok {
				code := "unknown_field"
				msg := fmt.Sprintf("unknown field %q is not allowed in workflow template", key)
				if isForbiddenDevVocabulary(key) {
					code = "forbidden_vocabulary"
					msg = fmt.Sprintf("field %q is forbidden; workflow templates use everyday collaboration vocabulary only", key)
				}
				*issues = append(*issues, WorkflowValidationIssue{
					Field:   prefix + key,
					Code:    code,
					Message: msg,
				})
			}
		}
	}

	checkKeys(rootMap, allowedWorkflowRootKeys, "")
	for i := 0; i+1 < len(rootMap.Content); i += 2 {
		key := rootMap.Content[i].Value
		val := rootMap.Content[i+1]
		switch key {
		case "steps":
			if val.Kind != yaml.SequenceNode {
				*issues = append(*issues, WorkflowValidationIssue{
					Field:   "steps",
					Code:    "invalid_type",
					Message: "steps must be a YAML list",
				})
				continue
			}
			for idx, item := range val.Content {
				prefix := fmt.Sprintf("steps[%d].", idx)
				if item.Kind != yaml.MappingNode {
					*issues = append(*issues, WorkflowValidationIssue{
						Field:   fmt.Sprintf("steps[%d]", idx),
						Code:    "invalid_type",
						Message: "each step must be a mapping object",
					})
					continue
				}
				checkKeys(item, allowedWorkflowStepKeys, prefix)
			}
		case "handoffs":
			if val.Kind == yaml.ScalarNode && val.Tag == "!!null" {
				continue
			}
			if val.Kind != yaml.SequenceNode {
				*issues = append(*issues, WorkflowValidationIssue{
					Field:   "handoffs",
					Code:    "invalid_type",
					Message: "handoffs must be a YAML list",
				})
				continue
			}
			for idx, item := range val.Content {
				prefix := fmt.Sprintf("handoffs[%d].", idx)
				if item.Kind != yaml.MappingNode {
					*issues = append(*issues, WorkflowValidationIssue{
						Field:   fmt.Sprintf("handoffs[%d]", idx),
						Code:    "invalid_type",
						Message: "each handoff must be a mapping object",
					})
					continue
				}
				checkKeys(item, allowedWorkflowHandoffKeys, prefix)
			}
		}
	}
}

func validateAndNormalizeWorkflow(raw rawWorkflowDocument) (WorkflowTemplate, error) {
	var issues []WorkflowValidationIssue
	addIssue := func(field, code, msg string) {
		if len(issues) < 30 {
			issues = append(issues, WorkflowValidationIssue{
				Field:   field,
				Code:    code,
				Message: msg,
			})
		}
	}

	schemaVer := strings.TrimSpace(raw.SchemaVersion)
	switch schemaVer {
	case "1", "1.0":
		schemaVer = WorkflowSchemaVersionV1
	case "":
		addIssue("schema_version", "required", "schema_version is required (expected \"1\")")
	default:
		addIssue("schema_version", "unsupported_version", fmt.Sprintf("unsupported schema_version %q (expected \"1\")", schemaVer))
	}

	id := strings.TrimSpace(raw.ID)
	if id == "" || len(id) > MaxWorkflowIDLength || !workflowIDPattern.MatchString(id) {
		addIssue("id", "invalid_id", fmt.Sprintf("id must match ^[A-Za-z0-9][A-Za-z0-9._:-]*$ (max %d chars)", MaxWorkflowIDLength))
	}

	name := SanitizeSingleLine(raw.Name, MaxWorkflowNameRunes)
	if name == "" {
		addIssue("name", "required", "name is required")
	} else if term := findForbiddenEngineeringTerm(raw.Name); term != "" {
		addIssue("name", "forbidden_vocabulary", fmt.Sprintf("name contains forbidden engineering term %q; workflow templates use everyday collaboration vocabulary only", term))
	}
	if utf8.RuneCountInString(strings.TrimSpace(raw.Name)) > MaxWorkflowNameRunes {
		addIssue("name", "too_long", fmt.Sprintf("name exceeds %d characters", MaxWorkflowNameRunes))
	}

	desc := SanitizeSingleLine(raw.Description, MaxWorkflowDescRunes)
	if term := findForbiddenEngineeringTerm(raw.Description); term != "" {
		addIssue("description", "forbidden_vocabulary", fmt.Sprintf("description contains forbidden engineering term %q; workflow templates use everyday collaboration vocabulary only", term))
	}
	if utf8.RuneCountInString(strings.TrimSpace(raw.Description)) > MaxWorkflowDescRunes {
		addIssue("description", "too_long", fmt.Sprintf("description exceeds %d characters", MaxWorkflowDescRunes))
	}

	if len(raw.Steps) == 0 {
		addIssue("steps", "required", "at least one workflow step is required")
	} else if len(raw.Steps) > MaxWorkflowSteps {
		addIssue("steps", "limit_exceeded", fmt.Sprintf("steps count %d exceeds maximum %d", len(raw.Steps), MaxWorkflowSteps))
	}
	if len(raw.Handoffs) > MaxWorkflowHandoffs {
		addIssue("handoffs", "limit_exceeded", fmt.Sprintf("handoffs count %d exceeds maximum %d", len(raw.Handoffs), MaxWorkflowHandoffs))
	}

	steps := make([]WorkflowStep, 0, len(raw.Steps))
	stepByID := make(map[string]WorkflowStep, len(raw.Steps))
	for i, s := range raw.Steps {
		prefix := fmt.Sprintf("steps[%d]", i)
		sid := strings.TrimSpace(s.ID)
		if sid == "" || len(sid) > MaxWorkflowStepIDLength || !workflowStepIDPattern.MatchString(sid) {
			addIssue(prefix+".id", "invalid_step_id", fmt.Sprintf("step id must match ^[A-Za-z0-9][A-Za-z0-9._-]*$ (max %d chars)", MaxWorkflowStepIDLength))
		} else if _, dup := stepByID[sid]; dup {
			addIssue(prefix+".id", "duplicate_step_id", fmt.Sprintf("duplicate step id %q", sid))
		}

		sname := SanitizeSingleLine(s.Name, MaxWorkflowNameRunes)
		if sname == "" {
			addIssue(prefix+".name", "required", "step name is required")
		} else {
			if utf8.RuneCountInString(strings.TrimSpace(s.Name)) > MaxWorkflowNameRunes {
				addIssue(prefix+".name", "too_long", fmt.Sprintf("step name exceeds %d characters", MaxWorkflowNameRunes))
			}
			if term := findForbiddenEngineeringTerm(s.Name); term != "" {
				addIssue(prefix+".name", "forbidden_vocabulary", fmt.Sprintf("step name contains forbidden engineering term %q; workflow templates use everyday collaboration vocabulary only", term))
			}
		}

		sdesc := SanitizeSingleLine(s.Description, MaxWorkflowDescRunes)
		if utf8.RuneCountInString(strings.TrimSpace(s.Description)) > MaxWorkflowDescRunes {
			addIssue(prefix+".description", "too_long", fmt.Sprintf("step description exceeds %d characters", MaxWorkflowDescRunes))
		}
		if term := findForbiddenEngineeringTerm(s.Description); term != "" {
			addIssue(prefix+".description", "forbidden_vocabulary", fmt.Sprintf("step description contains forbidden engineering term %q; workflow templates use everyday collaboration vocabulary only", term))
		}

		role := SanitizeSingleLine(s.AgentRole, MaxWorkflowRoleRunes)
		if utf8.RuneCountInString(strings.TrimSpace(s.AgentRole)) > MaxWorkflowRoleRunes {
			addIssue(prefix+".agent_role", "too_long", fmt.Sprintf("agent_role exceeds %d characters", MaxWorkflowRoleRunes))
		}
		if term := findForbiddenEngineeringTerm(s.AgentRole); term != "" {
			addIssue(prefix+".agent_role", "forbidden_vocabulary", fmt.Sprintf("agent_role contains forbidden engineering term %q; workflow templates use everyday collaboration vocabulary only", term))
		}

		hint := SanitizeSingleLine(s.AssigneeHint, MaxWorkflowHintRunes)
		if utf8.RuneCountInString(strings.TrimSpace(s.AssigneeHint)) > MaxWorkflowHintRunes {
			addIssue(prefix+".assignee_hint", "too_long", fmt.Sprintf("assignee_hint exceeds %d characters", MaxWorkflowHintRunes))
		}

		handIn := WorkflowHandInKind(strings.ToLower(strings.TrimSpace(s.HandIn)))
		if !ValidWorkflowHandInKind(handIn) {
			addIssue(prefix+".hand_in", "invalid_hand_in", "hand_in must be one of: document, note, outcome")
		}

		youReview := false
		if s.YouReview != nil {
			youReview = *s.YouReview
		}

		sendBackLimit := DefaultSendBackLimit
		if s.SendBackLimit != nil {
			if *s.SendBackLimit < MinSendBackLimit || *s.SendBackLimit > MaxSendBackLimit {
				addIssue(prefix+".send_back_limit", "out_of_range", fmt.Sprintf("send_back_limit must be between %d and %d", MinSendBackLimit, MaxSendBackLimit))
			} else {
				sendBackLimit = *s.SendBackLimit
			}
		}

		promptTrimmed := strings.TrimSpace(strings.ReplaceAll(s.Prompt, "\r\n", "\n"))
		if promptTrimmed == "" {
			addIssue(prefix+".prompt", "required", "step prompt is required")
		} else {
			if utf8.RuneCountInString(promptTrimmed) > MaxHandoffPromptRunes {
				addIssue(prefix+".prompt", "too_long", fmt.Sprintf("step prompt exceeds %d characters", MaxHandoffPromptRunes))
			}
			if term := findForbiddenEngineeringTerm(promptTrimmed); term != "" {
				addIssue(prefix+".prompt", "forbidden_vocabulary", fmt.Sprintf("step prompt contains forbidden engineering term %q; workflow templates use everyday collaboration vocabulary only", term))
			}
		}
		prompt := SanitizeMultiline(promptTrimmed, MaxHandoffPromptRunes)

		outcomes := normalizeUniqueWorkflowStrings(s.Outcomes, MaxWorkflowOutcomesPerStep, MaxWorkflowOutcomeRunes, prefix+".outcomes", addIssue)
		tools := validateWorkflowAllowlist(s.Tools, allowedWorkflowTools, MaxWorkflowToolsPerStep, prefix+".tools", "tool", addIssue)
		perms := validateWorkflowAllowlist(s.Permissions, allowedWorkflowPermissions, MaxWorkflowPermsPerStep, prefix+".permissions", "permission", addIssue)

		step := WorkflowStep{
			ID:            sid,
			Name:          sname,
			Description:   sdesc,
			AgentRole:     role,
			AssigneeHint:  hint,
			HandIn:        handIn,
			YouReview:     youReview,
			SendBackLimit: sendBackLimit,
			Outcomes:      outcomes,
			Prompt:        prompt,
			Tools:         tools,
			Permissions:   perms,
		}
		steps = append(steps, step)
		if sid != "" {
			stepByID[sid] = step
		}
	}

	handoffs := make([]WorkflowHandoff, 0, len(raw.Handoffs))
	seenHandoffKeys := make(map[string]struct{}, len(raw.Handoffs))
	adj := make(map[string][]string, len(raw.Steps))

	for i, h := range raw.Handoffs {
		prefix := fmt.Sprintf("handoffs[%d]", i)
		from := strings.TrimSpace(h.From)
		to := strings.TrimSpace(h.To)
		fromStep, hasFrom := stepByID[from]
		if from == "" || !hasFrom {
			addIssue(prefix+".from", "unknown_step", fmt.Sprintf("handoff source step %q does not exist", from))
		}
		if to == "" {
			addIssue(prefix+".to", "unknown_step", "handoff target step is required")
		} else if _, hasTo := stepByID[to]; !hasTo {
			addIssue(prefix+".to", "unknown_step", fmt.Sprintf("handoff target step %q does not exist", to))
		}
		if from != "" && to != "" && from == to {
			addIssue(prefix+".to", "self_loop", fmt.Sprintf("handoff self-loop on step %q is forbidden", from))
		}

		trigger := HandoffTrigger(strings.ToLower(strings.TrimSpace(h.Trigger)))
		if trigger == "" {
			trigger = HandoffTriggerOnComplete
		}
		if !ValidHandoffTrigger(trigger) {
			addIssue(prefix+".trigger", "invalid_trigger", "trigger must be on_complete or on_approval")
		}

		var hPrompt string
		if strings.TrimSpace(h.Prompt) != "" {
			trimmed := strings.TrimSpace(strings.ReplaceAll(h.Prompt, "\r\n", "\n"))
			if utf8.RuneCountInString(trimmed) > MaxHandoffPromptRunes {
				addIssue(prefix+".prompt", "too_long", fmt.Sprintf("handoff prompt exceeds %d characters", MaxHandoffPromptRunes))
			} else {
				hPrompt = SanitizeMultiline(trimmed, MaxHandoffPromptRunes)
			}
			if term := findForbiddenEngineeringTerm(trimmed); term != "" {
				addIssue(prefix+".prompt", "forbidden_vocabulary", fmt.Sprintf("handoff prompt contains forbidden engineering term %q; workflow templates use everyday collaboration vocabulary only", term))
			}
		}

		var youReviewPtr *bool
		if h.YouReview != nil {
			v := *h.YouReview
			if hasFrom && fromStep.YouReview && !v {
				addIssue(prefix+".you_review", "review_gate_bypass_forbidden", fmt.Sprintf("handoff from %q cannot set you_review: false when source step enforces you_review: true", from))
			}
			youReviewPtr = &v
		}

		var sendBackPtr *int
		if h.SendBackLimit != nil {
			if *h.SendBackLimit < MinSendBackLimit || *h.SendBackLimit > MaxSendBackLimit {
				addIssue(prefix+".send_back_limit", "out_of_range", fmt.Sprintf("send_back_limit must be between %d and %d", MinSendBackLimit, MaxSendBackLimit))
			} else {
				v := *h.SendBackLimit
				sendBackPtr = &v
			}
		}

		maxHops := DefaultHandoffHops
		if h.MaxHops != nil {
			if *h.MaxHops < MinHandoffHops || *h.MaxHops > MaxHandoffHops {
				addIssue(prefix+".max_hops", "out_of_range", fmt.Sprintf("max_hops must be between %d and %d", MinHandoffHops, MaxHandoffHops))
			} else {
				maxHops = *h.MaxHops
			}
		}

		whenOutcome := SanitizeSingleLine(h.WhenOutcome, MaxWorkflowOutcomeRunes)
		if term := findForbiddenEngineeringTerm(h.WhenOutcome); term != "" {
			addIssue(prefix+".when_outcome", "forbidden_vocabulary", fmt.Sprintf("when_outcome contains forbidden engineering term %q; workflow templates use everyday collaboration vocabulary only", term))
		}
		if whenOutcome != "" && hasFrom && len(fromStep.Outcomes) > 0 && !containsString(fromStep.Outcomes, whenOutcome) {
			addIssue(prefix+".when_outcome", "unknown_outcome", fmt.Sprintf("when_outcome %q is not declared in step %q outcomes", whenOutcome, from))
		}

		if from != "" && to != "" && trigger != "" {
			key := from + "\x00" + to + "\x00" + string(trigger)
			if _, dup := seenHandoffKeys[key]; dup {
				addIssue(prefix, "duplicate_handoff", fmt.Sprintf("duplicate handoff from %q to %q on %s", from, to, trigger))
			} else {
				seenHandoffKeys[key] = struct{}{}
				if from != to {
					adj[from] = appendUnique(adj[from], to)
				}
			}
		}

		handoffs = append(handoffs, WorkflowHandoff{
			From:          from,
			To:            to,
			Trigger:       trigger,
			Prompt:        hPrompt,
			YouReview:     youReviewPtr,
			SendBackLimit: sendBackPtr,
			MaxHops:       maxHops,
			WhenOutcome:   whenOutcome,
		})
	}

	// Enforce DAG acyclicity and max chain depth <= MaxHandoffHops (5).
	if len(handoffs) > 0 && len(issues) == 0 {
		if cyclePath := findWorkflowCycle(steps, adj); len(cyclePath) > 0 {
			addIssue("handoffs", "workflow_cycle", fmt.Sprintf("workflow handoffs contain a directed cycle: %s", strings.Join(cyclePath, " -> ")))
		} else if maxDepth := longestWorkflowDAGPath(steps, adj); maxDepth > MaxHandoffHops {
			addIssue("handoffs", "max_hops_exceeded", fmt.Sprintf("workflow handoff chain depth (%d hops) exceeds hard limit of %d hops", maxDepth, MaxHandoffHops))
		}
	}

	if len(issues) > 0 {
		return WorkflowTemplate{}, &WorkflowValidationError{Issues: issues}
	}

	return WorkflowTemplate{
		SchemaVersion: schemaVer,
		ID:            id,
		Name:          name,
		Description:   desc,
		Steps:         steps,
		Handoffs:      handoffs,
	}, nil
}

func normalizeUniqueWorkflowStrings(
	raw []string,
	maxItems, maxRunes int,
	field string,
	addIssue func(field, code, msg string),
) []string {
	if len(raw) == 0 {
		return nil
	}
	if len(raw) > maxItems {
		addIssue(field, "limit_exceeded", fmt.Sprintf("%s count %d exceeds maximum %d", field, len(raw), maxItems))
		return nil
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for idx, item := range raw {
		trimmed := strings.TrimSpace(item)
		if trimmed == "" {
			addIssue(fmt.Sprintf("%s[%d]", field, idx), "empty_value", "entries must not be empty")
			continue
		}
		if utf8.RuneCountInString(trimmed) > maxRunes {
			addIssue(fmt.Sprintf("%s[%d]", field, idx), "too_long", fmt.Sprintf("entry exceeds %d characters", maxRunes))
			continue
		}
		if term := findForbiddenEngineeringTerm(trimmed); term != "" {
			addIssue(fmt.Sprintf("%s[%d]", field, idx), "forbidden_vocabulary", fmt.Sprintf("%s contains forbidden engineering term %q; workflow templates use everyday collaboration vocabulary only", field, term))
			continue
		}
		clean := SanitizeSingleLine(trimmed, maxRunes)
		if _, dup := seen[clean]; dup {
			continue
		}
		seen[clean] = struct{}{}
		out = append(out, clean)
	}
	sort.Strings(out)
	return out
}

func validateWorkflowAllowlist(
	raw []string,
	allowlist map[string]int,
	maxItems int,
	field, kindLabel string,
	addIssue func(field, code, msg string),
) []string {
	if len(raw) == 0 {
		return nil
	}
	if len(raw) > maxItems {
		addIssue(field, "limit_exceeded", fmt.Sprintf("%s count %d exceeds maximum %d", field, len(raw), maxItems))
		return nil
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for idx, item := range raw {
		norm := strings.ToLower(strings.TrimSpace(item))
		if norm == "" {
			addIssue(fmt.Sprintf("%s[%d]", field, idx), "empty_value", fmt.Sprintf("%s entry must not be empty", kindLabel))
			continue
		}
		if isForbiddenDevVocabulary(norm) {
			addIssue(fmt.Sprintf("%s[%d]", field, idx), "forbidden_vocabulary", fmt.Sprintf("%s %q is forbidden in everyday workflow templates", kindLabel, norm))
			continue
		}
		if _, allowed := allowlist[norm]; !allowed {
			addIssue(fmt.Sprintf("%s[%d]", field, idx), "disallowed_"+kindLabel, fmt.Sprintf("%s %q is not in the everyday collaboration allowlist", kindLabel, norm))
			continue
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		out = append(out, norm)
	}
	sort.Strings(out)
	return out
}

func findWorkflowCycle(steps []WorkflowStep, adj map[string][]string) []string {
	const (
		unvisited = 0
		visiting  = 1
		visited   = 2
	)
	state := make(map[string]int, len(steps))
	stack := make([]string, 0, len(steps))
	pos := make(map[string]int, len(steps))

	for k := range adj {
		sort.Strings(adj[k])
	}

	var cycle []string
	var dfs func(u string) bool
	dfs = func(u string) bool {
		state[u] = visiting
		pos[u] = len(stack)
		stack = append(stack, u)
		for _, v := range adj[u] {
			switch state[v] {
			case visiting:
				start := pos[v]
				cycle = append(append([]string(nil), stack[start:]...), v)
				return true
			case unvisited:
				if dfs(v) {
					return true
				}
			}
		}
		stack = stack[:len(stack)-1]
		delete(pos, u)
		state[u] = visited
		return false
	}

	stepIDs := make([]string, 0, len(steps))
	for _, s := range steps {
		stepIDs = append(stepIDs, s.ID)
	}
	sort.Strings(stepIDs)
	for _, id := range stepIDs {
		if state[id] == unvisited && dfs(id) {
			return cycle
		}
	}
	return nil
}

func longestWorkflowDAGPath(steps []WorkflowStep, adj map[string][]string) int {
	memo := make(map[string]int, len(steps))
	var depth func(u string) int
	depth = func(u string) int {
		if d, ok := memo[u]; ok {
			return d
		}
		best := 0
		for _, v := range adj[u] {
			if candidate := 1 + depth(v); candidate > best {
				best = candidate
			}
		}
		memo[u] = best
		return best
	}
	longest := 0
	for _, s := range steps {
		if d := depth(s.ID); d > longest {
			longest = d
		}
	}
	return longest
}

// MarshalWorkflowYAML serializes a validated WorkflowTemplate into deterministic,
// redacted, round-trip-safe .linger-workflow.yaml bytes bounded by 256 KiB.
func MarshalWorkflowYAML(tpl WorkflowTemplate) (string, string, error) {
	clean := sanitizeWorkflowForExport(tpl)
	var buf bytes.Buffer
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	if err := enc.Encode(clean); err != nil {
		return "", "", fmt.Errorf("encode workflow YAML: %w", err)
	}
	if err := enc.Close(); err != nil {
		return "", "", fmt.Errorf("close workflow YAML encoder: %w", err)
	}
	out := buf.String()
	if len(out) > MaxWorkflowYAMLBytes {
		return "", "", ErrWorkflowPayloadTooLarge
	}
	sum := sha256.Sum256([]byte(out))
	return out, hex.EncodeToString(sum[:]), nil
}

func sanitizeWorkflowForExport(tpl WorkflowTemplate) WorkflowTemplate {
	steps := make([]WorkflowStep, len(tpl.Steps))
	for i, s := range tpl.Steps {
		outcomes := append([]string(nil), s.Outcomes...)
		sort.Strings(outcomes)
		tools := append([]string(nil), s.Tools...)
		sort.Strings(tools)
		perms := append([]string(nil), s.Permissions...)
		sort.Strings(perms)
		steps[i] = WorkflowStep{
			ID:            strings.TrimSpace(s.ID),
			Name:          SanitizeExportSingleLine(s.Name, MaxWorkflowNameRunes),
			Description:   SanitizeExportSingleLine(s.Description, MaxWorkflowDescRunes),
			AgentRole:     SanitizeExportSingleLine(s.AgentRole, MaxWorkflowRoleRunes),
			AssigneeHint:  SanitizeExportSingleLine(s.AssigneeHint, MaxWorkflowHintRunes),
			HandIn:        s.HandIn,
			YouReview:     s.YouReview,
			SendBackLimit: clampSendBackLimit(s.SendBackLimit),
			Outcomes:      outcomes,
			Prompt:        SanitizeExportMultiline(s.Prompt, MaxHandoffPromptRunes),
			Tools:         tools,
			Permissions:   perms,
		}
	}
	handoffs := make([]WorkflowHandoff, len(tpl.Handoffs))
	for i, h := range tpl.Handoffs {
		var yr *bool
		if h.YouReview != nil {
			v := *h.YouReview
			yr = &v
		}
		var sbl *int
		if h.SendBackLimit != nil {
			v := clampSendBackLimit(*h.SendBackLimit)
			sbl = &v
		}
		tr := h.Trigger
		if tr == "" {
			tr = HandoffTriggerOnComplete
		}
		handoffs[i] = WorkflowHandoff{
			From:          strings.TrimSpace(h.From),
			To:            strings.TrimSpace(h.To),
			Trigger:       tr,
			Prompt:        SanitizeExportMultiline(h.Prompt, MaxHandoffPromptRunes),
			YouReview:     yr,
			SendBackLimit: sbl,
			MaxHops:       clampHandoffHops(h.MaxHops),
			WhenOutcome:   SanitizeExportSingleLine(h.WhenOutcome, MaxWorkflowOutcomeRunes),
		}
	}
	schemaVer := tpl.SchemaVersion
	if schemaVer == "" {
		schemaVer = WorkflowSchemaVersionV1
	}
	return WorkflowTemplate{
		SchemaVersion: schemaVer,
		ID:            strings.TrimSpace(tpl.ID),
		Name:          SanitizeExportSingleLine(tpl.Name, MaxWorkflowNameRunes),
		Description:   SanitizeExportSingleLine(tpl.Description, MaxWorkflowDescRunes),
		Steps:         steps,
		Handoffs:      handoffs,
	}
}
