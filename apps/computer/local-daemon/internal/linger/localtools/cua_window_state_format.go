package localtools

import (
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

// textResultTools are the Cua tools whose text content says all their
// structuredContent does. Claude Code shows a result's structuredContent as
// JSON in place of its text, so a window read reached the model as escaped
// Markdown wrapped in capture metadata, and a script's result as its full
// call log. list_windows keeps it: its text only counts the windows.
var textResultTools = map[string]bool{"get_window_state": true, "run_script": true, "click": true, "double_click": true, "right_click": true,
	"drag": true, "scroll": true, "type_text": true, "set_value": true, "press_key": true, "hotkey": true, "invoke_menu": true}

// applyDefaultWindowStateArgs configures full get_window_state arguments on
// macOS and Windows, including tree_format="both" on non-diff tree reads so
// structured element bounds are available for chrome button annotation and
// desktop control zoom before withoutStructured strips structuredContent.
func applyDefaultWindowStateArgs(goos string, arguments map[string]any) (textRead bool) {
	if goos != "darwin" && goos != "windows" {
		return false
	}
	if _, ok := arguments["include_screenshot"]; !ok && arguments["include_accessibility_tree"] != false {
		arguments["include_screenshot"], textRead = false, true
	}
	if arguments["include_accessibility_tree"] != false {
		if _, hasFormat := arguments["tree_format"]; !hasFormat {
			if since, _ := arguments["since"].(string); since == "" {
				arguments["tree_format"] = "both"
			}
		}
	}
	if _, ok := arguments["max_elements"]; !ok {
		arguments["max_elements"] = float64(500)
	}
	if _, ok := arguments["timeout_ms"]; !ok {
		arguments["timeout_ms"] = float64(windowReadTimeoutMs)
	}
	return textRead
}

type windowElementGeometry struct {
	Index int     `json:"i"`
	X     float64 `json:"x"`
	Y     float64 `json:"y"`
	W     float64 `json:"w"`
	H     float64 `json:"h"`
}

type windowGeometry struct {
	SnapshotID string                  `json:"snapshot_id"`
	Bounds     cuaWindowBounds         `json:"window_bounds"`
	Elements   []windowElementGeometry `json:"elements"`
}

// withWindowGeometry copies compact snapshot element bounding boxes from
// structuredContent into internal _window_geometry before withoutStructured
// strips structuredContent for text-first tool clients. uiExecution consumes
// and strips _window_geometry before guest code or the model sees the reply.
func withWindowGeometry(result json.RawMessage) json.RawMessage {
	var parsed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			SnapshotID   string             `json:"snapshot_id"`
			WindowBounds *cuaWindowBounds   `json:"window_bounds"`
			Elements     []cuaElementRecord `json:"elements"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &parsed) != nil || parsed.IsError || parsed.Structured.SnapshotID == "" || parsed.Structured.WindowBounds == nil {
		return result
	}
	if parsed.Structured.WindowBounds.Width <= 0 || parsed.Structured.WindowBounds.Height <= 0 {
		return result
	}
	elems := make([]windowElementGeometry, 0, len(parsed.Structured.Elements))
	for _, el := range parsed.Structured.Elements {
		if el.Frame == nil || el.Frame.W <= 0 || el.Frame.H <= 0 {
			continue
		}
		elems = append(elems, windowElementGeometry{
			Index: el.ElementIndex,
			X:     el.Frame.X,
			Y:     el.Frame.Y,
			W:     el.Frame.W,
			H:     el.Frame.H,
		})
	}
	var reply map[string]json.RawMessage
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	encodedGeom, err := json.Marshal(windowGeometry{
		SnapshotID: parsed.Structured.SnapshotID,
		Bounds:     *parsed.Structured.WindowBounds,
		Elements:   elems,
	})
	if err != nil {
		return result
	}
	reply["_window_geometry"] = encodedGeom
	out, err := json.Marshal(reply)
	if err != nil {
		return result
	}
	return out
}

// withoutStructured drops bulky structuredContent on text-first tools while
// retaining compact structured error metadata on failed driver replies so
// timing logs, permission invalidation, and uiExecution dispatch receive the
// structured code and outcome without exposing full trees or script call logs.
func withoutStructured(result json.RawMessage) json.RawMessage {
	var reply map[string]json.RawMessage
	if json.Unmarshal(result, &reply) != nil || reply["structuredContent"] == nil {
		return result
	}
	if failed(result) {
		if compact := compactFailedStructured(reply["structuredContent"], reply["content"]); len(compact) > 0 {
			reply["structuredContent"] = compact
			if encoded, err := json.Marshal(reply); err == nil {
				return encoded
			}
			return result
		}
	}
	delete(reply, "structuredContent")
	if encoded, err := json.Marshal(reply); err == nil {
		return encoded
	}
	return result
}

func compactFailedStructured(rawStructured, rawContent json.RawMessage) json.RawMessage {
	var src struct {
		Outcome        string          `json:"outcome"`
		Code           string          `json:"code"`
		DriverSubcode  string          `json:"driver_subcode"`
		CircuitBreaker bool            `json:"circuit_breaker"`
		RefusalStreak  int             `json:"refusal_streak"`
		Error          json.RawMessage `json:"error"`
		ErrorReason    string          `json:"error_reason"`
		DegradedReason string          `json:"degraded_reason"`
	}
	if json.Unmarshal(rawStructured, &src) != nil {
		return nil
	}
	compact := map[string]any{}
	if s := strings.TrimSpace(src.Outcome); s != "" && len(s) <= 64 {
		compact["outcome"] = s
	}
	if s := strings.TrimSpace(src.Code); s != "" && len(s) <= 128 {
		compact["code"] = s
	}
	if s := strings.TrimSpace(src.DriverSubcode); s != "" && len(s) <= 128 {
		compact["driver_subcode"] = s
	}
	if src.CircuitBreaker {
		compact["circuit_breaker"] = true
	}
	if src.RefusalStreak > 0 {
		compact["refusal_streak"] = src.RefusalStreak
	}
	if s := strings.TrimSpace(src.ErrorReason); s != "" && len(s) <= 128 {
		compact["error_reason"] = s
	}
	if s := strings.TrimSpace(src.DegradedReason); s != "" && len(s) <= 256 {
		compact["degraded_reason"] = s
	}
	contentText := extractCompactContentText(rawContent, 4000)
	if len(src.Error) > 0 {
		var errStr string
		var errObj struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		}
		if json.Unmarshal(src.Error, &errStr) == nil {
			if errStr = strings.TrimSpace(errStr); errStr != "" {
				if len(errStr) > 4000 {
					errStr = errStr[:4000]
				}
				compact["error"] = errStr
			}
		} else if json.Unmarshal(src.Error, &errObj) == nil {
			if code := strings.TrimSpace(errObj.Code); code != "" && len(code) <= 128 {
				msg := strings.TrimSpace(errObj.Message)
				if msg == "" {
					msg = contentText
				}
				if len(msg) > 4000 {
					msg = msg[:4000]
				}
				if msg != "" {
					compact["error"] = map[string]string{"code": code, "message": msg}
				} else {
					compact["error"] = map[string]string{"code": code}
				}
			}
		}
	}
	if len(compact) == 0 {
		return nil
	}
	if _, hasErr := compact["error"]; !hasErr && contentText != "" {
		compact["error"] = contentText
	}
	encoded, err := json.Marshal(compact)
	if err != nil {
		return nil
	}
	return encoded
}

func extractCompactContentText(rawContent json.RawMessage, limit int) string {
	var parts []struct {
		Text string `json:"text"`
	}
	if json.Unmarshal(rawContent, &parts) != nil || len(parts) == 0 {
		return ""
	}
	var b strings.Builder
	for _, p := range parts {
		t := strings.TrimSpace(p.Text)
		if t == "" {
			continue
		}
		if b.Len() > 0 {
			b.WriteByte('\n')
		}
		b.WriteString(t)
		if b.Len() >= limit {
			break
		}
	}
	out := b.String()
	if len(out) > limit {
		out = out[:limit]
	}
	return out
}

func withErrorCodeInResult(result json.RawMessage, code string) json.RawMessage {
	if code == "" {
		return result
	}
	var reply map[string]json.RawMessage
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	var sc map[string]any
	if len(reply["structuredContent"]) > 0 {
		_ = json.Unmarshal(reply["structuredContent"], &sc)
	}
	if sc == nil {
		sc = map[string]any{}
	}
	sc["code"] = code
	if encodedSC, err := json.Marshal(sc); err == nil {
		reply["structuredContent"] = encodedSC
		if encoded, err := json.Marshal(reply); err == nil {
			return encoded
		}
	}
	return result
}

type setValueCheck struct {
	active  bool
	role    string
	label   string
	written string
	index   int
}

func isSecureInputRole(role string) bool {
	lower := strings.ToLower(role)
	return strings.Contains(lower, "secure") || strings.Contains(lower, "password")
}

func isTextInputRole(role string) bool {
	lower := strings.ToLower(role)
	return strings.Contains(lower, "textfield") ||
		strings.Contains(lower, "textarea") ||
		strings.Contains(lower, "searchfield") ||
		strings.Contains(lower, "textbox") ||
		strings.Contains(lower, "combobox") ||
		lower == "edit" ||
		lower == "document"
}

func (c *cuaSession) prepareSetValueCheck(toolName string, arguments map[string]any) setValueCheck {
	if toolName != "set_value" {
		return setValueCheck{}
	}
	written, ok := arguments["value"].(string)
	if !ok || strings.TrimSpace(written) == "" {
		return setValueCheck{}
	}
	role, _ := arguments["role"].(string)
	label, _ := arguments["name"].(string)
	index := -1
	if role == "" {
		token, _ := arguments["element_token"].(string)
		if token == "" {
			return setValueCheck{}
		}
		if _, num, cut := strings.Cut(token, ":"); cut {
			if parsed, err := strconv.Atoi(num); err == nil {
				index = parsed
			}
		}
		var row string
		var found bool
		if c.op != nil {
			_, row, found = c.op.reads.row(token)
		}
		if !found && c.snapshots != nil {
			row, found = c.snapshots.rowByToken(token)
		}
		if !found {
			return setValueCheck{}
		}
		role, label = rowTarget(row)
	}
	if role == "" || isSecureInputRole(role) {
		return setValueCheck{}
	}
	return setValueCheck{
		active:  true,
		role:    role,
		label:   label,
		written: written,
		index:   index,
	}
}

func (c *cuaSession) verifySetValueReadback(check setValueCheck, pid, window any, added []json.RawMessage, wasUnchanged bool) string {
	var text strings.Builder
	for _, raw := range added {
		var part struct {
			Type string `json:"type"`
			Text string `json:"text"`
		}
		if json.Unmarshal(raw, &part) == nil && part.Type == "text" {
			text.WriteString(part.Text)
			text.WriteByte('\n')
		}
	}
	joined := text.String()
	if strings.TrimSpace(joined) == "" {
		return ""
	}
	isDiff := wasUnchanged || strings.Contains(joined, "since_status=diff") || strings.Contains(joined, "since_status=no_change") || strings.Contains(joined, "since_status=reindexed")
	var rows map[int]string
	if !isDiff {
		matches := treeRow.FindAllStringSubmatch(joined, -1)
		if len(matches) > 0 {
			rows = make(map[int]string, len(matches))
			for _, m := range matches {
				if idx, err := strconv.Atoi(m[1]); err == nil {
					rows[idx] = m[2]
				}
			}
		}
	}
	if len(rows) == 0 && c.op != nil {
		if p, okP := asFloat64(pid); okP {
			if w, okW := asFloat64(window); okW {
				rows = c.op.reads.rowsFor(int64(p), int64(w))
			}
		}
	}
	if len(rows) == 0 {
		return ""
	}
	var candidates []string
	if check.label != "" {
		for _, row := range rows {
			role, label := rowTarget(row)
			if role == check.role && label == check.label {
				candidates = append(candidates, row)
			}
		}
	} else if check.index >= 0 {
		if row, ok := rows[check.index]; ok {
			if role, label := rowTarget(row); role == check.role && label == "" {
				candidates = append(candidates, row)
			}
		}
	}
	if len(candidates) == 0 {
		return ""
	}
	sawMismatch := false
	for _, row := range candidates {
		if rowReflectsWrittenValue(row, check.written) {
			return ""
		}
		_, hasVal := rowValue(row)
		if hasVal || isTextInputRole(check.role) {
			sawMismatch = true
		}
	}
	if sawMismatch {
		if strings.Contains(check.written, "\n") {
			normJoined := strings.ReplaceAll(joined, "\r\n", "\n")
			normWritten := strings.TrimSpace(strings.ReplaceAll(check.written, "\r\n", "\n"))
			if normWritten != "" && strings.Contains(normJoined, normWritten) {
				return ""
			}
		}
		return setValueReadbackMismatchNote
	}
	return ""
}

func rowReflectsWrittenValue(row, written string) bool {
	val, hasVal := rowValue(row)
	if !hasVal {
		return false
	}
	if isMaskedValue(val) {
		return true
	}
	trimmedVal := strings.TrimSpace(val)
	trimmedWritten := strings.TrimSpace(written)
	if val == written || (trimmedWritten != "" && trimmedVal == trimmedWritten) {
		return true
	}
	if strings.HasSuffix(trimmedVal, "...") || strings.HasSuffix(trimmedVal, "\u2026") {
		prefix := strings.TrimSuffix(strings.TrimSuffix(trimmedVal, "..."), "\u2026")
		if len(prefix) >= 20 && strings.HasPrefix(trimmedWritten, prefix) {
			return true
		}
	}
	return false
}

func isMaskedValue(val string) bool {
	if val == "" {
		return false
	}
	for _, r := range val {
		switch r {
		case '*', '\u2022', '\u25cf', '\u25aa', '\u25e6':
		default:
			return false
		}
	}
	return true
}

func rowValue(row string) (string, bool) {
	_, rest, ok := strings.Cut(strings.TrimSpace(row), " ")
	if !ok {
		return "", false
	}
	rest = strings.TrimSpace(rest)
	switch {
	case strings.HasPrefix(rest, `"`):
		if consumed := quotedPrefixEnd(rest); consumed > 0 {
			rest = strings.TrimSpace(rest[consumed:])
		}
	case strings.HasPrefix(rest, "("):
		if _, after, found := strings.Cut(rest[1:], ")"); found {
			rest = strings.TrimSpace(after)
		}
	}
	if strings.HasPrefix(rest, "= ") {
		after := strings.TrimSpace(rest[2:])
		if strings.HasPrefix(after, `"`) {
			return quotedPrefix(after)
		}
	}
	if idx := strings.Index(rest, `value="`); idx >= 0 {
		return quotedPrefix(rest[idx+len("value="):])
	}
	return "", false
}

func quotedPrefixEnd(text string) int {
	for end := 1; end < len(text); end++ {
		switch text[end] {
		case '\\':
			end++
		case '"':
			return end + 1
		}
	}
	return 0
}

// axRefused reports whether Cua refused accessibility text insertion before
// sending anything: Cua marks a result whose actuator never ran with effect
// "refused".
func axRefused(result json.RawMessage) bool {
	var reply cuaResult
	return json.Unmarshal(result, &reply) == nil && reply.IsError && reply.Structured.Effect == "refused"
}

// cuaWindowNotFound reports whether Cua rejected a window_id that no longer
// names a live window.
func cuaWindowNotFound(result json.RawMessage) bool {
	var reply cuaResult
	return json.Unmarshal(result, &reply) == nil && reply.IsError && reply.Structured.Code == "window_id_not_found"
}

// withNote appends a text note to a tool result's content.
func withNote(result json.RawMessage, note string) json.RawMessage {
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	content, _ := reply["content"].([]any)
	reply["content"] = append(content, map[string]any{"type": "text", "text": note})
	encoded, _ := json.Marshal(reply)
	return encoded
}

// withModalWindowIDs attaches structured modal_window_ids metadata under _meta
// so runtime helpers detect open dialogs without parsing prose.
func withModalWindowIDs(result json.RawMessage, modalIDs []uint32) json.RawMessage {
	if len(modalIDs) == 0 {
		return result
	}
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	meta, _ := reply["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	merged := make([]uint32, 0, len(modalIDs))
	seen := map[uint32]bool{}
	if existing, ok := meta["modal_window_ids"].([]any); ok {
		for _, raw := range existing {
			if n, ok := asFloat64(raw); ok && n > 0 {
				id := uint32(n)
				if !seen[id] {
					seen[id] = true
					merged = append(merged, id)
				}
			}
		}
	}
	for _, id := range modalIDs {
		if id > 0 && !seen[id] {
			seen[id] = true
			merged = append(merged, id)
		}
	}
	if len(merged) == 0 {
		return result
	}
	meta["modal_window_ids"] = merged
	reply["_meta"] = meta
	encoded, _ := json.Marshal(reply)
	return encoded
}

// isEmptyWindowStateResult reports whether a non-error get_window_state reply
// returned zero accessibility elements and no snapshot_id (as happens when
// reading a macOS dialog/panel that just closed).
func isEmptyWindowStateResult(result json.RawMessage) bool {
	var parsed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			SnapshotID   string `json:"snapshot_id"`
			ElementCount *int   `json:"element_count"`
		} `json:"structuredContent"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if json.Unmarshal(result, &parsed) != nil || parsed.IsError {
		return false
	}
	if parsed.Structured.SnapshotID != "" {
		return false
	}
	if parsed.Structured.ElementCount != nil {
		return *parsed.Structured.ElementCount == 0
	}
	for _, part := range parsed.Content {
		if part.Type == "text" && strings.Contains(part.Text, "elements=0") && !strings.Contains(part.Text, "snapshot_id=") {
			return true
		}
	}
	return false
}

var sparseWindowChromeRoles = map[string]bool{
	"AXWindow":           true,
	"Window":             true,
	"AXTitleBar":         true,
	"TitleBar":           true,
	"MenuBar":            true,
	"AXCloseButton":      true,
	"AXMinimizeButton":   true,
	"AXZoomButton":       true,
	"AXFullScreenButton": true,
	"AXToolbar":          true,
	"AXGroup":            true,
	"AXScrollArea":       true,
	"AXSplitGroup":       true,
	"Pane":               true,
	"Group":              true,
	"Custom":             true,
}

var sparseRowRe = regexp.MustCompile(`^\s*(?:-\s+)?\[(\d+)\]\*?\s+([^\s"=(\[\]]+)`)

// splitAttrsOutsideQuotes splits an attribute block on ASCII whitespace while
// keeping quoted strings and nested [...] groups intact so untrusted quoted
// prose (such as help="... subrole=AXCloseButton ...") never emits bare tokens.
func splitAttrsOutsideQuotes(attrBlock string) []string {
	var tokens []string
	inQuotes := false
	escaped := false
	bracketDepth := 0
	start := -1
	for i := 0; i < len(attrBlock); i++ {
		ch := attrBlock[i]
		if escaped {
			escaped = false
			continue
		}
		if inQuotes {
			if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inQuotes = false
			}
			continue
		}
		if ch == '"' {
			if start < 0 {
				start = i
			}
			inQuotes = true
			continue
		}
		if ch == '[' {
			if start < 0 {
				start = i
			}
			bracketDepth++
			continue
		}
		if ch == ']' && bracketDepth > 0 {
			bracketDepth--
			continue
		}
		if bracketDepth == 0 && (ch == ' ' || ch == '\t') {
			if start >= 0 {
				tokens = append(tokens, attrBlock[start:i])
				start = -1
			}
			continue
		}
		if start < 0 {
			start = i
		}
	}
	if start >= 0 {
		tokens = append(tokens, attrBlock[start:])
	}
	return tokens
}

// hasTrailingChromeAttr checks only the trailing [...] attribute block at the
// end of tail (never inside quoted accessible names or quoted attribute values)
// for known OS window-chrome subroles or Windows titlebar automation IDs.
func hasTrailingChromeAttr(role, tail string) bool {
	attrBlock := extractTrailingBracketAttrs(tail)
	if attrBlock == "" {
		return false
	}
	for _, tok := range splitAttrsOutsideQuotes(attrBlock) {
		switch role {
		case "AXButton":
			switch tok {
			case "subrole=AXCloseButton", "subrole=AXMinimizeButton", "subrole=AXZoomButton", "subrole=AXFullScreenButton":
				return true
			}
		case "Button", "MenuItem":
			switch tok {
			case "automation_id=Minimize", "automation_id=Maximize", "automation_id=Restore", "automation_id=Close", "automation_id=MenuBar", "automation_id=SystemMenuBar":
				return true
			}
		}
	}
	return false
}

// isSparseChromeOnlyWindowTree reports whether a non-degraded, text-only
// get_window_state response has a live snapshot_id and at least one parsed row
// but zero non-chrome content controls (typical of custom-drawn canvases, 3D
// viewports, and image viewers).
func isSparseChromeOnlyWindowTree(result json.RawMessage) bool {
	var parsed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			Degraded     string             `json:"degraded_reason"`
			SnapshotID   string             `json:"snapshot_id"`
			WindowBounds *cuaWindowBounds   `json:"window_bounds"`
			Elements     []cuaElementRecord `json:"elements"`
		} `json:"structuredContent"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if json.Unmarshal(result, &parsed) != nil || parsed.IsError || parsed.Structured.Degraded != "" {
		return false
	}
	hasSnapshot := parsed.Structured.SnapshotID != ""
	var textParts []string
	for _, part := range parsed.Content {
		if part.Type == "image" {
			return false
		}
		if part.Type == "text" {
			if strings.Contains(part.Text, "snapshot_id=") {
				hasSnapshot = true
			}
			textParts = append(textParts, part.Text)
		}
	}
	if !hasSnapshot {
		return false
	}
	chromeIDs := detectMacChromeButtons(parsed.Structured.WindowBounds, parsed.Structured.Elements)
	rowCount := 0
	for _, text := range textParts {
		for _, line := range strings.Split(text, "\n") {
			m := sparseRowRe.FindStringSubmatch(line)
			if len(m) < 3 {
				continue
			}
			rowCount++
			idx, err := strconv.Atoi(m[1])
			if err == nil && chromeIDs[idx] != "" {
				continue
			}
			role := m[2]
			if sparseWindowChromeRoles[role] {
				continue
			}
			if hasTrailingChromeAttr(role, line[len(m[0]):]) {
				continue
			}
			return false
		}
	}
	return rowCount > 0
}

// mergeScreenshotIntoWindowState appends valid image parts from shotResult into
// textResult while preserving textResult's AX tree and snapshot_id, skipping
// invalid frames or mismatched window bounds so normalizeWindowScreenshot and
// detectMacChromeButtons never receive corrupted geometry.
func mergeScreenshotIntoWindowState(textResult, shotResult json.RawMessage) json.RawMessage {
	var base map[string]json.RawMessage
	var shot map[string]json.RawMessage
	if json.Unmarshal(textResult, &base) != nil || json.Unmarshal(shotResult, &shot) != nil {
		return textResult
	}
	var shotMeta struct {
		WindowBounds         *cuaWindowBounds `json:"window_bounds"`
		ScreenshotFrameValid *bool            `json:"screenshot_frame_valid"`
	}
	if len(shot["structuredContent"]) == 0 || json.Unmarshal(shot["structuredContent"], &shotMeta) != nil {
		return textResult
	}
	if shotMeta.ScreenshotFrameValid != nil && !*shotMeta.ScreenshotFrameValid {
		return textResult
	}
	if shotMeta.WindowBounds == nil || shotMeta.WindowBounds.Width <= 0 || shotMeta.WindowBounds.Height <= 0 {
		return textResult
	}
	var baseSC map[string]json.RawMessage
	if len(base["structuredContent"]) > 0 {
		_ = json.Unmarshal(base["structuredContent"], &baseSC)
	}
	if baseSC == nil {
		baseSC = map[string]json.RawMessage{}
	}
	hasValidBaseWB := false
	if existingWB, ok := baseSC["window_bounds"]; ok && len(existingWB) > 0 {
		var baseWB cuaWindowBounds
		if json.Unmarshal(existingWB, &baseWB) == nil && baseWB.Width > 0 && baseWB.Height > 0 {
			hasValidBaseWB = true
			if math.Abs(baseWB.Width-shotMeta.WindowBounds.Width) > 1 ||
				math.Abs(baseWB.Height-shotMeta.WindowBounds.Height) > 1 ||
				math.Abs(baseWB.X-shotMeta.WindowBounds.X) > 1 ||
				math.Abs(baseWB.Y-shotMeta.WindowBounds.Y) > 1 {
				return textResult
			}
		}
	}
	var shotParts []json.RawMessage
	if json.Unmarshal(shot["content"], &shotParts) != nil {
		return textResult
	}
	var images []json.RawMessage
	for _, part := range shotParts {
		var kind struct {
			Type string `json:"type"`
			Data string `json:"data"`
		}
		if json.Unmarshal(part, &kind) == nil && kind.Type == "image" && kind.Data != "" {
			images = append(images, part)
		}
	}
	if len(images) == 0 {
		return textResult
	}
	var baseParts []json.RawMessage
	_ = json.Unmarshal(base["content"], &baseParts)
	baseParts = append(baseParts, images...)
	if encodedContent, err := json.Marshal(baseParts); err == nil {
		base["content"] = encodedContent
	} else {
		return textResult
	}
	var shotSC map[string]json.RawMessage
	if json.Unmarshal(shot["structuredContent"], &shotSC) == nil {
		if !hasValidBaseWB {
			if wb, ok := shotSC["window_bounds"]; ok && len(wb) > 0 {
				baseSC["window_bounds"] = wb
			}
		}
		if valid, ok := shotSC["screenshot_frame_valid"]; ok && len(valid) > 0 {
			baseSC["screenshot_frame_valid"] = valid
		}
		if encodedSC, err := json.Marshal(baseSC); err == nil {
			base["structuredContent"] = encodedSC
		}
	}
	if encoded, err := json.Marshal(base); err == nil {
		return encoded
	}
	return textResult
}

// withWindowClosed attaches structured _meta.window_closed=true metadata so
// runtime helpers evict closed window handles without parsing prose.
func withWindowClosed(result json.RawMessage) json.RawMessage {
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	meta, _ := reply["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	meta["window_closed"] = true
	reply["_meta"] = meta
	encoded, _ := json.Marshal(reply)
	return encoded
}

// withWindowOffscreen attaches structured _meta.window_offscreen=true metadata
// so runtime helpers evict stale off-screen window handles without parsing prose.
func withWindowOffscreen(result json.RawMessage) json.RawMessage {
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	meta, _ := reply["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	meta["window_offscreen"] = true
	reply["_meta"] = meta
	encoded, _ := json.Marshal(reply)
	return encoded
}

// withWindowOtherSpace attaches structured _meta.window_other_space=true (and
// _meta.window_ax_unresolved=true / _meta.window_auto_surface when applicable)
// so runtime helpers distinguish live windows on another macOS Space from
// hidden/minimized ghost windows and honor focus takeover & browser isolation.
func withWindowOtherSpace(result json.RawMessage, axUnresolved, autoSurface bool) json.RawMessage {
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	meta, _ := reply["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	meta["window_other_space"] = true
	if axUnresolved {
		meta["window_ax_unresolved"] = true
	}
	meta["window_auto_surface"] = autoSurface
	reply["_meta"] = meta
	encoded, _ := json.Marshal(reply)
	return encoded
}

// withDegradedReason attaches structured _meta.degraded_reason metadata so
// runtime helpers detect degraded window reads without parsing prose after
// structuredContent is stripped.
func withDegradedReason(result json.RawMessage, reason string) json.RawMessage {
	reason = strings.TrimSpace(reason)
	if reason == "" {
		return result
	}
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	meta, _ := reply["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	meta["degraded_reason"] = reason
	reply["_meta"] = meta
	encoded, _ := json.Marshal(reply)
	return encoded
}

var cuaTimingCode = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,64}$`)

func cuaTimingStatus(output json.RawMessage, callErr error) (callFailed, driverFailed bool, code, subcode string) {
	if len(output) == 0 {
		if callErr == nil {
			return false, false, "", ""
		}
		errCode := uiruntime.ErrorCode(callErr)
		if errCode == "" {
			errCode = extractUIErrorCode(callErr.Error())
		}
		if !cuaTimingCode.MatchString(errCode) {
			errCode = ""
		}
		return true, false, errCode, ""
	}
	driverFailed = failed(output)
	if driverFailed {
		var reply struct {
			Structured struct {
				Code          string          `json:"code"`
				DriverSubcode string          `json:"driver_subcode"`
				Error         json.RawMessage `json:"error"`
			} `json:"structuredContent"`
		}
		if json.Unmarshal(output, &reply) == nil {
			var errObj struct {
				Code string `json:"code"`
			}
			_ = json.Unmarshal(reply.Structured.Error, &errObj)
			for _, candidate := range []string{reply.Structured.Code, errObj.Code} {
				if cuaTimingCode.MatchString(candidate) {
					code = candidate
					break
				}
			}
			for _, candidate := range []string{reply.Structured.DriverSubcode, errObj.Code} {
				if candidate != "" && candidate != code && cuaTimingCode.MatchString(candidate) {
					subcode = candidate
					break
				}
			}
			return true, true, code, subcode
		}
	}
	if callErr != nil {
		errCode := uiruntime.ErrorCode(callErr)
		if errCode == "" {
			errCode = extractUIErrorCode(callErr.Error())
		}
		if cuaTimingCode.MatchString(errCode) {
			code = errCode
		}
	}
	return callErr != nil || driverFailed, driverFailed, code, subcode
}

// failed reports whether a driver result is an error.
func failed(result json.RawMessage) bool {
	var reply struct {
		IsError bool `json:"isError"`
	}
	return json.Unmarshal(result, &reply) != nil || reply.IsError
}
