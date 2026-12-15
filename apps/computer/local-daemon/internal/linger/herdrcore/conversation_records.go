package herdrcore

import (
	"bytes"
	"context"
	"encoding/json"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

type transcriptObject map[string]any

func (o transcriptObject) text(key string) string {
	value, _ := o[key].(string)
	return value
}

func (o transcriptObject) object(key string) transcriptObject {
	value, _ := o[key].(map[string]any)
	return value
}

type timeline struct {
	items  []ConversationEntry
	calls  map[string]int
	offset int64
	part   int
}

func projectConversation(ctx context.Context, agent string, data []byte, offset int64) *Conversation {
	t := timeline{calls: make(map[string]int)}
	for line := range bytes.Lines(data) {
		if ctx.Err() != nil {
			return nil
		}
		// bytes.Lines includes the original LF or CRLF. Count even skipped
		// records so IDs keep the same file position as the tail advances.
		t.offset, t.part = offset, 0
		offset += int64(len(line))
		var record transcriptObject
		if json.Unmarshal(line, &record) != nil {
			continue
		}
		switch agent {
		case "claude":
			t.claude(record)
		case "codex":
			t.codex(record)
		case "pi":
			t.pi(record)
		}
	}
	if len(t.items) == 0 {
		return nil
	}
	start := len(t.items)
	budget := 96 << 10
	for start > 0 && len(t.items)-start < 80 {
		item := t.items[start-1]
		budget -= len(item.Text) + len(item.Name) + len(item.Result)
		if budget < 0 {
			break
		}
		start--
	}
	return &Conversation{Agent: agent, Entries: t.items[start:]}
}

func (t *timeline) add(kind, text, name string) {
	if kind != "tool" && strings.TrimSpace(text) == "" {
		return
	}
	id := strconv.FormatInt(t.offset, 10) + "." + strconv.Itoa(t.part)
	t.part++
	item := ConversationEntry{ID: id, Kind: kind, Name: clip(RedactSecrets(name), 120)}
	item.Text = item.boundedText(text)
	t.items = append(t.items, item)
}

func (entry *ConversationEntry) boundedText(text string) string {
	clean := RedactSecrets(text)
	if len(clean) > maxTailBytes {
		entry.Truncated = true
	}
	return redact.Tail(clean, maxTailBytes)
}

func editDiff(input transcriptObject) string {
	edits, _ := input["edits"].([]any)
	if len(edits) == 0 {
		edits = []any{map[string]any(input)}
	}
	var hunks []string
	for _, value := range edits {
		raw, _ := value.(map[string]any)
		edit := transcriptObject(raw)
		before := firstNonEmpty(edit.text("old_string"), edit.text("oldText"))
		after := firstNonEmpty(edit.text("new_string"), edit.text("newText"))
		if before != "" || after != "" {
			hunks = append(hunks, "-"+strings.ReplaceAll(before, "\n", "\n-")+"\n+"+strings.ReplaceAll(after, "\n", "\n+"))
		}
	}
	return strings.Join(hunks, "\n")
}

func patchFiles(patch string) string {
	var files []string
	for line := range strings.Lines(patch) {
		for _, header := range []string{"*** Update File: ", "*** Add File: ", "*** Delete File: "} {
			if file, ok := strings.CutPrefix(line, header); ok {
				files = append(files, strings.TrimSpace(file))
			}
		}
	}
	return strings.Join(files, ", ")
}

func (t *timeline) tool(id, name string, input transcriptObject) {
	if name == "" {
		return
	}
	if id != "" {
		t.calls[id] = len(t.items)
	}
	path := firstNonEmpty(input.text("file_path"), input.text("path"))
	command := firstNonEmpty(input.text("command"), input.text("cmd"))
	var patch string
	if name == "apply_patch" {
		patch = firstNonEmpty(input.text("patch"), input.text("input"))
		path = firstNonEmpty(path, patchFiles(patch))
	}
	t.add("tool", firstNonEmpty(command, path, input.text("pattern"), input.text("query")), name)
	switch name {
	case "Edit", "edit", "MultiEdit":
		t.add("diff", editDiff(input), path)
	case "Write", "write":
		t.add("code", input.text("content"), path)
	case "apply_patch":
		t.add("diff", patch, path)
	}
}

func (t *timeline) result(id string, content any) {
	index, ok := t.calls[id]
	if !ok {
		return
	}
	delete(t.calls, id)
	if text, ok := content.(string); ok {
		t.items[index].Result = t.items[index].boundedText(text)
		return
	}
	var lines []string
	blocks, _ := content.([]any)
	for _, value := range blocks {
		block, _ := value.(map[string]any)
		if block["type"] == "text" {
			lines = append(lines, transcriptObject(block).text("text"))
		}
	}
	t.items[index].Result = t.items[index].boundedText(strings.Join(lines, "\n"))
}

func (t *timeline) claude(record transcriptObject) {
	role := record.text("type")
	if (role != "user" && role != "assistant") || record["isMeta"] == true || record["isSidechain"] == true {
		return
	}
	message := record.object("message")
	t.blocks(role, message["content"])
}

func (t *timeline) pi(record transcriptObject) {
	if record.text("type") != "message" {
		return
	}
	message := record.object("message")
	switch role := message.text("role"); role {
	case "user", "assistant":
		t.blocks(role, message["content"])
	case "toolResult":
		t.result(message.text("toolCallId"), message["content"])
	}
}

func (t *timeline) blocks(role string, content any) {
	if text, ok := content.(string); ok {
		t.add(role, text, "")
		return
	}
	blocks, _ := content.([]any)
	for _, value := range blocks {
		raw, _ := value.(map[string]any)
		block := transcriptObject(raw)
		switch block.text("type") {
		case "text", "output_text":
			t.add(role, block.text("text"), "")
		case "tool_use":
			t.tool(block.text("id"), block.text("name"), block.object("input"))
		case "toolCall":
			t.tool(block.text("id"), block.text("name"), block.object("arguments"))
		case "tool_result":
			t.result(block.text("tool_use_id"), block["content"])
		}
	}
}

func (t *timeline) codex(record transcriptObject) {
	payload := record.object("payload")
	// response_item user content also contains injected context. The user_message
	// event is the actual prompt and must not be duplicated from that stream.
	if record.text("type") == "event_msg" && payload.text("type") == "user_message" {
		t.add("user", payload.text("message"), "")
	}
	if record.text("type") != "response_item" {
		return
	}
	switch payload.text("type") {
	case "message":
		if payload.text("role") == "assistant" {
			t.blocks("assistant", payload["content"])
		}
	case "function_call":
		var args transcriptObject
		_ = json.Unmarshal([]byte(payload.text("arguments")), &args)
		t.tool(payload.text("call_id"), payload.text("name"), args)
	case "custom_tool_call":
		t.tool(payload.text("call_id"), payload.text("name"), transcriptObject{"patch": payload.text("input")})
	case "function_call_output", "custom_tool_call_output":
		t.result(payload.text("call_id"), payload["output"])
	}
}
