package transcript

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

const (
	maxTextBytes              = 16 << 10
	maxToolResultText         = 12 << 10
	maxDiffText               = 16 << 10
	maxAgyFullTranscriptBytes = 16 << 20
)

var truncatedFieldsMarker = []byte(`"truncated_fields"`)

type jsonObj map[string]any

func (o jsonObj) str(key string) string {
	v, _ := o[key].(string)
	return v
}

func (o jsonObj) obj(key string) jsonObj {
	v, _ := o[key].(map[string]any)
	return v
}

func (o jsonObj) arr(key string) []any {
	v, _ := o[key].([]any)
	return v
}

func (o jsonObj) num(key string) int64 {
	switch v := o[key].(type) {
	case float64:
		return int64(v)
	case int64:
		return v
	case int:
		return int64(v)
	case json.Number:
		n, _ := v.Int64()
		return n
	default:
		return 0
	}
}

func (o jsonObj) boolean(key string) bool {
	v, _ := o[key].(bool)
	return v
}

// parserState accumulates normalized items, tool correlations, todos, queued
// messages, settings, and pending subagents across one transcript file.
type parserState struct {
	agent         string
	sessionID     string
	homeDir       string
	agyHomeDir    string
	sourcePath    string
	auxFullLines  map[int]jsonObj // 0-based line index -> full record for agy backfill
	images        *ImageStore
	items         []Item
	toolIndex     map[string]int
	todos         []TodoItem
	queued        []QueuedMessage
	settings      SessionSettings
	hasSettings   bool
	subagents     map[string]*PendingSubagent
	subagentOrder []string
	subagentByCID map[string]string // conversationId -> tool_id
	pendingAskID  string
	pendingAskQ   string
	hasActiveGoal bool

	// Current line cursors
	lineOffset int64
	lineEnd    int64
	part       int
	updates    int
	lineNum    int
}

func newParserState(agent, sessionID, homeDir, agyHomeDir, sourcePath string, images *ImageStore) *parserState {
	return &parserState{
		agent:         agent,
		sessionID:     sessionID,
		homeDir:       homeDir,
		agyHomeDir:    agyHomeDir,
		sourcePath:    sourcePath,
		images:        images,
		toolIndex:     make(map[string]int),
		subagents:     make(map[string]*PendingSubagent),
		subagentByCID: make(map[string]string),
	}
}

// seedFromCheckpoint restores incremental parser state so steady-state re-polls
// parse only newly appended bytes instead of re-reading the entire file.
func (p *parserState) seedFromCheckpoint(cp *FileCheckpoint) {
	if cp == nil {
		return
	}
	if cp.SessionID != "" {
		p.sessionID = cp.SessionID
	}
	if len(cp.items) > 0 {
		p.items = make([]Item, len(cp.items))
		copy(p.items, cp.items)
		for i := range p.items {
			if p.items[i].Tool != nil && p.items[i].Tool.ID != "" {
				p.toolIndex[p.items[i].Tool.ID] = i
			}
		}
	}
	if len(cp.Todos) > 0 {
		p.todos = append([]TodoItem(nil), cp.Todos...)
	}
	if len(cp.Queued) > 0 {
		p.queued = append([]QueuedMessage(nil), cp.Queued...)
	}
	if cp.Settings != nil {
		p.settings = *cp.Settings
		p.hasSettings = true
	}
	for _, sa := range cp.Subagents {
		copySA := sa
		p.subagents[sa.ToolID] = &copySA
		p.subagentOrder = append(p.subagentOrder, sa.ToolID)
		if sa.ConversationID != "" {
			p.subagentByCID[sa.ConversationID] = sa.ToolID
		}
	}
	p.hasActiveGoal = cp.HasActiveGoal
	p.lineNum = cp.LineNum
	if cp.HasAskUser {
		p.pendingAskQ = cp.AskUserPrompt
		p.pendingAskID = cp.pendingAskID
	}
}

func (p *parserState) feedLine(offset, nextOffset int64, raw []byte) {
	p.lineOffset = offset
	p.lineEnd = nextOffset
	p.part = 0
	p.updates = 0
	defer func() { p.lineNum++ }()

	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return
	}
	var rec jsonObj
	if json.Unmarshal(trimmed, &rec) != nil {
		return
	}
	switch p.agent {
	case AgentClaude:
		p.parseClaude(rec)
	case AgentCodex:
		p.parseCodex(rec)
	case AgentPi:
		p.parsePiOrOMP(rec, false)
	case AgentOMP:
		p.parsePiOrOMP(rec, true)
	case AgentAgy:
		p.parseAgy(rec)
	case AgentGrok:
		p.parseGrok(rec)
	case AgentOpenCode:
		p.parseOpenCodeRecord(rec)
	}
}

func (p *parserState) nextID() string {
	id := strconv.FormatInt(p.lineOffset, 10) + "." + strconv.Itoa(p.part)
	p.part++
	return id
}

func (p *parserState) addItem(item Item) int {
	// Each block needs a distinct cursor when a page splits one record.
	// Keep update positions separate from the part numbers used in IDs.
	item.ByteOffset = p.lineOffset + int64(p.part+p.updates)
	if item.ID == "" {
		item.ID = p.nextID()
	}
	item.ByteEnd = p.lineEnd
	item.Text = boundRedact(item.Text, maxTextBytes)
	idx := len(p.items)
	p.items = append(p.items, item)
	return idx
}

func (p *parserState) addTool(timeStr, id, name string, input jsonObj, background bool) int {
	if strings.TrimSpace(name) == "" {
		return -1
	}
	if id == "" {
		id = "tool_" + strconv.FormatInt(p.lineOffset, 10) + "_" + strconv.Itoa(p.part)
	}
	redactedInput := redactInputMap(input)
	summary := summarizeTool(name, input)
	diff := extractToolDiff(name, input)

	tc := &ToolCall{
		ID:         id,
		Name:       clipText(redact.Text(name), 120),
		Summary:    clipText(redact.Text(summary), 240),
		Input:      redactedInput,
		Done:       false,
		Background: background,
		Diff:       boundRedact(diff, maxDiffText),
	}
	idx := p.addItem(Item{
		Kind: KindTool,
		Time: timeStr,
		Text: tc.Summary,
		Tool: tc,
	})
	p.toolIndex[id] = idx

	lowerName := strings.ToLower(name)
	switch lowerName {
	case "askuserquestion", "ask_question", "ask_user_question":
		p.pendingAskID = id
		p.pendingAskQ = extractAskQuestionText(input)
	case "todowrite", "todo_write", "update_steps":
		p.updateTodosFromInput(input)
	case "taskcreate", "task_create":
		p.appendTaskTodo(input)
	case "taskupdate", "task_update":
		p.patchTaskTodo(input)
	case "invoke_subagent", "agent", "task", "subagent":
		role := firstNonEmptyStr(input.str("Role"), input.str("role"), input.str("subagent_type"), input.str("description"), name)
		p.trackSubagentSpawn(id, role, "", "")
		if background || input.boolean("run_in_background") {
			tc.Background = true
		}
	}
	return idx
}

// A previous response or another reader may still reference the checkpoint's
// tool. Copy on write and remember where the update appeared in the log.
func (p *parserState) updateTool(item *Item) {
	if item.ByteOffset < p.lineOffset {
		tool := *item.Tool
		tool.updatedAt = p.lineOffset + int64(p.part+p.updates)
		p.updates++
		item.Tool = &tool
	}
}

func (p *parserState) completeTool(id string, result string, isError bool, diff string, images []ImageRef) {
	idx, ok := p.toolIndex[id]
	if !ok {
		return
	}
	item := &p.items[idx]
	if item.Tool == nil {
		return
	}
	p.updateTool(item)
	item.Tool.Done = true
	item.Tool.IsError = isError
	if result != "" {
		item.Tool.Result = boundRedact(result, maxToolResultText)
	}
	if diff != "" {
		item.Tool.Diff = boundRedact(diff, maxDiffText)
	}
	if len(images) > 0 {
		item.Images = append(slices.Clip(item.Images), images...)
	}
	if p.pendingAskID == id {
		p.pendingAskID = ""
		p.pendingAskQ = ""
	}

	// For non-Agy synchronous subagents (Claude Agent/Task without background),
	// tool_result means the subagent finished unless background is true.
	// For Agy `invoke_subagent`, Invariant I12 mandates that tool_result ONLY
	// means spawn succeeded: keep running=true until child transcript finishes!
	if sa, tracked := p.subagents[id]; tracked {
		lowerTool := strings.ToLower(item.Tool.Name)
		if p.agent == AgentAgy && lowerTool == "invoke_subagent" {
			cid := extractSubagentConversationID(result)
			if cid != "" {
				sa.ConversationID = cid
				p.subagentByCID[cid] = id
				item.Tool.SubagentID = cid
				if p.agyHomeDir != "" {
					sa.TranscriptPath = filepath.Join(p.agyHomeDir, "brain", cid, ".system_generated", "logs", "transcript.jsonl")
				}
			}
			// Keep sa.Running = true! resolveSubagentStates() checks child transcript.
			sa.Running = true
		} else if !item.Tool.Background {
			sa.Running = false
		}
	}
}

func (p *parserState) trackSubagentSpawn(toolID, role, convID, transcriptPath string) {
	if sa, exists := p.subagents[toolID]; exists {
		if role != "" {
			sa.Role = clipText(redact.Text(role), 120)
		}
		if convID != "" {
			sa.ConversationID = convID
			p.subagentByCID[convID] = toolID
		}
		if transcriptPath != "" {
			sa.TranscriptPath = transcriptPath
		}
		return
	}
	sa := &PendingSubagent{
		ToolID:         toolID,
		Role:           clipText(redact.Text(role), 120),
		Running:        true,
		ConversationID: convID,
		TranscriptPath: transcriptPath,
	}
	p.subagents[toolID] = sa
	p.subagentOrder = append(p.subagentOrder, toolID)
	if convID != "" {
		p.subagentByCID[convID] = toolID
	}
}

// resolveSubagentStates checks child transcripts for Invariant I12 (especially
// Agy invoke_subagent where tool completion only indicates spawn).
func (p *parserState) resolveSubagentStates() {
	for _, toolID := range p.subagentOrder {
		sa := p.subagents[toolID]
		if sa == nil || !sa.Running {
			continue
		}
		// Resolve Claude subagent transcript under sibling subagents/ directory.
		if p.agent == AgentClaude && sa.TranscriptPath == "" && p.sourcePath != "" {
			subDir := filepath.Join(filepath.Dir(p.sourcePath), strings.TrimSuffix(filepath.Base(p.sourcePath), ".jsonl"), "subagents")
			candidate := filepath.Join(subDir, "agent-"+toolID+".jsonl")
			if isRegularUnderRoot(subDir, "agent-"+toolID+".jsonl") {
				sa.TranscriptPath = candidate
			}
		}
		if p.agent == AgentAgy && sa.ConversationID != "" && sa.TranscriptPath == "" && p.agyHomeDir != "" {
			sa.TranscriptPath = filepath.Join(p.agyHomeDir, "brain", sa.ConversationID, ".system_generated", "logs", "transcript.jsonl")
		}
		if sa.TranscriptPath != "" && p.agent == AgentAgy {
			if agyChildTranscriptCompleted(sa.TranscriptPath) {
				sa.Running = false
			}
		}
	}
}

// agyChildTranscriptCompleted inspects the tail of an Antigravity child
// transcript safely (OpenRegularUnderRoot) and returns true only when a clear
// terminal completion event or final assistant answer without pending tool
// calls is present (Invariant I12).
func agyChildTranscriptCompleted(fullPath string) bool {
	rootDir := filepath.Dir(fullPath)
	base := filepath.Base(fullPath)
	f, info, err := OpenRegularUnderRoot(rootDir, base)
	if err != nil || info.Size() == 0 {
		return false
	}
	defer f.Close()
	start := max(int64(0), info.Size()-64<<10)
	buf := make([]byte, info.Size()-start)
	n, err := f.ReadAt(buf, start)
	if err != nil && n == 0 {
		return false
	}
	data := buf[:n]
	if start > 0 {
		if _, after, ok := bytes.Cut(data, []byte{'\n'}); ok {
			data = after
		}
	}
	completed := false
	pendingTools := make(map[string]bool)
	for line := range bytes.Lines(data) {
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) == 0 {
			continue
		}
		var rec jsonObj
		if json.Unmarshal(trimmed, &rec) != nil {
			continue
		}
		typ := strings.ToLower(firstNonEmptyStr(rec.str("type"), rec.str("event"), rec.str("kind")))
		status := strings.ToLower(rec.str("status"))
		switch typ {
		case "subagent_done", "subagent_completed", "turn_complete", "done", "completed", "final":
			completed = true
		case "tool_call", "tool_use":
			tid := firstNonEmptyStr(rec.str("tool_id"), rec.str("id"))
			if tid != "" {
				pendingTools[tid] = true
			}
			completed = false
		case "tool_result":
			tid := firstNonEmptyStr(rec.str("tool_use_id"), rec.str("tool_id"), rec.str("id"))
			delete(pendingTools, tid)
		case "assistant", "message":
			role := strings.ToLower(firstNonEmptyStr(rec.str("role"), rec.obj("message").str("role")))
			if typ == "assistant" || role == "assistant" {
				if rec.boolean("final") || status == "completed" || status == "done" {
					completed = true
				} else if hasAssistantTextNoToolCalls(rec) {
					completed = true
				} else {
					completed = false
				}
			}
		}
	}
	return completed && len(pendingTools) == 0
}

func hasAssistantTextNoToolCalls(rec jsonObj) bool {
	if len(rec.arr("tool_calls")) > 0 {
		return false
	}
	if txt := strings.TrimSpace(rec.str("text")); txt != "" && !rec.boolean("streaming") {
		return true
	}
	msg := rec.obj("message")
	if msg == nil {
		msg = rec
	}
	if s, ok := msg["content"].(string); ok && strings.TrimSpace(s) != "" {
		return true
	}
	blocks := msg.arr("content")
	hasText := false
	for _, raw := range blocks {
		b, _ := raw.(map[string]any)
		obj := jsonObj(b)
		switch obj.str("type") {
		case "tool_use", "toolCall", "tool_call":
			return false
		case "text", "output_text":
			if strings.TrimSpace(obj.str("text")) != "" {
				hasText = true
			}
		}
	}
	return hasText
}

// --- Engine 1: Claude Code ---

func (p *parserState) parseClaude(rec jsonObj) {
	if sid := rec.str("sessionId"); sid != "" && p.sessionID == "" {
		p.sessionID = sid
	}
	if branch := rec.str("gitBranch"); branch != "" {
		p.settings.GitBranch = branch
		p.hasSettings = true
	}
	if pm := rec.str("permissionMode"); pm != "" {
		p.settings.PermissionMode = pm
		p.hasSettings = true
	}
	if effort := firstNonEmptyStr(rec.str("effort"), rec.str("reasoningEffort")); effort != "" {
		p.settings.Effort = effort
		p.hasSettings = true
	}

	ts := rec.str("timestamp")
	typ := rec.str("type")
	switch typ {
	case "queue-operation":
		op := strings.ToLower(rec.str("operation"))
		qID := firstNonEmptyStr(rec.str("id"), strconv.FormatInt(p.lineOffset, 10))
		switch op {
		case "enqueue":
			txt := boundRedact(firstNonEmptyStr(rec.str("content"), rec.str("text")), 2000)
			if txt != "" {
				p.queued = append(p.queued, QueuedMessage{ID: qID, Text: txt})
			}
		case "dequeue", "remove", "clear":
			if op == "clear" {
				p.queued = nil
			} else if len(p.queued) > 0 {
				p.removeQueued(qID)
			}
		}
		return
	case "system":
		sub := strings.ToLower(rec.str("subtype"))
		txt := firstNonEmptyStr(rec.str("content"), rec.str("text"), rec.str("summary"))
		if sub == "compact_boundary" || sub == "compaction" || sub == "recap" {
			if txt == "" {
				txt = "Context compacted"
			}
			p.addItem(Item{Kind: KindRecap, Time: ts, Text: txt})
		} else if txt != "" {
			p.addItem(Item{Kind: KindNotice, Time: ts, Text: txt})
		}
		return
	case "summary":
		if txt := firstNonEmptyStr(rec.str("summary"), rec.str("text")); txt != "" {
			p.addItem(Item{Kind: KindRecap, Time: ts, Text: txt})
		}
		return
	}

	if rec.boolean("isMeta") || rec.boolean("isSidechain") {
		return
	}
	if typ != "user" && typ != "assistant" {
		return
	}
	msg := rec.obj("message")
	if model := msg.str("model"); model != "" {
		p.settings.Model = model
		p.hasSettings = true
	}
	if usage := msg.obj("usage"); usage != nil {
		tokens := usage.num("input_tokens") + usage.num("cache_read_input_tokens") + usage.num("cache_creation_input_tokens")
		if tokens > 0 {
			p.settings.ContextTokens = tokens
			p.hasSettings = true
		}
	}

	kind := KindUser
	if typ == "assistant" {
		kind = KindAssistant
	}
	if rec.str("teammate") != "" || strings.EqualFold(rec.str("source"), "teammate") {
		kind = KindTeammate
	}
	p.parseContentBlocks(kind, ts, msg["content"])
}

// --- Engine 2: Codex (including Code Mode 0.172+ cells) ---

func (p *parserState) parseCodex(rec jsonObj) {
	ts := rec.str("timestamp")
	typ := rec.str("type")
	payload := rec.obj("payload")
	if payload == nil {
		payload = rec
	}

	switch typ {
	case "session_meta":
		if sid := firstNonEmptyStr(payload.str("id"), payload.str("session_id")); sid != "" {
			p.sessionID = sid
		}
		if git := payload.obj("git"); git != nil && git.str("branch") != "" {
			p.settings.GitBranch = git.str("branch")
			p.hasSettings = true
		}
		if model := payload.str("model"); model != "" {
			p.settings.Model = model
			p.hasSettings = true
		}
		return
	case "turn_context":
		if model := payload.str("model"); model != "" {
			p.settings.Model = model
			p.hasSettings = true
		}
		if effort := firstNonEmptyStr(payload.str("effort"), payload.str("reasoning_effort")); effort != "" {
			p.settings.Effort = effort
			p.hasSettings = true
		}
		if ap := payload.str("approval_policy"); ap != "" {
			p.settings.PermissionMode = ap
			p.hasSettings = true
		}
		if git := payload.obj("git"); git != nil && git.str("branch") != "" {
			p.settings.GitBranch = git.str("branch")
			p.hasSettings = true
		}
		return
	case "event_msg":
		switch payload.str("type") {
		case "user_message":
			txt := payload.str("message")
			imgs := p.extractImageRefsFromSlice(payload.arr("images"))
			if strings.TrimSpace(txt) != "" || len(imgs) > 0 {
				p.addItem(Item{Kind: KindUser, Time: ts, Text: txt, Images: imgs})
			}
		case "agent_reasoning", "reasoning":
			if txt := firstNonEmptyStr(payload.str("text"), payload.str("summary")); strings.TrimSpace(txt) != "" {
				p.addItem(Item{Kind: KindThinking, Time: ts, Text: txt})
			}
		case "token_count":
			if info := payload.obj("info"); info != nil {
				if total := info.obj("total_token_usage").num("total_tokens"); total > 0 {
					p.settings.ContextTokens = total
					p.hasSettings = true
				}
			}
		case "context_compacted":
			p.addItem(Item{Kind: KindRecap, Time: ts, Text: firstNonEmptyStr(payload.str("summary"), "Context compacted")})
		case "exec_approval_request", "apply_patch_approval_request":
			p.pendingAskID = firstNonEmptyStr(payload.str("call_id"), "codex-approval")
			p.pendingAskQ = firstNonEmptyStr(payload.str("reason"), payload.str("command"), "Approval requested")
		case "code_mode_cell", "exec_cell":
			// Codex Code Mode 0.172+ event cell
			cellID := firstNonEmptyStr(payload.str("cell_id"), payload.str("call_id"), payload.str("id"))
			code := firstNonEmptyStr(payload.str("code"), payload.str("source"), payload.str("input"))
			lang := firstNonEmptyStr(payload.str("language"), "code")
			p.addTool(ts, cellID, "code_mode_cell", jsonObj{"language": lang, "code": code}, false)
			if out := firstNonEmptyStr(payload.str("output"), payload.str("stdout"), payload.str("result")); out != "" || payload.str("status") == "completed" || payload.str("status") == "failed" {
				p.completeTool(cellID, out, payload.boolean("is_error") || payload.str("status") == "failed", "", p.extractImageRefsFromSlice(payload.arr("images")))
			}
		}
		return
	case "response_item":
		pType := payload.str("type")
		switch pType {
		case "message":
			if payload.str("role") == "assistant" {
				p.parseContentBlocks(KindAssistant, ts, payload["content"])
			}
		case "reasoning":
			var parts []string
			for _, raw := range payload.arr("summary") {
				if obj, ok := raw.(map[string]any); ok {
					if t := jsonObj(obj).str("text"); t != "" {
						parts = append(parts, t)
					}
				}
			}
			if len(parts) > 0 {
				p.addItem(Item{Kind: KindThinking, Time: ts, Text: strings.Join(parts, "\n")})
			}
		case "function_call":
			var args jsonObj
			_ = json.Unmarshal([]byte(payload.str("arguments")), &args)
			p.addTool(ts, payload.str("call_id"), payload.str("name"), args, false)
		case "custom_tool_call":
			p.addTool(ts, payload.str("call_id"), payload.str("name"), jsonObj{"patch": payload.str("input")}, false)
		case "local_shell_call":
			action := payload.obj("action")
			cmd := strings.Join(toStringSlice(action.arr("command")), " ")
			p.addTool(ts, payload.str("call_id"), "local_shell_call", jsonObj{"command": cmd}, false)
		case "code_mode_cell", "code_execution", "code_interpreter_call", "exec_cell":
			// Codex Code Mode 0.172+ response_item cell representation
			cellID := firstNonEmptyStr(payload.str("call_id"), payload.str("cell_id"), payload.str("id"))
			code := firstNonEmptyStr(payload.str("code"), payload.str("input"), payload.str("source"))
			lang := firstNonEmptyStr(payload.str("language"), "typescript")
			p.addTool(ts, cellID, pType, jsonObj{"language": lang, "code": code}, false)
			if out := firstNonEmptyStr(payload.str("output"), payload.str("stdout"), payload.str("result")); out != "" || payload.str("status") == "completed" || payload.str("status") == "error" {
				p.completeTool(cellID, out, payload.boolean("is_error") || payload.str("status") == "error", "", p.extractImageRefsFromSlice(payload.arr("images")))
			}
		case "code_mode_cell_output", "code_execution_output", "function_call_output", "custom_tool_call_output":
			callID := firstNonEmptyStr(payload.str("call_id"), payload.str("cell_id"))
			outText, imgs := p.extractOutputAndImages(payload["output"])
			p.completeTool(callID, outText, payload.boolean("is_error"), "", imgs)
		}
	}
}

// --- Engine 3 & 4: Pi and OMP (with details.diff enrichment & live updates) ---

func (p *parserState) parsePiOrOMP(rec jsonObj, isOMP bool) {
	ts := rec.str("timestamp")
	typ := rec.str("type")
	switch typ {
	case "session":
		if sid := rec.str("id"); sid != "" {
			p.sessionID = sid
		}
		return
	case "model_change":
		if model := firstNonEmptyStr(rec.str("modelId"), rec.str("model")); model != "" {
			p.settings.Model = model
			p.hasSettings = true
		}
		return
	case "thinking_level_change":
		if lvl := firstNonEmptyStr(rec.str("thinkingLevel"), rec.str("level")); lvl != "" {
			p.settings.Effort = lvl
			p.hasSettings = true
		}
		return
	case "compaction":
		p.addItem(Item{Kind: KindRecap, Time: ts, Text: firstNonEmptyStr(rec.str("summary"), "Session compacted")})
		return
	case "branch_summary":
		if txt := rec.str("summary"); txt != "" {
			p.addItem(Item{Kind: KindRecap, Time: ts, Text: txt})
		}
		return
	case "tool_update", "tool_execution_update":
		// OMP live tool update handling with details.diff enrichment
		if isOMP {
			callID := firstNonEmptyStr(rec.str("toolCallId"), rec.str("id"))
			details := rec.obj("details")
			diff := firstNonEmptyStr(details.str("diff"), rec.str("diff"))
			partial, _ := p.extractOutputAndImages(rec["partialResult"])
			if idx, ok := p.toolIndex[callID]; ok && p.items[idx].Tool != nil {
				p.updateTool(&p.items[idx])
				if diff != "" {
					p.items[idx].Tool.Diff = boundRedact(diff, maxDiffText)
				}
				if partial != "" {
					p.items[idx].Tool.Result = boundRedact(partial, maxToolResultText)
				}
				p.items[idx].Streaming = true
			}
		}
		return
	case "message":
		msg := rec.obj("message")
		if msg == nil {
			return
		}
		if model := msg.str("model"); model != "" {
			p.settings.Model = model
			p.hasSettings = true
		}
		if usage := msg.obj("usage"); usage != nil {
			if total := firstPositive(usage.num("totalTokens"), usage.num("input")); total > 0 {
				p.settings.ContextTokens = total
				p.hasSettings = true
			}
		}
		role := msg.str("role")
		switch role {
		case "user":
			p.parseContentBlocks(KindUser, ts, msg["content"])
		case "assistant":
			p.parseContentBlocks(KindAssistant, ts, msg["content"])
		case "toolResult":
			callID := firstNonEmptyStr(msg.str("toolCallId"), msg.str("tool_use_id"))
			outText, imgs := p.extractOutputAndImages(msg["content"])
			var diff string
			if details := msg.obj("details"); details != nil {
				diff = details.str("diff")
			}
			if idx, ok := p.toolIndex[callID]; ok {
				p.items[idx].Streaming = false
			}
			p.completeTool(callID, outText, msg.boolean("isError"), diff, imgs)
		case "bashExecution":
			cmd := msg.str("command")
			tid := "bash_" + strconv.FormatInt(p.lineOffset, 10)
			p.addTool(ts, tid, "bash", jsonObj{"command": cmd}, false)
			p.completeTool(tid, msg.str("output"), msg.num("exitCode") != 0, "", nil)
		case "custom", "notice":
			outText, imgs := p.extractOutputAndImages(msg["content"])
			if strings.TrimSpace(outText) != "" || len(imgs) > 0 {
				p.addItem(Item{Kind: KindNotice, Time: ts, Text: outText, Images: imgs})
			}
		}
	}
}

// --- Engine 5: Agy (Antigravity) ---

func (p *parserState) parseAgy(rec jsonObj) {
	// Progressive backfill from transcript_full.jsonl when truncated_fields is present.
	if len(rec.arr("truncated_fields")) > 0 && p.auxFullLines != nil {
		if fullRec, ok := p.auxFullLines[p.lineNum]; ok && fullRec != nil {
			rec = fullRec
		}
	}
	ts := firstNonEmptyStr(rec.str("timestamp"), rec.str("time"))
	if model := rec.str("model"); model != "" {
		p.settings.Model = model
		p.hasSettings = true
	}
	if branch := rec.str("git_branch"); branch != "" {
		p.settings.GitBranch = branch
		p.hasSettings = true
	}
	if tokens := firstPositive(rec.num("context_tokens"), rec.obj("usage").num("input_tokens")); tokens > 0 {
		p.settings.ContextTokens = tokens
		p.hasSettings = true
	}

	typ := strings.ToLower(firstNonEmptyStr(rec.str("type"), rec.str("event"), rec.str("role")))
	switch typ {
	case "user", "user_message":
		txt := firstNonEmptyStr(rec.str("text"), rec.str("content"))
		if msg := rec.obj("message"); msg != nil {
			p.parseContentBlocks(KindUser, ts, msg["content"])
			return
		}
		if strings.TrimSpace(txt) != "" {
			p.addItem(Item{Kind: KindUser, Time: ts, Text: txt, Queued: rec.boolean("queued")})
		}
	case "thinking", "thought":
		if txt := firstNonEmptyStr(rec.str("text"), rec.str("thinking"), rec.str("content")); strings.TrimSpace(txt) != "" {
			p.addItem(Item{Kind: KindThinking, Time: ts, Text: txt})
		}
	case "assistant", "model", "assistant_message":
		if msg := rec.obj("message"); msg != nil {
			p.parseContentBlocks(KindAssistant, ts, msg["content"])
			return
		}
		if txt := firstNonEmptyStr(rec.str("text"), rec.str("content")); strings.TrimSpace(txt) != "" {
			p.addItem(Item{Kind: KindAssistant, Time: ts, Text: txt, Streaming: rec.boolean("streaming")})
		}
		for _, rawTC := range rec.arr("tool_calls") {
			if tcMap, ok := rawTC.(map[string]any); ok {
				tc := jsonObj(tcMap)
				p.addTool(ts, firstNonEmptyStr(tc.str("id"), tc.str("tool_id")), tc.str("name"), tc.obj("input"), tc.boolean("background"))
			}
		}
	case "tool_call", "tool_use":
		name := firstNonEmptyStr(rec.str("name"), rec.str("tool_name"))
		id := firstNonEmptyStr(rec.str("tool_id"), rec.str("id"))
		input := rec.obj("input")
		if input == nil {
			input = rec.obj("arguments")
		}
		p.addTool(ts, id, name, input, rec.boolean("background"))
	case "tool_result":
		id := firstNonEmptyStr(rec.str("tool_use_id"), rec.str("tool_id"), rec.str("id"))
		outText, imgs := p.extractOutputAndImages(rec["result"])
		if outText == "" && rec["content"] != nil {
			outText, imgs = p.extractOutputAndImages(rec["content"])
		}
		p.completeTool(id, outText, rec.boolean("is_error") || rec.str("status") == "error", rec.str("diff"), imgs)
	case "subagent_message", "agent_message", "teammate":
		sender := firstNonEmptyStr(rec.str("sender"), rec.str("conversation_id"), rec.str("from"))
		txt := firstNonEmptyStr(rec.str("text"), rec.str("content"), rec.str("message"))
		if txt != "" {
			p.addItem(Item{Kind: KindTeammate, Time: ts, Text: txt})
		}
		if sender != "" {
			if toolID, ok := p.subagentByCID[sender]; ok && rec.boolean("done") {
				if sa := p.subagents[toolID]; sa != nil {
					sa.Running = false
				}
			}
		}
	case "subagent_done", "subagent_completed":
		cid := firstNonEmptyStr(rec.str("conversation_id"), rec.str("conversationId"))
		if toolID, ok := p.subagentByCID[cid]; ok {
			if sa := p.subagents[toolID]; sa != nil {
				sa.Running = false
			}
		}
	case "goal", "goal_started":
		p.hasActiveGoal = true
	case "goal_completed", "goal_stopped":
		p.hasActiveGoal = false
	case "recap", "compaction":
		if txt := firstNonEmptyStr(rec.str("text"), rec.str("summary")); txt != "" {
			p.addItem(Item{Kind: KindRecap, Time: ts, Text: txt})
		}
	case "notice", "system":
		if txt := firstNonEmptyStr(rec.str("text"), rec.str("content")); txt != "" {
			p.addItem(Item{Kind: KindNotice, Time: ts, Text: txt})
		}
	}
}

// --- Engine 6 & 7: Grok JSONL and OpenCode fallback JSONL ---

func (p *parserState) parseGrok(rec jsonObj) {
	ts := firstNonEmptyStr(rec.str("timestamp"), rec.str("created_at"))
	if model := rec.str("model"); model != "" {
		p.settings.Model = model
		p.hasSettings = true
	}
	role := strings.ToLower(firstNonEmptyStr(rec.str("role"), rec.str("type")))
	switch role {
	case "user":
		p.parseContentBlocks(KindUser, ts, firstNonNil(rec["content"], rec["text"]))
	case "assistant":
		if thought := firstNonEmptyStr(rec.str("reasoning"), rec.str("thinking")); strings.TrimSpace(thought) != "" {
			p.addItem(Item{Kind: KindThinking, Time: ts, Text: thought})
		}
		p.parseContentBlocks(KindAssistant, ts, firstNonNil(rec["content"], rec["text"]))
		for _, rawTC := range rec.arr("tool_calls") {
			if m, ok := rawTC.(map[string]any); ok {
				tc := jsonObj(m)
				fn := tc.obj("function")
				name := firstNonEmptyStr(tc.str("name"), fn.str("name"))
				args := tc.obj("arguments")
				if args == nil && fn != nil {
					_ = json.Unmarshal([]byte(fn.str("arguments")), &args)
				}
				p.addTool(ts, tc.str("id"), name, args, false)
			}
		}
	case "tool", "tool_result":
		id := firstNonEmptyStr(rec.str("tool_call_id"), rec.str("tool_use_id"), rec.str("id"))
		outText, imgs := p.extractOutputAndImages(firstNonNil(rec["content"], rec["output"]))
		p.completeTool(id, outText, rec.boolean("is_error"), rec.str("diff"), imgs)
	}
}

func (p *parserState) parseOpenCodeRecord(rec jsonObj) {
	p.parseGrok(rec)
}

func (p *parserState) parseContentBlocks(roleKind, ts string, content any) {
	if s, ok := content.(string); ok {
		if strings.TrimSpace(s) != "" {
			p.addItem(Item{Kind: roleKind, Time: ts, Text: s})
		}
		return
	}
	blocks, _ := content.([]any)
	var pendingImages []ImageRef
	for _, raw := range blocks {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		block := jsonObj(m)
		switch block.str("type") {
		case "text", "output_text", "input_text":
			txt := block.str("text")
			if strings.TrimSpace(txt) != "" || len(pendingImages) > 0 {
				p.addItem(Item{Kind: roleKind, Time: ts, Text: txt, Images: pendingImages})
				pendingImages = nil
			}
		case "thinking", "reasoning":
			if txt := firstNonEmptyStr(block.str("thinking"), block.str("text")); strings.TrimSpace(txt) != "" {
				p.addItem(Item{Kind: KindThinking, Time: ts, Text: txt})
			}
		case "image", "image_url":
			if img, ok := p.storeImageBlock(block); ok {
				pendingImages = append(pendingImages, img)
			}
		case "tool_use":
			p.addTool(ts, block.str("id"), block.str("name"), block.obj("input"), block.boolean("background"))
		case "toolCall", "tool_call":
			args := block.obj("arguments")
			if args == nil {
				args = block.obj("input")
			}
			p.addTool(ts, block.str("id"), block.str("name"), args, block.boolean("background"))
		case "tool_result":
			tid := firstNonEmptyStr(block.str("tool_use_id"), block.str("toolCallId"))
			outText, imgs := p.extractOutputAndImages(block["content"])
			p.completeTool(tid, outText, block.boolean("is_error"), block.str("diff"), imgs)
		}
	}
	if len(pendingImages) > 0 {
		p.addItem(Item{Kind: roleKind, Time: ts, Text: "", Images: pendingImages})
	}
}

func (p *parserState) storeImageBlock(block jsonObj) (ImageRef, bool) {
	if p.images == nil {
		return ImageRef{}, false
	}
	var rawB64, mime string
	if src := block.obj("source"); src != nil {
		rawB64 = src.str("data")
		mime = firstNonEmptyStr(src.str("media_type"), src.str("mime_type"), src.str("mime"))
	} else {
		rawB64 = block.str("data")
		mime = firstNonEmptyStr(block.str("media_type"), block.str("mime_type"), block.str("mime"))
	}
	if rawB64 == "" {
		if urlStr := firstNonEmptyStr(block.str("url"), block.obj("image_url").str("url")); strings.HasPrefix(urlStr, "data:image/") {
			if meta, b64, ok := strings.Cut(urlStr, ";base64,"); ok {
				mime = strings.TrimPrefix(meta, "data:")
				rawB64 = b64
			}
		}
	}
	if rawB64 == "" {
		return ImageRef{}, false
	}
	decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(rawB64))
	if err != nil || len(decoded) == 0 {
		return ImageRef{}, false
	}
	ref, err := p.images.Put(decoded, mime, "")
	if err != nil {
		return ImageRef{}, false
	}
	return ref, true
}

func (p *parserState) extractImageRefsFromSlice(items []any) []ImageRef {
	var out []ImageRef
	for _, raw := range items {
		if m, ok := raw.(map[string]any); ok {
			if ref, ok := p.storeImageBlock(jsonObj(m)); ok {
				out = append(out, ref)
			}
		} else if s, ok := raw.(string); ok && strings.HasPrefix(s, "data:image/") {
			if ref, ok := p.storeImageBlock(jsonObj{"url": s}); ok {
				out = append(out, ref)
			}
		}
	}
	return out
}

func (p *parserState) extractOutputAndImages(content any) (string, []ImageRef) {
	if s, ok := content.(string); ok {
		return s, nil
	}
	blocks, ok := content.([]any)
	if !ok {
		if m, isMap := content.(map[string]any); isMap {
			b, _ := json.Marshal(m)
			return string(b), nil
		}
		return "", nil
	}
	var lines []string
	var imgs []ImageRef
	for _, raw := range blocks {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		obj := jsonObj(m)
		switch obj.str("type") {
		case "text", "output_text":
			if t := obj.str("text"); t != "" {
				lines = append(lines, t)
			}
		case "image", "image_url":
			if ref, ok := p.storeImageBlock(obj); ok {
				imgs = append(imgs, ref)
			}
		}
	}
	return strings.Join(lines, "\n"), imgs
}

func (p *parserState) updateTodosFromInput(input jsonObj) {
	rawList := input.arr("todos")
	if len(rawList) == 0 {
		rawList = input.arr("steps")
	}
	if len(rawList) == 0 {
		return
	}
	next := make([]TodoItem, 0, len(rawList))
	for _, raw := range rawList {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		obj := jsonObj(m)
		content := firstNonEmptyStr(obj.str("content"), obj.str("title"), obj.str("subject"))
		if content == "" {
			continue
		}
		status := firstNonEmptyStr(obj.str("status"), "pending")
		next = append(next, TodoItem{
			Content:    clipText(redact.Text(content), 300),
			Status:     clipText(status, 40),
			ActiveForm: clipText(redact.Text(firstNonEmptyStr(obj.str("activeForm"), obj.str("active_form"))), 300),
		})
	}
	p.todos = next
}

func (p *parserState) appendTaskTodo(input jsonObj) {
	content := firstNonEmptyStr(input.str("subject"), input.str("content"), input.str("description"))
	if content == "" {
		return
	}
	p.todos = append(p.todos, TodoItem{
		Content:    clipText(redact.Text(content), 300),
		Status:     firstNonEmptyStr(input.str("status"), "pending"),
		ActiveForm: clipText(redact.Text(input.str("activeForm")), 300),
	})
}

func (p *parserState) patchTaskTodo(input jsonObj) {
	status := input.str("status")
	subject := input.str("subject")
	if len(p.todos) == 0 {
		return
	}
	if subject != "" {
		for i := range p.todos {
			if p.todos[i].Content == subject {
				if status != "" {
					p.todos[i].Status = status
				}
				return
			}
		}
	}
	if status != "" {
		p.todos[len(p.todos)-1].Status = status
	}
}

func (p *parserState) removeQueued(id string) {
	for i, q := range p.queued {
		if q.ID == id {
			p.queued = append(p.queued[:i], p.queued[i+1:]...)
			return
		}
	}
	if len(p.queued) > 0 {
		p.queued = p.queued[1:]
	}
}

func (p *parserState) pendingSubagentsSlice() []PendingSubagent {
	if len(p.subagentOrder) == 0 {
		return nil
	}
	out := make([]PendingSubagent, 0, len(p.subagentOrder))
	for _, id := range p.subagentOrder {
		if sa := p.subagents[id]; sa != nil {
			out = append(out, *sa)
		}
	}
	return out
}

func summarizeTool(name string, input jsonObj) string {
	path := firstNonEmptyStr(input.str("file_path"), input.str("path"), input.str("Path"))
	cmd := firstNonEmptyStr(input.str("command"), input.str("cmd"), input.str("CommandLine"))
	if path != "" {
		oldStr := firstNonEmptyStr(input.str("old_string"), input.str("oldText"), input.str("Target"))
		newStr := firstNonEmptyStr(input.str("new_string"), input.str("newText"), input.str("Replacement"))
		if oldStr != "" || newStr != "" {
			added := countLines(newStr)
			removed := countLines(oldStr)
			return fmt.Sprintf("%s (+%d -%d)", filepath.Base(path), added, removed)
		}
		return filepath.Base(path)
	}
	if cmd != "" {
		return clipText(cmd, 180)
	}
	if lang := input.str("language"); lang != "" && input.str("code") != "" {
		return fmt.Sprintf("%s cell (%d lines)", lang, countLines(input.str("code")))
	}
	return firstNonEmptyStr(input.str("pattern"), input.str("query"), input.str("Role"), input.str("description"), name)
}

func extractToolDiff(name string, input jsonObj) string {
	switch strings.ToLower(name) {
	case "edit", "multiedit", "edit_file":
		edits := input.arr("edits")
		if len(edits) == 0 {
			edits = input.arr("Edits")
		}
		if len(edits) == 0 {
			edits = []any{map[string]any(input)}
		}
		var hunks []string
		for _, raw := range edits {
			m, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			e := jsonObj(m)
			before := firstNonEmptyStr(e.str("old_string"), e.str("oldText"), e.str("Target"))
			after := firstNonEmptyStr(e.str("new_string"), e.str("newText"), e.str("Replacement"))
			if before != "" || after != "" {
				hunks = append(hunks, "-"+strings.ReplaceAll(before, "\n", "\n-")+"\n+"+strings.ReplaceAll(after, "\n", "\n+"))
			}
		}
		return strings.Join(hunks, "\n")
	case "apply_patch":
		return firstNonEmptyStr(input.str("patch"), input.str("input"))
	default:
		return ""
	}
}

func extractAskQuestionText(input jsonObj) string {
	if q := firstNonEmptyStr(input.str("question"), input.str("prompt")); q != "" {
		return clipText(redact.Text(q), 400)
	}
	if qs := input.arr("questions"); len(qs) > 0 {
		if m, ok := qs[0].(map[string]any); ok {
			return clipText(redact.Text(jsonObj(m).str("question")), 400)
		}
	}
	return "Waiting for user answer"
}

func extractSubagentConversationID(result string) string {
	trimmed := strings.TrimSpace(result)
	if trimmed == "" {
		return ""
	}
	var obj jsonObj
	if json.Unmarshal([]byte(trimmed), &obj) == nil {
		if cid := firstNonEmptyStr(obj.str("conversationId"), obj.str("conversation_id"), obj.str("id")); validLooseSessionID(cid) {
			return cid
		}
	}
	for _, key := range []string{"conversationId", "conversation_id"} {
		if idx := strings.Index(trimmed, key); idx >= 0 {
			rest := trimmed[idx+len(key):]
			rest = strings.TrimLeft(rest, `":= `)
			end := strings.IndexAny(rest, `",} \r\n`)
			if end < 0 {
				end = len(rest)
			}
			cand := strings.TrimSpace(rest[:end])
			if validLooseSessionID(cand) {
				return cand
			}
		}
	}
	return ""
}

func lineNeedsAgyFullBackfill(line []byte) bool {
	if !bytes.Contains(line, truncatedFieldsMarker) {
		return false
	}
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 {
		return false
	}
	var probe struct {
		TruncatedFields []json.RawMessage `json:"truncated_fields"`
	}
	if json.Unmarshal(trimmed, &probe) != nil {
		return false
	}
	return len(probe.TruncatedFields) > 0
}

func loadAgyFullTranscriptLines(ctx context.Context, fullPath string, neededLines map[int]struct{}) map[int]jsonObj {
	if fullPath == "" || len(neededLines) == 0 {
		return nil
	}
	maxNeeded := -1
	for lineIdx := range neededLines {
		if lineIdx > maxNeeded {
			maxNeeded = lineIdx
		}
	}
	if maxNeeded < 0 {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	f, info, err := OpenRegularUnderRoot(filepath.Dir(fullPath), filepath.Base(fullPath))
	if err != nil {
		return nil
	}
	defer f.Close()
	if info.Size() <= 0 || info.Size() > maxAgyFullTranscriptBytes {
		return nil
	}

	out := make(map[int]jsonObj, len(neededLines))
	idx := 0
	_, _ = ScanLinesRange(ctx, f, 0, info.Size(), func(_, _ int64, line []byte) bool {
		lineIdx := idx
		idx++
		if _, needed := neededLines[lineIdx]; needed {
			trimmed := bytes.TrimSpace(line)
			if len(trimmed) > 0 {
				var rec jsonObj
				if json.Unmarshal(trimmed, &rec) == nil {
					out[lineIdx] = rec
				}
			}
		}
		return lineIdx < maxNeeded
	})
	if len(out) == 0 {
		return nil
	}
	return out
}

const (
	maxInputMapKeys   = 12
	maxInputSliceLen  = 16
	maxInputStringLen = 2000
	maxInputDepth     = 12
)

func redactInputMap(input jsonObj) map[string]any {
	if len(input) == 0 {
		return nil
	}
	normalized, ok := normalizeJSONValue(map[string]any(input), 0).(map[string]any)
	if !ok || len(normalized) == 0 {
		return nil
	}
	redacted := redact.InputMap(normalized)
	bounded, _ := sanitizeAndBoundInputValue(redacted, 0).(map[string]any)
	if len(bounded) == 0 {
		return nil
	}
	return bounded
}

func normalizeJSONValue(v any, depth int) any {
	if depth >= maxInputDepth {
		return "[REDACTED DEPTH LIMIT]"
	}
	switch tv := v.(type) {
	case jsonObj:
		if tv == nil {
			return nil
		}
		out := make(map[string]any, len(tv))
		for k, item := range tv {
			out[k] = normalizeJSONValue(item, depth+1)
		}
		return out
	case map[string]any:
		if tv == nil {
			return nil
		}
		out := make(map[string]any, len(tv))
		for k, item := range tv {
			out[k] = normalizeJSONValue(item, depth+1)
		}
		return out
	case []any:
		if tv == nil {
			return nil
		}
		out := make([]any, len(tv))
		for i, item := range tv {
			out[i] = normalizeJSONValue(item, depth+1)
		}
		return out
	default:
		return v
	}
}

func sanitizeAndBoundInputValue(v any, depth int) any {
	if depth >= maxInputDepth {
		return "[REDACTED DEPTH LIMIT]"
	}
	switch tv := v.(type) {
	case string:
		return clipText(tv, maxInputStringLen)
	case bool, float64, int, int64, uint64, json.Number, nil:
		return tv
	case map[string]any:
		if len(tv) == 0 {
			return nil
		}
		keys := make([]string, 0, len(tv))
		for k := range tv {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		limit := min(len(keys), maxInputMapKeys)
		out := make(map[string]any, limit)
		for _, k := range keys[:limit] {
			item := tv[k]
			if isExtraSensitiveInputKey(k) {
				out[k] = maskExtraSensitiveValue(item)
				continue
			}
			sanitized := sanitizeAndBoundInputValue(item, depth+1)
			if sanitized != nil || item == nil {
				out[k] = sanitized
			}
		}
		if len(out) == 0 {
			return nil
		}
		return out
	case map[string]string:
		if len(tv) == 0 {
			return nil
		}
		keys := make([]string, 0, len(tv))
		for k := range tv {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		limit := min(len(keys), maxInputMapKeys)
		out := make(map[string]any, limit)
		for _, k := range keys[:limit] {
			item := tv[k]
			if isExtraSensitiveInputKey(k) {
				out[k] = maskExtraSensitiveValue(item)
				continue
			}
			out[k] = clipText(item, maxInputStringLen)
		}
		return out
	case []any:
		if len(tv) == 0 {
			return nil
		}
		limit := min(len(tv), maxInputSliceLen)
		out := make([]any, 0, limit)
		for _, item := range tv[:limit] {
			out = append(out, sanitizeAndBoundInputValue(item, depth+1))
		}
		return out
	case []string:
		if len(tv) == 0 {
			return nil
		}
		limit := min(len(tv), maxInputSliceLen)
		out := make([]any, 0, limit)
		for _, item := range tv[:limit] {
			out = append(out, clipText(item, maxInputStringLen))
		}
		return out
	default:
		return nil
	}
}

func isExtraSensitiveInputKey(name string) bool {
	normalized := strings.ToLower(strings.NewReplacer("-", "_", ".", "_").Replace(strings.TrimSpace(name)))
	switch normalized {
	case "pin", "pin_code", "pincode", "passcode", "passphrase", "otp", "otp_code", "mfa_code":
		return true
	}
	prefixed := "_" + normalized
	for _, suffix := range []string{"_pin", "_pin_code", "_pincode", "_passcode", "_passphrase", "_otp", "_otp_code", "_mfa_code", "_authorization"} {
		if strings.HasSuffix(prefixed, suffix) {
			return true
		}
	}
	return false
}

func maskExtraSensitiveValue(v any) any {
	if s, ok := v.(string); ok {
		if s == "" {
			return ""
		}
		if strings.HasPrefix(s, "[REDACTED") && strings.IndexByte(s, ']') == len(s)-1 {
			return s
		}
	}
	return "[REDACTED]"
}

func boundRedact(text string, maxBytes int) string {
	if text == "" {
		return ""
	}
	cleaned := redact.Text(text)
	if len(cleaned) > maxBytes {
		return redact.Tail(cleaned, maxBytes)
	}
	return cleaned
}

func clipText(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen]
}

func countLines(s string) int {
	if s == "" {
		return 0
	}
	return strings.Count(s, "\n") + 1
}

func firstNonEmptyStr(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func firstNonNil(values ...any) any {
	for _, v := range values {
		if v != nil {
			return v
		}
	}
	return nil
}

func firstPositive(values ...int64) int64 {
	for _, v := range values {
		if v > 0 {
			return v
		}
	}
	return 0
}

func toStringSlice(values []any) []string {
	out := make([]string, 0, len(values))
	for _, v := range values {
		if s, ok := v.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

// loadFileWithEnvFallback is unused; all disk reads route through OpenRegularUnderRoot.
var _ = os.ErrNotExist
