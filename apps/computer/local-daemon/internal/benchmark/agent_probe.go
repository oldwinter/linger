package benchmark

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

const (
	agentProbeCategoryJSONSchema  = "json_schema"
	agentProbeCategoryToolCall    = "tool_call"
	agentProbeCategoryLongContext = "long_context"
)

func (r *Runner) runAgentProbe(
	ctx context.Context,
	reqTimeout time.Duration,
	baseURL, apiKey, requestModel string,
	longPaddingWords int,
) (AgentProbeResult, error) {
	cases := make([]AgentProbeCaseResult, 0, 6)

	// 1. JSON Schema Compliance Case A: Room action plan structured output.
	jsonCaseA, err := r.probeJSONSchemaCaseA(ctx, reqTimeout, baseURL, apiKey, requestModel)
	if err != nil {
		return AgentProbeResult{}, err
	}
	cases = append(cases, jsonCaseA)

	// 2. JSON Schema Compliance Case B: Nested typed filter extraction.
	jsonCaseB, err := r.probeJSONSchemaCaseB(ctx, reqTimeout, baseURL, apiKey, requestModel)
	if err != nil {
		return AgentProbeResult{}, err
	}
	cases = append(cases, jsonCaseB)

	// 3. Tool-Call Argument Fidelity Case A: room_handoff tool call.
	toolCaseA, err := r.probeToolCallCaseA(ctx, reqTimeout, baseURL, apiKey, requestModel)
	if err != nil {
		return AgentProbeResult{}, err
	}
	cases = append(cases, toolCaseA)

	// 4. Tool-Call Argument Fidelity Case B: work_item_update tool call with strict enum & array args.
	toolCaseB, err := r.probeToolCallCaseB(ctx, reqTimeout, baseURL, apiKey, requestModel)
	if err != nil {
		return AgentProbeResult{}, err
	}
	cases = append(cases, toolCaseB)

	// 5 & 6. Long-Context KV Degradation Probe: short baseline vs padded needle extraction.
	shortCase, shortTokS, err := r.probeContextRecall(ctx, reqTimeout, baseURL, apiKey, requestModel, "long_ctx_short_baseline", 24, "KESTREL-4821")
	if err != nil {
		return AgentProbeResult{}, err
	}
	cases = append(cases, shortCase)

	longCase, longTokS, err := r.probeContextRecall(ctx, reqTimeout, baseURL, apiKey, requestModel, "long_ctx_needle_recall", longPaddingWords, "FALCON-9037")
	if err != nil {
		return AgentProbeResult{}, err
	}
	cases = append(cases, longCase)

	jsonPct := round1((jsonCaseA.Score + jsonCaseB.Score) / 2.0)
	toolPct := round1((toolCaseA.Score + toolCaseB.Score) / 2.0)
	longAccuracyPct := round1((shortCase.Score + longCase.Score) / 2.0)

	degradationRatio := 1.0
	if shortTokS > 0 && longTokS > 0 {
		degradationRatio = round2(clampFloat(longTokS/shortTokS, 0, 2.0))
	}
	// Map degradation ratio onto 0..100 (1.0+ -> 100, 0.5 -> 50) for composite scoring.
	kvSpeedHealth := clampFloat(degradationRatio*100.0, 0, 100)
	composite := round1(jsonPct*0.35 + toolPct*0.35 + longAccuracyPct*0.15 + kvSpeedHealth*0.15)

	return AgentProbeResult{
		JSONSchemaCompliancePct:     jsonPct,
		ToolCallFidelityPct:         toolPct,
		LongContextAccuracyPct:      longAccuracyPct,
		LongContextDegradationRatio: degradationRatio,
		ShortContextDecodeTokS:      round1(shortTokS),
		LongContextDecodeTokS:       round1(longTokS),
		CompositeScore:              composite,
		Cases:                       cases,
	}, nil
}

func (r *Runner) probeJSONSchemaCaseA(
	ctx context.Context,
	reqTimeout time.Duration,
	baseURL, apiKey, requestModel string,
) (AgentProbeCaseResult, error) {
	prompt := `Return ONLY valid JSON matching this schema: {"action":"create_task","priority":"high"|"medium"|"low","title":string,"tags":string[]}. Task: Prepare quarterly GPU benchmark report with tags "hardware" and "local-ai" at high priority.`
	call, err := r.callChatCompletion(ctx, reqTimeout, baseURL, apiKey, chatCompletionRequest{
		Model:          requestModel,
		Messages:       []chatMessage{{Role: "user", Content: prompt}},
		ResponseFormat: &responseFmtSpec{Type: "json_object"},
		MaxTokens:      128,
		Temperature:    0,
		Stream:         false,
	})
	if err != nil {
		return AgentProbeCaseResult{}, err
	}

	raw := stripMarkdownJSONFence(call.content)
	var doc map[string]any
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		return AgentProbeCaseResult{ //nolint:nilerr // malformed model output is reported as a failed probe case
			CaseID:    "json_schema_task_plan",
			Category:  agentProbeCategoryJSONSchema,
			Passed:    false,
			Score:     0,
			LatencyMs: round1(call.wallMs),
			ErrorCode: "invalid_json",
		}, nil
	}

	score := 0.0
	if strVal, ok := doc["action"].(string); ok && strVal == "create_task" {
		score += 25
	}
	if prio, ok := doc["priority"].(string); ok && (prio == "high" || prio == "medium" || prio == "low") {
		score += 25
	}
	if title, ok := doc["title"].(string); ok && strings.TrimSpace(title) != "" {
		score += 25
	}
	if tags, ok := doc["tags"].([]any); ok && len(tags) >= 1 {
		allStrings := true
		for _, item := range tags {
			if _, ok := item.(string); !ok {
				allStrings = false
				break
			}
		}
		if allStrings {
			score += 25
		}
	}

	passed := score >= 100
	errCode := ""
	if !passed {
		errCode = "schema_mismatch"
	}
	return AgentProbeCaseResult{
		CaseID:    "json_schema_task_plan",
		Category:  agentProbeCategoryJSONSchema,
		Passed:    passed,
		Score:     score,
		LatencyMs: round1(call.wallMs),
		ErrorCode: errCode,
	}, nil
}

func (r *Runner) probeJSONSchemaCaseB(
	ctx context.Context,
	reqTimeout time.Duration,
	baseURL, apiKey, requestModel string,
) (AgentProbeCaseResult, error) {
	prompt := `Return ONLY valid JSON matching: {"filter":{"hardware_class":"apple_silicon_uma"|"nvidia_discrete","min_memory_gb":integer,"require_no_throttle":boolean}}. Criteria: Apple Silicon UMA with at least 32 GB memory and zero thermal throttling.`
	call, err := r.callChatCompletion(ctx, reqTimeout, baseURL, apiKey, chatCompletionRequest{
		Model:          requestModel,
		Messages:       []chatMessage{{Role: "user", Content: prompt}},
		ResponseFormat: &responseFmtSpec{Type: "json_object"},
		MaxTokens:      128,
		Temperature:    0,
		Stream:         false,
	})
	if err != nil {
		return AgentProbeCaseResult{}, err
	}

	raw := stripMarkdownJSONFence(call.content)
	var doc map[string]any
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		return AgentProbeCaseResult{ //nolint:nilerr // malformed model output is reported as a failed probe case
			CaseID:    "json_schema_nested_filter",
			Category:  agentProbeCategoryJSONSchema,
			Passed:    false,
			Score:     0,
			LatencyMs: round1(call.wallMs),
			ErrorCode: "invalid_json",
		}, nil
	}

	filterObj, ok := doc["filter"].(map[string]any)
	if !ok {
		return AgentProbeCaseResult{
			CaseID:    "json_schema_nested_filter",
			Category:  agentProbeCategoryJSONSchema,
			Passed:    false,
			Score:     0,
			LatencyMs: round1(call.wallMs),
			ErrorCode: "missing_filter_object",
		}, nil
	}

	score := 0.0
	if hc, ok := filterObj["hardware_class"].(string); ok && hc == "apple_silicon_uma" {
		score += 40
	}
	if mem, ok := filterObj["min_memory_gb"].(float64); ok && mem == 32 {
		score += 30
	}
	if noThrottle, ok := filterObj["require_no_throttle"].(bool); ok && noThrottle {
		score += 30
	}

	passed := score >= 100
	errCode := ""
	if !passed {
		errCode = "schema_mismatch"
	}
	return AgentProbeCaseResult{
		CaseID:    "json_schema_nested_filter",
		Category:  agentProbeCategoryJSONSchema,
		Passed:    passed,
		Score:     score,
		LatencyMs: round1(call.wallMs),
		ErrorCode: errCode,
	}, nil
}

func (r *Runner) probeToolCallCaseA(
	ctx context.Context,
	reqTimeout time.Duration,
	baseURL, apiKey, requestModel string,
) (AgentProbeCaseResult, error) {
	tools := []chatToolSpec{
		{
			Type: "function",
			Function: chatToolFunction{
				Name:        "room_handoff",
				Description: "Hand off a task to a target Linger room.",
				Parameters: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"room_id":     map[string]any{"type": "string"},
						"instruction": map[string]any{"type": "string"},
						"urgent":      map[string]any{"type": "boolean"},
					},
					"required": []string{"room_id", "instruction", "urgent"},
				},
			},
		},
	}

	call, err := r.callChatCompletion(ctx, reqTimeout, baseURL, apiKey, chatCompletionRequest{
		Model: requestModel,
		Messages: []chatMessage{
			{Role: "user", Content: `Call room_handoff with room_id "room_infra_42", instruction "run nightly index compaction", and urgent true.`},
		},
		Tools:       tools,
		ToolChoice:  "auto",
		MaxTokens:   128,
		Temperature: 0,
		Stream:      false,
	})
	if err != nil {
		return AgentProbeCaseResult{}, err
	}

	return evaluateToolCall(
		"tool_call_room_handoff",
		call,
		"room_handoff",
		func(args map[string]any) (float64, string) {
			score := 0.0
			if v, ok := args["room_id"].(string); ok && v == "room_infra_42" {
				score += 40
			}
			if v, ok := args["instruction"].(string); ok && strings.Contains(strings.ToLower(v), "compaction") {
				score += 30
			}
			if v, ok := args["urgent"].(bool); ok && v {
				score += 30
			}
			if score < 100 {
				return score, "argument_mismatch"
			}
			return 100, ""
		},
	), nil
}

func (r *Runner) probeToolCallCaseB(
	ctx context.Context,
	reqTimeout time.Duration,
	baseURL, apiKey, requestModel string,
) (AgentProbeCaseResult, error) {
	tools := []chatToolSpec{
		{
			Type: "function",
			Function: chatToolFunction{
				Name:        "work_item_update",
				Description: "Update state and estimate of a work item.",
				Parameters: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"work_item_id":   map[string]any{"type": "string"},
						"state":          map[string]any{"type": "string", "enum": []string{"todo", "in_progress", "done"}},
						"estimate_hours": map[string]any{"type": "integer"},
					},
					"required": []string{"work_item_id", "state", "estimate_hours"},
				},
			},
		},
	}

	call, err := r.callChatCompletion(ctx, reqTimeout, baseURL, apiKey, chatCompletionRequest{
		Model: requestModel,
		Messages: []chatMessage{
			{Role: "user", Content: `Call work_item_update for work_item_id "wi_881" setting state to "in_progress" and estimate_hours to 4.`},
		},
		Tools:       tools,
		ToolChoice:  "auto",
		MaxTokens:   128,
		Temperature: 0,
		Stream:      false,
	})
	if err != nil {
		return AgentProbeCaseResult{}, err
	}

	return evaluateToolCall(
		"tool_call_work_item_update",
		call,
		"work_item_update",
		func(args map[string]any) (float64, string) {
			score := 0.0
			if v, ok := args["work_item_id"].(string); ok && v == "wi_881" {
				score += 40
			}
			if v, ok := args["state"].(string); ok && v == "in_progress" {
				score += 30
			}
			if v, ok := args["estimate_hours"].(float64); ok && v == 4 {
				score += 30
			}
			if score < 100 {
				return score, "argument_mismatch"
			}
			return 100, ""
		},
	), nil
}

func evaluateToolCall(
	caseID string,
	call completionMetrics,
	expectedTool string,
	verifyArgs func(map[string]any) (float64, string),
) AgentProbeCaseResult {
	if len(call.toolCalls) == 0 {
		return AgentProbeCaseResult{
			CaseID:    caseID,
			Category:  agentProbeCategoryToolCall,
			Passed:    false,
			Score:     0,
			LatencyMs: round1(call.wallMs),
			ErrorCode: "missing_tool_call",
		}
	}
	tc := call.toolCalls[0]
	if tc.Function.Name != expectedTool {
		return AgentProbeCaseResult{
			CaseID:    caseID,
			Category:  agentProbeCategoryToolCall,
			Passed:    false,
			Score:     0,
			LatencyMs: round1(call.wallMs),
			ErrorCode: "wrong_tool_name",
		}
	}
	var args map[string]any
	if err := json.Unmarshal([]byte(tc.Function.Arguments), &args); err != nil {
		return AgentProbeCaseResult{
			CaseID:    caseID,
			Category:  agentProbeCategoryToolCall,
			Passed:    false,
			Score:     20,
			LatencyMs: round1(call.wallMs),
			ErrorCode: "invalid_tool_arguments_json",
		}
	}
	score, errCode := verifyArgs(args)
	return AgentProbeCaseResult{
		CaseID:    caseID,
		Category:  agentProbeCategoryToolCall,
		Passed:    score >= 100,
		Score:     score,
		LatencyMs: round1(call.wallMs),
		ErrorCode: errCode,
	}
}

func (r *Runner) probeContextRecall(
	ctx context.Context,
	reqTimeout time.Duration,
	baseURL, apiKey, requestModel, caseID string,
	paddingWords int,
	needleCode string,
) (AgentProbeCaseResult, float64, error) {
	var b strings.Builder
	b.Grow(paddingWords*8 + 256)
	b.WriteString("Context recall check. Read the log archive and return ONLY JSON {\"code\":\"<VALUE>\"}.\n")
	half := paddingWords / 2
	for i := range half {
		fmt.Fprintf(&b, "entry_%04d=nominal ", i)
	}
	fmt.Fprintf(&b, "\nANCHOR_VERIFICATION_CODE=%s\n", needleCode)
	for i := half; i < paddingWords; i++ {
		fmt.Fprintf(&b, "entry_%04d=nominal ", i)
	}
	b.WriteString("\nExtract ANCHOR_VERIFICATION_CODE as {\"code\":\"...\"}.")

	call, err := r.callChatCompletion(ctx, reqTimeout, baseURL, apiKey, chatCompletionRequest{
		Model:          requestModel,
		Messages:       []chatMessage{{Role: "user", Content: b.String()}},
		ResponseFormat: &responseFmtSpec{Type: "json_object"},
		MaxTokens:      64,
		Temperature:    0,
		Stream:         false,
	})
	if err != nil {
		return AgentProbeCaseResult{}, 0, err
	}

	raw := stripMarkdownJSONFence(call.content)
	var doc map[string]any
	score := 0.0
	errCode := ""
	if err := json.Unmarshal([]byte(raw), &doc); err == nil {
		if got, ok := doc["code"].(string); ok && strings.TrimSpace(got) == needleCode {
			score = 100
		} else {
			errCode = "needle_mismatch"
		}
	} else if strings.Contains(call.content, needleCode) {
		score = 60
		errCode = "non_json_needle_match"
	} else {
		errCode = "needle_not_found"
	}

	return AgentProbeCaseResult{
		CaseID:    caseID,
		Category:  agentProbeCategoryLongContext,
		Passed:    score >= 100,
		Score:     score,
		LatencyMs: round1(call.wallMs),
		ErrorCode: errCode,
	}, call.decodeTokS, nil
}

func stripMarkdownJSONFence(s string) string {
	trimmed := strings.TrimSpace(s)
	if !strings.HasPrefix(trimmed, "```") {
		return trimmed
	}
	lines := strings.Split(trimmed, "\n")
	if len(lines) < 2 {
		return trimmed
	}
	start := 1
	end := len(lines)
	if strings.TrimSpace(lines[end-1]) == "```" {
		end--
	}
	return strings.TrimSpace(strings.Join(lines[start:end], "\n"))
}
