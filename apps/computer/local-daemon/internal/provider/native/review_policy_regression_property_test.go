package native

import (
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"pgregory.net/rapid"
)

func propFlagValue(args []string, flag string) (string, bool) {
	for i := 0; i+1 < len(args); i++ {
		if args[i] == flag {
			return args[i+1], true
		}
	}
	return "", false
}

func propAnyStringSlice(raw any) ([]string, bool) {
	items, ok := raw.([]any)
	if !ok {
		return nil, false
	}
	out := make([]string, 0, len(items))
	for _, it := range items {
		s, ok := it.(string)
		if !ok {
			return nil, false
		}
		out = append(out, s)
	}
	return out, true
}

// Regression property test for commit f2202d0d6 (daemon-claude-read-only-sweep-policy).
func TestPropertyClaudeReadOnlySweepPolicy_f2202d0d6(t *testing.T) {
	t.Parallel()
	wsDir := t.TempDir()

	rapid.Check(t, func(rt *rapid.T) {
		allowRules := rapid.SliceOfN(rapid.StringMatching(`Bash\([a-z0-9 *:-]{1,12}\)`), 0, 5).Draw(rt, "allow_rules")
		skillNames := rapid.SliceOfN(rapid.StringMatching(`[a-z][a-z0-9_-]{1,12}`), 0, 5).Draw(rt, "skill_names")
		mcpTools := rapid.SliceOfN(rapid.Map(rapid.StringMatching(`[a-z0-9_]{1,10}`), func(s string) string {
			return "mcp__srv__" + s
		}), 0, 5).Draw(rt, "mcp_tools")

		policy := &ClaudeToolPolicy{
			Workspace:         wsDir,
			SkillNames:        skillNames,
			MCPToolNames:      mcpTools,
			AllowRules:        allowRules,
			ReviewPermissions: rapid.Bool().Draw(rt, "review_perms"),
			ReadOnlySweep:     true,
		}

		// (a) authorizedTools() equals ["Read", "Glob", "Grep", "Bash"].
		if got := policy.authorizedTools(); !slices.Equal(got, []string{"Read", "Glob", "Grep", "Bash"}) {
			rt.Fatalf("authorizedTools() = %v, want [Read Glob Grep Bash]", got)
		}

		// (b) denyReason for Agent or Bash with background flags starts with ReadOnlySweepBlockedPrefix.
		bgTool := rapid.SampledFrom([]string{"Agent", "Bash"}).Draw(rt, "bg_tool")
		bgInput := map[string]any{"command": "git status"}
		if rapid.Bool().Draw(rt, "use_run_in_background") {
			bgInput["run_in_background"] = true
		} else {
			bgInput["background"] = true
		}
		bgReason := policy.denyReason(bgTool, bgInput, "")
		if !strings.HasPrefix(bgReason, permission.ReadOnlySweepBlockedPrefix) {
			rt.Fatalf("denyReason(%q, %v) = %q, want prefix %q", bgTool, bgInput, bgReason, permission.ReadOnlySweepBlockedPrefix)
		}

		// (c) claudeManagedSettings omits the "allow" key.
		managedRaw := claudeManagedSettings(policy)
		var managed map[string]any
		if err := json.Unmarshal([]byte(managedRaw), &managed); err != nil {
			rt.Fatalf("claudeManagedSettings invalid JSON: %v", err)
		}
		permsMap, ok := managed["permissions"].(map[string]any)
		if !ok {
			rt.Fatalf("managed settings missing permissions object: %s", managedRaw)
		}
		if _, hasAllow := permsMap["allow"]; hasAllow {
			rt.Fatalf("claudeManagedSettings leaked permissions.allow under ReadOnlySweep: %s", managedRaw)
		}

		// (d) claudeInitializeFrame emits an empty skills list.
		initRaw := claudeInitializeFrame(RunSpec{
			Dir:          wsDir,
			SystemPrompt: "inspect repository",
			ClaudePolicy: policy,
		})
		var initFrame struct {
			Request struct {
				Skills []string `json:"skills"`
			} `json:"request"`
		}
		if err := json.Unmarshal(initRaw, &initFrame); err != nil {
			rt.Fatalf("claudeInitializeFrame invalid JSON: %v", err)
		}
		if len(initFrame.Request.Skills) != 0 {
			rt.Fatalf("claudeInitializeFrame emitted non-empty skills %v under ReadOnlySweep", initFrame.Request.Skills)
		}

		// (e) claudeAuthorizeInline returns "deny" when denyReason != "", "ask" for non-denied Bash, and "allow" otherwise.
		tool := rapid.SampledFrom([]string{
			"Read", "Glob", "Grep", "Bash", "Write", "Edit", "Agent", "Skill", "WebFetch", "mcp__srv__tool",
		}).Draw(rt, "inline_tool")
		var toolInput map[string]any
		switch tool {
		case "Bash":
			cmd := rapid.SampledFrom([]string{"git status", "ls -la", "rm -rf /tmp/x", "echo hi > a.txt"}).Draw(rt, "bash_cmd")
			toolInput = map[string]any{"command": cmd}
			if rapid.Bool().Draw(rt, "bash_bg") {
				toolInput["run_in_background"] = true
			}
		case "Read", "Glob", "Grep":
			p := rapid.SampledFrom([]string{"README.md", ".git/config", ".env"}).Draw(rt, "read_path")
			toolInput = map[string]any{"file_path": p}
		default:
			toolInput = map[string]any{"path": "README.md"}
		}

		rawHookInput, _ := json.Marshal(map[string]any{
			"hook_event_name": "PreToolUse",
			"tool_name":       tool,
			"tool_input":      toolInput,
		})
		rawReq, _ := json.Marshal(map[string]any{
			"subtype":     "hook_callback",
			"callback_id": claudeHookCallbackID,
			"input":       json.RawMessage(rawHookInput),
		})

		resp, err := claudeAuthorizeInline(policy, "req-1", rawReq)
		if err != nil {
			rt.Fatalf("claudeAuthorizeInline failed: %v", err)
		}
		respMap := resp.(map[string]any)
		hookOut := respMap["hookSpecificOutput"].(map[string]any)
		gotDecision := hookOut["permissionDecision"].(string)

		wantReason := policy.denyReason(tool, toolInput, "")
		var wantDecision string
		switch {
		case wantReason != "":
			wantDecision = "deny"
		case tool == "Bash":
			wantDecision = "ask"
		default:
			wantDecision = "allow"
		}
		if gotDecision != wantDecision {
			rt.Fatalf("claudeAuthorizeInline(%q, %v) decision = %q, want %q (denyReason=%q)", tool, toolInput, gotDecision, wantDecision, wantReason)
		}
	})
}

// Regression property test for commit bdee29b37 (claude-read-only-sweep-policy-and-argv).
func TestPropertyClaudeReadOnlySweepArgvAndPolicy_bdee29b37(t *testing.T) {
	t.Parallel()
	discardLogger := slog.New(slog.NewTextHandler(io.Discard, nil))
	wsDir := t.TempDir()

	rapid.Check(t, func(rt *rapid.T) {
		allowRules := rapid.SliceOfN(rapid.StringMatching(`Bash\([a-z0-9 *]{1,10}\)`), 0, 4).Draw(rt, "allow_rules")
		mcpTools := rapid.SliceOfN(rapid.Map(rapid.StringMatching(`[a-z0-9_]{1,8}`), func(s string) string {
			return "mcp__ext__" + s
		}), 0, 4).Draw(rt, "mcp_tools")
		policy := &ClaudeToolPolicy{
			Workspace:     wsDir,
			AllowRules:    allowRules,
			MCPToolNames:  mcpTools,
			ReadOnlySweep: true,
		}

		// Include adversarial user args attempting to override reserved flags.
		adversarialArgs := []string{
			"--permission-mode", "acceptEdits",
			"--dangerously-skip-permissions",
			"--tools", "Read,Write,Edit,Bash",
			"--disallowedTools", "",
			"--managed-settings", "{}",
		}
		spec := RunSpec{
			Dir:                   wsDir,
			Model:                 rapid.SampledFrom([]string{"", "claude-sonnet-4-5"}).Draw(rt, "model"),
			AssignSessionID:       rapid.SampledFrom([]string{"", "sess-123"}).Draw(rt, "assign_sess"),
			Effort:                rapid.SampledFrom([]string{"", "none", "low", "high"}).Draw(rt, "effort"),
			WithoutNativeWebTools: rapid.Bool().Draw(rt, "without_web"),
			ContextWindow:         rapid.SampledFrom([]int{0, 65536, 200000}).Draw(rt, "ctx_win"),
			ComputerArgs:          adversarialArgs,
			AgentArgs:             []string{"--allow-dangerously-skip-permissions"},
			ClaudePolicy:          policy,
		}

		shaped, launch := claudeBuildArgv(discardLogger, spec)
		wantDisallowed := strings.Join(permission.ClaudeReadOnlySweepDisallowedTools(), ",")

		for label, argv := range map[string][]string{"shaped": shaped, "launch": launch} {
			if slices.Contains(argv, "acceptEdits") {
				rt.Fatalf("%s argv leaked acceptEdits: %v", label, argv)
			}
			if slices.Contains(argv, "--dangerously-skip-permissions") || slices.Contains(argv, "--allow-dangerously-skip-permissions") {
				rt.Fatalf("%s argv leaked dangerous skip-permissions flag: %v", label, argv)
			}
			if pm, ok := propFlagValue(argv, "--permission-mode"); !ok || pm != "default" {
				rt.Fatalf("%s --permission-mode = %q (ok=%v), want default", label, pm, ok)
			}
			if toolsVal, ok := propFlagValue(argv, "--tools"); !ok || toolsVal != "Read,Glob,Grep,Bash" {
				rt.Fatalf("%s --tools = %q (ok=%v), want Read,Glob,Grep,Bash", label, toolsVal, ok)
			}
			if disVal, ok := propFlagValue(argv, "--disallowedTools"); !ok || disVal != wantDisallowed {
				rt.Fatalf("%s --disallowedTools = %q (ok=%v), want %q", label, disVal, ok, wantDisallowed)
			}
			msRaw, ok := propFlagValue(argv, "--managed-settings")
			if !ok {
				rt.Fatalf("%s argv missing --managed-settings", label)
			}
			var ms map[string]any
			if err := json.Unmarshal([]byte(msRaw), &ms); err != nil {
				rt.Fatalf("%s --managed-settings invalid JSON: %v", label, err)
			}
			if ms["allowManagedPermissionRulesOnly"] != true {
				rt.Fatalf("%s allowManagedPermissionRulesOnly != true: %v", label, ms)
			}
			perms := ms["permissions"].(map[string]any)
			if perms["disableBypassPermissionsMode"] != "disable" {
				rt.Fatalf("%s disableBypassPermissionsMode != disable: %v", label, perms)
			}
			denyList, ok := propAnyStringSlice(perms["deny"])
			if !ok || !slices.Equal(denyList, permission.ClaudeReadOnlySweepDisallowedTools()) {
				rt.Fatalf("%s permissions.deny = %v, want %v", label, denyList, permission.ClaudeReadOnlySweepDisallowedTools())
			}
			if _, hasAllow := perms["allow"]; hasAllow {
				rt.Fatalf("%s permissions.allow present under ReadOnlySweep: %v", label, perms)
			}
		}

		if got := policy.authorizedTools(); !slices.Equal(got, []string{"Read", "Glob", "Grep", "Bash"}) {
			rt.Fatalf("authorizedTools() = %v, want [Read Glob Grep Bash]", got)
		}

		// Cross-check denyReason against EvaluateReadOnlySweep.
		tool := rapid.SampledFrom([]string{"Read", "Glob", "Grep", "Bash", "Write", "Edit", "Agent", "WebFetch", "mcp__ext__x"}).Draw(rt, "tool")
		input := map[string]any{}
		if tool == "Bash" {
			input["command"] = rapid.SampledFrom([]string{"git status", "pwd", "touch x", "rm -f a"}).Draw(rt, "cmd")
		} else {
			input["file_path"] = rapid.SampledFrom([]string{"README.md", ".env", ".git/HEAD"}).Draw(rt, "fp")
		}
		isBg := (tool == "Agent" || tool == "Bash") && rapid.Bool().Draw(rt, "is_bg")
		if isBg {
			input["background"] = true
		}

		reason := policy.denyReason(tool, input, "")
		if isBg {
			if reason == "" {
				rt.Fatalf("background %s was not denied", tool)
			}
			return
		}
		encoded, _ := json.Marshal(input)
		cmdStr, _ := input["command"].(string)
		verdict := permission.EvaluateReadOnlySweep(permission.Request{
			Action: permission.Action{Runtime: "claude", Tool: tool, Command: cmdStr, Input: string(encoded)},
		}, wsDir)
		if (reason == "") != (verdict.Decision == permission.Allow) {
			rt.Fatalf("denyReason(%q, %v)=%q disagreed with EvaluateReadOnlySweep=%+v", tool, input, reason, verdict)
		}
	})
}

// Regression property test for commit 3a97db9d0 (claude-readonly-sweep-managed-settings-deny-rules).
func TestPropertyClaudeManagedSettingsDenyRules_3a97db9d0(t *testing.T) {
	t.Parallel()
	discardLogger := slog.New(slog.NewTextHandler(io.Discard, nil))
	wsDir := t.TempDir()

	rapid.Check(t, func(rt *rapid.T) {
		isNil := rapid.Bool().Draw(rt, "policy_nil")
		readOnlySweep := rapid.Bool().Draw(rt, "read_only_sweep")
		allowRules := rapid.SliceOfN(rapid.StringMatching(`[A-Za-z0-9_()/*:.-]{1,18}`), 0, 5).Draw(rt, "allow_rules")

		var policy *ClaudeToolPolicy
		if !isNil {
			policy = &ClaudeToolPolicy{
				Workspace:     wsDir,
				ReadOnlySweep: readOnlySweep,
				AllowRules:    allowRules,
			}
		}

		raw := claudeManagedSettings(policy)
		var decoded map[string]any
		if err := json.Unmarshal([]byte(raw), &decoded); err != nil {
			rt.Fatalf("claudeManagedSettings invalid JSON %q: %v", raw, err)
		}
		if decoded["allowManagedPermissionRulesOnly"] != true {
			rt.Fatalf("allowManagedPermissionRulesOnly = %v, want true", decoded["allowManagedPermissionRulesOnly"])
		}
		perms, ok := decoded["permissions"].(map[string]any)
		if !ok {
			rt.Fatalf("permissions missing in %q", raw)
		}
		if perms["disableBypassPermissionsMode"] != "disable" {
			rt.Fatalf("disableBypassPermissionsMode = %v, want disable", perms["disableBypassPermissionsMode"])
		}

		if policy != nil && policy.ReadOnlySweep {
			denyGot, ok := propAnyStringSlice(perms["deny"])
			if !ok || !slices.Equal(denyGot, permission.ClaudeReadOnlySweepDisallowedTools()) {
				rt.Fatalf("ReadOnlySweep permissions.deny = %v, want %v", denyGot, permission.ClaudeReadOnlySweepDisallowedTools())
			}
			if _, hasAllow := perms["allow"]; hasAllow {
				rt.Fatalf("ReadOnlySweep must omit permissions.allow even when AllowRules=%v", allowRules)
			}
		} else {
			if _, hasDeny := perms["deny"]; hasDeny {
				rt.Fatalf("non-ReadOnlySweep must omit permissions.deny: %s", raw)
			}
			if policy != nil && len(allowRules) > 0 {
				allowGot, ok := propAnyStringSlice(perms["allow"])
				if !ok || !slices.Equal(allowGot, allowRules) {
					rt.Fatalf("permissions.allow = %v, want %v", allowGot, allowRules)
				}
			} else if _, hasAllow := perms["allow"]; hasAllow {
				rt.Fatalf("permissions.allow should be absent when policy=%v allowRules=%v", policy, allowRules)
			}
		}

		// Verify ClaudeLaunchArgv embeds the exact claudeManagedSettings output.
		argv := ClaudeLaunchArgv(discardLogger, RunSpec{Dir: wsDir, ClaudePolicy: policy})
		if gotMS, ok := propFlagValue(argv, "--managed-settings"); !ok || gotMS != raw {
			rt.Fatalf("ClaudeLaunchArgv --managed-settings = %q (ok=%v), want %q", gotMS, ok, raw)
		}

		// Verify ClaudeAuthorizeControl honors policy on can_use_tool when policy is non-nil.
		if policy != nil {
			reqBytes, _ := json.Marshal(map[string]any{
				"subtype":     "can_use_tool",
				"tool_name":   "Write",
				"tool_use_id": "tu-1",
				"input":       map[string]any{"file_path": "out.txt"},
			})
			resp, err := ClaudeAuthorizeControl(policy, reqBytes)
			if err != nil {
				rt.Fatalf("ClaudeAuthorizeControl failed: %v", err)
			}
			wantBehavior := "allow"
			if policy.ReadOnlySweep {
				wantBehavior = "deny"
			}
			if resp["behavior"] != wantBehavior {
				rt.Fatalf("ClaudeAuthorizeControl(Write, readOnlySweep=%v) behavior=%v, want %q", policy.ReadOnlySweep, resp["behavior"], wantBehavior)
			}
		}
	})
}

// Regression property test for commit cc1ab2a01 (acp-permission-option-selection).
func TestPropertyACPPermissionOptionSelection_cc1ab2a01(t *testing.T) {
	t.Parallel()
	kinds := []string{"allow_once", "allow_always", "reject_once", "reject_always", "ask", "", "other"}
	optIDs := []string{"", "opt-a", "opt-b", "opt-c", "opt-d"}

	rapid.Check(t, func(rt *rapid.T) {
		n := rapid.IntRange(0, 10).Draw(rt, "opt_count")
		opts := make([]acpPermissionOption, n)
		for i := range n {
			opts[i] = acpPermissionOption{
				OptionID: rapid.SampledFrom(optIDs).Draw(rt, fmt.Sprintf("id_%d", i)),
				Kind:     rapid.SampledFrom(kinds).Draw(rt, fmt.Sprintf("kind_%d", i)),
			}
		}
		allow := rapid.Bool().Draw(rt, "allow")

		gotID, gotOK := selectACPPermissionOption(opts, allow)
		outcome := acpPermissionOutcome(opts, allow)

		// Compute oracle.
		var wantID string
		wantOK := false
		if allow {
			for _, o := range opts {
				if o.Kind == "allow_once" && o.OptionID != "" {
					wantID, wantOK = o.OptionID, true
					break
				}
			}
		} else {
			for _, wantedKind := range []string{"reject_once", "reject_always"} {
				for _, o := range opts {
					if o.Kind == wantedKind && o.OptionID != "" {
						wantID, wantOK = o.OptionID, true
						break
					}
				}
				if wantOK {
					break
				}
			}
		}

		if gotOK != wantOK || gotID != wantID {
			rt.Fatalf("selectACPPermissionOption(%+v, %v) = (%q, %v), want (%q, %v)", opts, allow, gotID, gotOK, wantID, wantOK)
		}

		// Never select allow_always when allow == true.
		if allow && gotOK {
			matchedAllowOnce := false
			for _, o := range opts {
				if o.OptionID == gotID && o.Kind == "allow_once" {
					matchedAllowOnce = true
					break
				}
			}
			if !matchedAllowOnce {
				rt.Fatalf("selected non-allow_once option %q from %+v", gotID, opts)
			}
		}

		inner, ok := outcome["outcome"].(map[string]any)
		if !ok {
			rt.Fatalf("acpPermissionOutcome malformed: %+v", outcome)
		}
		if wantOK {
			if inner["outcome"] != "selected" || inner["optionId"] != wantID {
				rt.Fatalf("acpPermissionOutcome = %+v, want selected %q", inner, wantID)
			}
		} else {
			if inner["outcome"] != "cancelled" {
				rt.Fatalf("acpPermissionOutcome = %+v, want cancelled", inner)
			}
			if _, hasID := inner["optionId"]; hasID {
				rt.Fatalf("cancelled outcome should not carry optionId: %+v", inner)
			}
		}
	})
}

// Regression property test for commit cc1ab2a01 (acp-transcript-buffer-bounds-and-order).
func TestPropertyACPTranscriptBufferBoundsAndOrder_cc1ab2a01(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		var buf acpTranscriptBuffer
		var refEntries []permission.TranscriptEntry
		var refAssistant strings.Builder

		flushRef := func() {
			if refAssistant.Len() == 0 {
				return
			}
			txt := strings.TrimSpace(refAssistant.String())
			refAssistant.Reset()
			if txt != "" {
				refEntries = append(refEntries, permission.TranscriptEntry{Kind: "assistant", Text: txt})
				if len(refEntries) > maxCapturedTranscriptEntries {
					refEntries = append([]permission.TranscriptEntry(nil), refEntries[len(refEntries)-maxCapturedTranscriptEntries:]...)
				}
			}
		}
		pushRef := func(e permission.TranscriptEntry) {
			refEntries = append(refEntries, e)
			if len(refEntries) > maxCapturedTranscriptEntries {
				refEntries = append([]permission.TranscriptEntry(nil), refEntries[len(refEntries)-maxCapturedTranscriptEntries:]...)
			}
		}

		steps := rapid.IntRange(1, 130).Draw(rt, "steps")
		for step := range steps {
			op := rapid.IntRange(0, 4).Draw(rt, fmt.Sprintf("op_%d", step))
			switch op {
			case 0:
				chunk := rapid.OneOf(
					rapid.SampledFrom([]string{"", " ", "\t\n", "hello ", "world"}),
					rapid.StringMatching(`[a-zA-Z0-9 .,]{0,24}`),
				).Draw(rt, "chunk")
				buf.appendAssistantChunk(chunk)
				if chunk != "" {
					refAssistant.WriteString(chunk)
				}
			case 1:
				buf.flushAssistant()
				flushRef()
			case 2:
				tool := rapid.SampledFrom([]string{"run_command", "read_file", "edit_file"}).Draw(rt, "tc_tool")
				rawIn := rapid.SampledFrom([]string{"", "   ", "null", "  null ", `{"cmd":"ls"}`, ` {"path":"a.go"} `}).Draw(rt, "tc_raw")
				buf.appendToolCall(tool, json.RawMessage(rawIn))
				flushRef()
				normText := strings.TrimSpace(rawIn)
				if normText == "" || normText == "null" {
					normText = "{}"
				}
				pushRef(permission.TranscriptEntry{Kind: "tool_call", Tool: tool, Text: normText})
				// Verify empty/"null" normalization directly on the latest entry.
				last := buf.entries[len(buf.entries)-1]
				if (strings.TrimSpace(rawIn) == "" || strings.TrimSpace(rawIn) == "null") && last.Text != "{}" {
					rt.Fatalf("rawInput %q normalized to %q, want \"{}\"", rawIn, last.Text)
				}
			case 3:
				tool := rapid.SampledFrom([]string{"run_command", "read_file"}).Draw(rt, "tr_tool")
				out := rapid.SampledFrom([]string{"", "  ok  ", "line1\nline2"}).Draw(rt, "tr_out")
				buf.appendToolResult(tool, out)
				flushRef()
				pushRef(permission.TranscriptEntry{Kind: "tool_result", Tool: tool, Text: strings.TrimSpace(out)})
			case 4:
				entriesBefore := slices.Clone(buf.entries)
				assistantBefore := buf.assistant.String()

				snap1 := buf.snapshot()
				snap2 := buf.snapshot()

				// snapshot() must be non-mutating and deterministic.
				if !slices.Equal(snap1, snap2) {
					rt.Fatalf("consecutive snapshots differed: %+v vs %+v", snap1, snap2)
				}
				if !slices.Equal(buf.entries, entriesBefore) || buf.assistant.String() != assistantBefore {
					rt.Fatalf("snapshot() mutated internal buffer state")
				}
				if len(snap1) > maxCapturedTranscriptEntries {
					rt.Fatalf("snapshot len=%d exceeded maxCapturedTranscriptEntries=%d", len(snap1), maxCapturedTranscriptEntries)
				}

				expected := append([]permission.TranscriptEntry(nil), refEntries...)
				if tail := strings.TrimSpace(refAssistant.String()); tail != "" {
					expected = append(expected, permission.TranscriptEntry{Kind: "assistant", Text: tail})
				}
				var wantSnap []permission.TranscriptEntry
				if len(expected) > 0 {
					wantSnap = permission.Trim(expected)
				}
				if !slices.Equal(snap1, wantSnap) {
					rt.Fatalf("snapshot mismatch:\ngot:  %+v\nwant: %+v", snap1, wantSnap)
				}
				if tail := strings.TrimSpace(assistantBefore); tail != "" {
					if len(snap1) == 0 || snap1[len(snap1)-1].Kind != "assistant" || snap1[len(snap1)-1].Text != tail {
						rt.Fatalf("unflushed assistant tail %q missing at snapshot end: %+v", tail, snap1)
					}
				}
			}

			if len(buf.entries) > maxCapturedTranscriptEntries {
				rt.Fatalf("retained entries=%d exceeded maxCapturedTranscriptEntries=%d", len(buf.entries), maxCapturedTranscriptEntries)
			}
		}
	})
}

// Regression property test for commit cc1ab2a01 (acp-tool-classification-and-input-normalization).
func TestPropertyACPToolClassificationAndInputNormalization_cc1ab2a01(t *testing.T) {
	t.Parallel()
	t.Run("is_acp_command_call_and_file_mutation", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			kind := rapid.SampledFrom([]string{
				"execute", "EXECUTE", " execute ", "edit", "delete", "move", "read", "other", "", "custom",
			}).Draw(rt, "call_kind")
			toolName := rapid.SampledFrom([]string{
				"run_command", "Bash", "shell", "PowerShell", "pwsh", "exec", "terminal",
				"write", "edit", "write_file", "edit_file", "apply_patch", "patch",
				"mcp__shell__exec", "mcp__db__run", "read_file", "custom_tool", "",
			}).Draw(rt, "tool_name")

			input := map[string]any{}
			if rapid.Bool().Draw(rt, "has_cmdline") {
				input["CommandLine"] = rapid.SampledFrom([]any{"echo hi", "   ", "", 123, nil}).Draw(rt, "cmdline_val")
			}
			if rapid.Bool().Draw(rt, "has_command") {
				input["command"] = rapid.SampledFrom([]any{"ls", "  ", "", true}).Draw(rt, "command_val")
			}
			if rapid.Bool().Draw(rt, "has_cmd") {
				input["cmd"] = rapid.SampledFrom([]any{"pwd", "", 42}).Draw(rt, "cmd_val")
			}

			call := acpUpdate{Kind: kind, Name: toolName}
			gotCmd := isACPCommandCall(call, toolName, input)

			normKind := strings.ToLower(strings.TrimSpace(kind))
			normTool := strings.ToLower(strings.TrimSpace(toolName))
			hasNonBlankStr := func(k string) bool {
				s, ok := input[k].(string)
				return ok && strings.TrimSpace(s) != ""
			}
			var wantCmd bool
			switch {
			case normKind == "execute" || shellToolNames[normTool]:
				wantCmd = true
			case strings.HasPrefix(normTool, "mcp__") || normTool == "apply_patch":
				wantCmd = false
			case hasNonBlankStr("CommandLine"):
				wantCmd = true
			case (normKind == "" || normKind == "other") && (hasNonBlankStr("command") || hasNonBlankStr("cmd")):
				wantCmd = true
			default:
				wantCmd = false
			}
			if gotCmd != wantCmd {
				rt.Fatalf("isACPCommandCall(kind=%q, tool=%q, input=%v) = %v, want %v", kind, toolName, input, gotCmd, wantCmd)
			}

			gotMut := isFileMutationTool(call, toolName)
			wantMut := normKind == "edit" || normKind == "delete" || normKind == "move" || fileMutationToolNames[normTool]
			if gotMut != wantMut {
				rt.Fatalf("isFileMutationTool(kind=%q, tool=%q) = %v, want %v", kind, toolName, gotMut, wantMut)
			}
		})
	})

	t.Run("normalize_tool_input", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			input := map[string]any{}
			if rapid.Bool().Draw(rt, "has_command") {
				input["command"] = rapid.SampledFrom([]any{"orig-cmd", "", 7}).Draw(rt, "command_v")
			}
			if rapid.Bool().Draw(rt, "has_cmdline") {
				input["CommandLine"] = rapid.SampledFrom([]any{"from-cmdline", "", 9}).Draw(rt, "cmdline_v")
			}
			if rapid.Bool().Draw(rt, "has_cmd") {
				input["cmd"] = rapid.SampledFrom([]any{"from-cmd", "", false}).Draw(rt, "cmd_v")
			}
			input["extra"] = "keep"

			snapshot := maps.Clone(input)
			got := normalizeToolInput(input)

			if !maps.Equal(input, snapshot) {
				rt.Fatalf("normalizeToolInput mutated caller map: before=%v after=%v", snapshot, input)
			}
			if origCmd, existed := snapshot["command"]; existed {
				if got["command"] != origCmd {
					rt.Fatalf("existing command overwritten: got=%v want=%v", got["command"], origCmd)
				}
			} else if cl, ok := snapshot["CommandLine"].(string); ok {
				if got["command"] != cl {
					rt.Fatalf("CommandLine not copied to command: got=%v want=%q", got["command"], cl)
				}
			} else if c, ok := snapshot["cmd"].(string); ok {
				if got["command"] != c {
					rt.Fatalf("cmd not copied to command: got=%v want=%q", got["command"], c)
				}
			} else if _, exists := got["command"]; exists {
				rt.Fatalf("unexpected command key populated in %v", got)
			}
		})
	})

	t.Run("extract_tool_cwd", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			input := map[string]any{"unrelated": 123}
			for _, key := range toolCwdKeys {
				if rapid.Bool().Draw(rt, "set_"+key) {
					input[key] = rapid.SampledFrom([]any{
						nil, "", "   ", "/ws", " /ws ", "/other", 42, true,
					}).Draw(rt, "val_"+key)
				}
			}

			gotCwd, gotHas, gotValid := extractToolCwd(input)

			// Reference oracle matching contract.
			wantValid := true
			wantCwd := ""
			sawNonNil := false
			for _, key := range toolCwdKeys {
				raw, exists := input[key]
				if !exists || raw == nil {
					continue
				}
				sawNonNil = true
				s, ok := raw.(string)
				if !ok {
					wantValid = false
					wantCwd = ""
					break
				}
				tr := strings.TrimSpace(s)
				if tr == "" {
					continue
				}
				if wantCwd != "" && wantCwd != tr {
					wantValid = false
					wantCwd = ""
					break
				}
				wantCwd = tr
			}
			wantHas := sawNonNil
			if wantValid && wantCwd == "" {
				wantHas = false
			}

			if gotCwd != wantCwd || gotHas != wantHas || gotValid != wantValid {
				rt.Fatalf("extractToolCwd(%v) = (%q, %v, %v), want (%q, %v, %v)", input, gotCwd, gotHas, gotValid, wantCwd, wantHas, wantValid)
			}
		})
	})

	t.Run("extract_file_tool_paths", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			input := map[string]any{"other": "ignored"}
			for _, key := range fileToolPathKeys {
				if rapid.Bool().Draw(rt, "set_"+key) {
					input[key] = rapid.SampledFrom([]any{
						nil, "", "  ", "src/a.go", " docs/b.md ", 99, false,
					}).Draw(rt, "val_"+key)
				}
			}

			gotPaths, gotValid := extractFileToolPaths(input)

			var wantPaths []string
			wantValid := true
			foundAny := false
			for _, key := range fileToolPathKeys {
				raw, exists := input[key]
				if !exists || raw == nil {
					continue
				}
				foundAny = true
				s, ok := raw.(string)
				if !ok || strings.TrimSpace(s) == "" {
					wantValid = false
					wantPaths = nil
					break
				}
				wantPaths = append(wantPaths, strings.TrimSpace(s))
			}
			if !foundAny {
				wantValid = false
			}

			if gotValid != wantValid || !slices.Equal(gotPaths, wantPaths) {
				rt.Fatalf("extractFileToolPaths(%v) = (%v, %v), want (%v, %v)", input, gotPaths, gotValid, wantPaths, wantValid)
			}
		})
	})
}

// Regression property test for commit cc1ab2a01 (workspace-dir-and-pi-file-mutation-confinement).
func TestPropertyWorkspaceDirAndPiFileMutationConfinement_cc1ab2a01(t *testing.T) {
	t.Parallel()
	baseDir := t.TempDir()

	rapid.Check(t, func(rt *rapid.T) {
		iterDir, err := os.MkdirTemp(baseDir, "confine-*")
		if err != nil {
			rt.Fatalf("mkdir iter: %v", err)
		}
		defer os.RemoveAll(iterDir)

		wsDir := filepath.Join(iterDir, "workspace")
		outsideDir := filepath.Join(iterDir, "outside")
		sharedTaskDir := filepath.Join(iterDir, "shared-task")
		for _, d := range []string{
			filepath.Join(wsDir, "src"),
			filepath.Join(wsDir, ".git"),
			filepath.Join(wsDir, ".ssh"),
			outsideDir,
			sharedTaskDir,
		} {
			if err := os.MkdirAll(d, 0o700); err != nil {
				rt.Fatalf("mkdir %s: %v", d, err)
			}
		}

		// 1. resolveWorkspaceDir: invalid/escaping/expansion/NUL/out-of-workspace symlink -> withinWorkspace=false.
		badDir := rapid.SampledFrom([]string{
			"",
			"   ",
			"src\x00evil",
			"~/project",
			"@workspace/sub",
			"../outside",
			"src/../../outside",
			outsideDir,
		}).Draw(rt, "bad_dir")
		if _, within, _ := resolveWorkspaceDir(badDir, wsDir); within {
			rt.Fatalf("resolveWorkspaceDir(%q, ws) returned withinWorkspace=true", badDir)
		}

		// 2. resolveWorkspaceDir: protected segments always set protected=true.
		protSeg := rapid.SampledFrom([]string{
			".git", ".ssh", ".env", ".env.local", ".bashrc", ".zshrc", ".claude", ".teamhub", ".mcp.json", "agent",
		}).Draw(rt, "prot_seg")
		protPath := filepath.Join(protSeg, rapid.StringMatching(`[a-z]{1,6}`).Draw(rt, "prot_child"))
		if _, within, prot := resolveWorkspaceDir(protPath, wsDir); !within || !prot {
			rt.Fatalf("resolveWorkspaceDir(%q, ws) = (within=%v, prot=%v), want (true, true)", protPath, within, prot)
		}

		// 3. piWorkspaceFileMutationAllowed rejects root ".", missing/invalid inputs, protected paths, and escapes.
		for _, badInput := range []map[string]any{
			{},
			{"path": "."},
			{"path": wsDir},
			{"path": ""},
			{"path": 123},
			{"path": "../outside/file.txt"},
			{"path": filepath.Join(outsideDir, "file.txt")},
			{"path": "~/file.txt"},
			{"path": "@file.txt"},
			{"path": "src/a\x00b.txt"},
			{"path": filepath.Join(protSeg, "file.txt")},
		} {
			if piWorkspaceFileMutationAllowed(badInput, wsDir) {
				rt.Fatalf("piWorkspaceFileMutationAllowed(%v, ws) = true, want false", badInput)
			}
		}

		// Ordinary workspace file path is allowed.
		safeRel := filepath.Join("src", rapid.StringMatching(`[a-z][a-z0-9_-]{1,8}`).Draw(rt, "safe_file")+".go")
		if !piWorkspaceFileMutationAllowed(map[string]any{"path": safeRel}, wsDir) {
			rt.Fatalf("piWorkspaceFileMutationAllowed(%q, ws) = false, want true", safeRel)
		}

		// 4. Symlink handling on POSIX: out-of-workspace symlink, internal protected symlink,
		// unverified symlink, and verified CodexTaskLink.
		if runtime.GOOS != "windows" {
			escapeLink := filepath.Join(wsDir, "escape-link")
			if err := os.Symlink(outsideDir, escapeLink); err != nil {
				rt.Fatalf("symlink escape: %v", err)
			}
			if _, within, _ := resolveWorkspaceDir("escape-link", wsDir); within {
				rt.Fatalf("resolveWorkspaceDir allowed escaping symlink")
			}
			if piWorkspaceFileMutationAllowed(map[string]any{"path": filepath.Join("escape-link", "a.txt")}, wsDir) {
				rt.Fatalf("piWorkspaceFileMutationAllowed allowed escaping symlink")
			}

			protLink := filepath.Join(wsDir, "innocent-to-git")
			if err := os.Symlink(filepath.Join(wsDir, ".git"), protLink); err != nil {
				rt.Fatalf("symlink to .git: %v", err)
			}
			if _, within, prot := resolveWorkspaceDir("innocent-to-git", wsDir); !within || !prot {
				rt.Fatalf("resolveWorkspaceDir(innocent-to-git) = (within=%v, prot=%v), want (true, true)", within, prot)
			}

			// Even an internal symlink to an ordinary dir must be rejected by piWorkspaceFileMutationAllowed
			// unless backed by a verified CodexTaskLink.
			ordinaryLink := filepath.Join(wsDir, "ordinary-link")
			if err := os.Symlink(filepath.Join(wsDir, "src"), ordinaryLink); err != nil {
				rt.Fatalf("symlink ordinary: %v", err)
			}
			if piWorkspaceFileMutationAllowed(map[string]any{"path": filepath.Join("ordinary-link", "x.go")}, wsDir) {
				rt.Fatalf("piWorkspaceFileMutationAllowed accepted unverified symlink")
			}

			// Verified CodexTaskLink allows ordinary file under matching target, rejects protected file or mismatched target.
			taskLinkRel := "task-shared"
			if err := os.Symlink(sharedTaskDir, filepath.Join(wsDir, taskLinkRel)); err != nil {
				rt.Fatalf("symlink task link: %v", err)
			}
			validLink := permission.CodexTaskLink{Path: taskLinkRel, Target: sharedTaskDir}
			if !piWorkspaceFileMutationAllowed(map[string]any{"path": filepath.Join(taskLinkRel, "notes.md")}, wsDir, validLink) {
				rt.Fatalf("piWorkspaceFileMutationAllowed rejected verified CodexTaskLink target")
			}
			if piWorkspaceFileMutationAllowed(map[string]any{"path": filepath.Join(taskLinkRel, ".env")}, wsDir, validLink) {
				rt.Fatalf("piWorkspaceFileMutationAllowed allowed protected file inside CodexTaskLink")
			}
			tamperedLink := permission.CodexTaskLink{Path: taskLinkRel, Target: outsideDir}
			if piWorkspaceFileMutationAllowed(map[string]any{"path": filepath.Join(taskLinkRel, "notes.md")}, wsDir, tamperedLink) {
				rt.Fatalf("piWorkspaceFileMutationAllowed accepted mismatched CodexTaskLink target")
			}
		}
	})
}

// Regression property test for commit cc1ab2a01 (native-prepare-tool-review-cwd-and-policy-guard).
func TestPropertyPrepareToolReviewCwdAndPolicyGuard_cc1ab2a01(t *testing.T) {
	t.Parallel()
	wsDir := t.TempDir()
	outsideDir := t.TempDir()
	subDir := filepath.Join(wsDir, "sub")
	for _, d := range []string{subDir, filepath.Join(wsDir, ".git"), filepath.Join(wsDir, ".ssh"), filepath.Join(wsDir, "agent")} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(wsDir, "run.sh"), []byte("#!/bin/sh\necho hi\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	defaultReviewer := &permission.Reviewer{
		Mode:        permission.PolicyModeDefault,
		Environment: permission.Environment{Workspace: wsDir, PolicyMode: permission.PolicyModeDefault},
	}
	sweepReviewer := &permission.Reviewer{
		Mode:        permission.PolicyModeReadOnlySweep,
		Environment: permission.Environment{Workspace: wsDir, PolicyMode: permission.PolicyModeReadOnlySweep},
	}

	rapid.Check(t, func(rt *rapid.T) {
		// 1. Direct or delegated SystemPrivacyUI commands always yield localDeny=true.
		privacyCmd := rapid.SampledFrom([]string{
			"tccutil reset All",
			"tccutil reset Accessibility com.example.app",
			`osascript -e 'tell application "System Settings" to activate'`,
			`osascript -e 'open location "x-apple.systempreferences:com.apple.preference.security"'`,
			// Delegated via herdr with shell quote-splitting so only delegation triggers SystemPrivacyUI.
			`herdr pane run p1 "tcc""util reset All"`,
			`herdr agent prompt a1 "tcc""util reset Camera"`,
		}).Draw(rt, "privacy_cmd")
		toolName := rapid.SampledFrom([]string{"Bash", "run_command", "bash", "shell", "PowerShell", "pwsh"}).Draw(rt, "shell_tool")
		reviewer := rapid.SampledFrom([]*permission.Reviewer{nil, defaultReviewer, sweepReviewer}).Draw(rt, "reviewer")

		privPrepared := prepareToolReview(
			"opencode",
			acpUpdate{Kind: "execute", Name: toolName},
			toolName,
			true,
			map[string]any{"command": privacyCmd},
			wsDir,
			reviewer,
			nil,
		)
		if !privPrepared.localDeny || privPrepared.denyMsg != permission.SystemPrivacyUIMessage {
			rt.Fatalf("SystemPrivacyUI cmd %q: localDeny=%v denyMsg=%q, want localDeny=true SystemPrivacyUIMessage", privacyCmd, privPrepared.localDeny, privPrepared.denyMsg)
		}

		// 2. Commands with invalid, conflicting, external, or protected Cwd never emit Bash/PowerShell,
		// always populate Evidence.Missing, and always localDeny under PolicyModeReadOnlySweep.
		badCwdKind := rapid.IntRange(0, 3).Draw(rt, "bad_cwd_kind")
		cmdInput := map[string]any{"command": "git status"}
		switch badCwdKind {
		case 0:
			// Non-string Cwd.
			cmdInput["cwd"] = 42
		case 1:
			// Conflicting Cwd aliases.
			cmdInput["cwd"] = wsDir
			cmdInput["workdir"] = subDir
		case 2:
			// External Cwd.
			cmdInput["Cwd"] = rapid.SampledFrom([]string{outsideDir, "../outside", "~/elsewhere"}).Draw(rt, "ext_cwd")
		case 3:
			// Protected Cwd.
			cmdInput["working_directory"] = rapid.SampledFrom([]string{".git", ".ssh", "agent", filepath.Join(wsDir, ".git")}).Draw(rt, "prot_cwd")
		}

		defaultPrep := prepareToolReview("gemini", acpUpdate{Kind: "execute", Name: toolName}, toolName, true, cmdInput, wsDir, defaultReviewer, nil)
		if defaultPrep.localDeny {
			rt.Fatalf("default mode unexpectedly local-denied non-privacy command with bad cwd %v", cmdInput)
		}
		if defaultPrep.request.Action.Tool == "Bash" || defaultPrep.request.Action.Tool == "PowerShell" {
			rt.Fatalf("bad Cwd emitted local-allowlist tool %q (input=%v)", defaultPrep.request.Action.Tool, cmdInput)
		}
		if defaultPrep.request.Evidence == nil || len(defaultPrep.request.Evidence.Missing) == 0 {
			rt.Fatalf("bad Cwd omitted Evidence.Missing (input=%v, evidence=%+v)", cmdInput, defaultPrep.request.Evidence)
		}

		sweepPrep := prepareToolReview("gemini", acpUpdate{Kind: "execute", Name: toolName}, toolName, true, cmdInput, wsDir, sweepReviewer, nil)
		if !sweepPrep.localDeny || !strings.HasPrefix(sweepPrep.denyMsg, permission.ReadOnlySweepBlockedPrefix) {
			rt.Fatalf("ReadOnlySweep did not localDeny bad Cwd %v: %+v", cmdInput, sweepPrep)
		}

		// 3. nonLocalAllowlistShellTool never returns "Bash" or "PowerShell", and commandScriptEvidence
		// with cwdInside=false never reads script contents.
		rawTool := rapid.SampledFrom([]string{"", " ", "Bash", " Bash ", "PowerShell", " PowerShell ", "run_command", "bash", "custom"}).Draw(rt, "nl_tool")
		mappedTool := nonLocalAllowlistShellTool(rawTool)
		if mappedTool == "Bash" || mappedTool == "PowerShell" {
			rt.Fatalf("nonLocalAllowlistShellTool(%q) = %q, must never return Bash/PowerShell", rawTool, mappedTool)
		}
		extEv := commandScriptEvidence("sh run.sh", "", wsDir, false)
		if extEv != nil && extEv.Script != nil {
			rt.Fatalf("commandScriptEvidence with cwdInside=false read script body: %+v", extEv)
		}

		// 4. Non-command file_edit calls with missing, invalid, external, or protected paths always record missing evidence.
		editTool := rapid.SampledFrom([]string{"Write", "Edit", "write_file", "edit_file", "replace_file_content"}).Draw(rt, "edit_tool")
		badEditInput := rapid.SampledFrom([]map[string]any{
			{},
			{"path": ""},
			{"path": 123},
			{"file_path": filepath.Join(outsideDir, "escape.txt")},
			{"file_path": "../escape.txt"},
			{"file_path": ".git/config"},
			{"file_path": ".env"},
			{"file_path": "agent/package.json"},
		}).Draw(rt, "bad_edit_input")
		editPrep := prepareToolReview("antigravity", acpUpdate{Kind: "edit", Name: editTool}, editTool, false, badEditInput, wsDir, defaultReviewer, nil)
		if editPrep.request.Action.Surface != "file_edit" {
			rt.Fatalf("edit tool %q surface = %q, want file_edit", editTool, editPrep.request.Action.Surface)
		}
		if editPrep.request.Evidence == nil || len(editPrep.request.Evidence.Missing) == 0 {
			rt.Fatalf("file_edit %q with bad input %v did not record Evidence.Missing", editTool, badEditInput)
		}
	})
}

// Regression property test for commit 3a97db9d0 (native-review-guard-protected-workspace-paths).
func TestPropertyReviewGuardProtectedWorkspacePaths_3a97db9d0(t *testing.T) {
	t.Parallel()
	baseDir := t.TempDir()

	protectedEntries := []string{
		".git", ".github", ".agents", ".claude", ".codex", ".gemini", ".cursor",
		".pi", ".teamhub", ".ssh", ".gnupg", ".husky", ".vscode", ".env", ".envrc",
		".mcp.json", ".npmrc", ".gitconfig", ".gitmodules", ".bashrc", ".zshrc",
		".env.local", ".env.production", "agent",
	}

	rapid.Check(t, func(rt *rapid.T) {
		iterDir, err := os.MkdirTemp(baseDir, "prot-*")
		if err != nil {
			rt.Fatalf("mkdir iter: %v", err)
		}
		defer os.RemoveAll(iterDir)

		wsDir := filepath.Join(iterDir, "ws")
		if err := os.MkdirAll(wsDir, 0o700); err != nil {
			rt.Fatalf("mkdir ws: %v", err)
		}

		// 1. Multi-segment & NTFS trailing dot/space & case-variant protected paths.
		baseProt := rapid.SampledFrom(protectedEntries).Draw(rt, "prot_entry")
		casedProt := propNativeRandomCase(rt, baseProt)
		if rapid.Bool().Draw(rt, "add_trailing_dot_or_space") {
			casedProt += rapid.SampledFrom([]string{".", " ", ". "}).Draw(rt, "ntfs_suffix")
		}
		childSeg := rapid.StringMatching(`[a-z][a-z0-9_-]{1,8}`).Draw(rt, "child_seg")

		var candidateRel string
		if strings.EqualFold(baseProt, "agent") {
			// Top-level "agent" directory is protected as root dir.
			candidateRel = filepath.Join(casedProt, childSeg)
		} else {
			prefix := rapid.SampledFrom([]string{"", "src", filepath.Join("pkg", "sub")}).Draw(rt, "prefix")
			if prefix != "" {
				candidateRel = filepath.Join(prefix, casedProt, childSeg)
			} else {
				candidateRel = filepath.Join(casedProt, childSeg)
			}
		}

		rawPath := candidateRel
		if rapid.Bool().Draw(rt, "use_abs_path") {
			rawPath = filepath.Join(wsDir, candidateRel)
		}

		if permission.IsProtectedWorkspacePath(candidateRel) {
			if ordinaryWorkspaceMutationPath(rawPath, wsDir, nil) {
				rt.Fatalf("ordinaryWorkspaceMutationPath(%q) = true for protected path %q", rawPath, candidateRel)
			}
			_, within, prot := resolveWorkspaceDir(rawPath, wsDir)
			if within && !prot {
				rt.Fatalf("resolveWorkspaceDir(%q) returned within=true, protected=false for protected path %q", rawPath, candidateRel)
			}
		}

		// 2. Escaping, "..", and NUL paths always rejected by ordinaryWorkspaceMutationPath.
		badRaw := rapid.SampledFrom([]string{
			"../outside.txt",
			"src/../../outside.txt",
			"src/good\x00bad.txt",
			filepath.Join(iterDir, "outside.txt"),
		}).Draw(rt, "bad_raw")
		if ordinaryWorkspaceMutationPath(badRaw, wsDir, nil) {
			rt.Fatalf("ordinaryWorkspaceMutationPath(%q) = true, want false", badRaw)
		}

		// 3. Symlink from an innocent name pointing to a multi-segment protected path (such as "agent/deps" or ".github/workflows").
		if runtime.GOOS != "windows" {
			realProtectedTarget := rapid.SampledFrom([]string{
				filepath.Join("agent", "deps"),
				filepath.Join(".github", "workflows"),
				filepath.Join(".teamhub", "cli"),
				filepath.Join("nested", ".env.prod"),
			}).Draw(rt, "sym_prot_target")
			targetAbs := filepath.Join(wsDir, realProtectedTarget)
			if err := os.MkdirAll(targetAbs, 0o700); err != nil {
				rt.Fatalf("mkdir targetAbs: %v", err)
			}
			innocentLink := filepath.Join(wsDir, "docs-alias")
			if err := os.Symlink(targetAbs, innocentLink); err != nil {
				rt.Fatalf("symlink docs-alias: %v", err)
			}

			probe := filepath.Join("docs-alias", "item")
			if ordinaryWorkspaceMutationPath(probe, wsDir, nil) {
				rt.Fatalf("ordinaryWorkspaceMutationPath(%q -> %q) = true, want false", probe, realProtectedTarget)
			}
			_, within, prot := resolveWorkspaceDir(probe, wsDir)
			if !within || !prot {
				rt.Fatalf("resolveWorkspaceDir(%q -> %q) = (within=%v, prot=%v), want (true, true)", probe, realProtectedTarget, within, prot)
			}
		}
	})
}
