package localtools

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

var (
	// Matches leading window header like `Window "BI Report"`, `- Window "Save As"`, or `window="BI Report"`.
	observedWindowHeaderPattern = regexp.MustCompile(`(?i)(?:^|\n)\s*(?:-\s+)?(?:\[\d+\]\s*)?(?:window(?:\s+title)?|AXWindow)\s*(?:=|:|\s)\s*"([^"\n]+)"`)
	// Detects secure/password AX roles even when the element has an empty or
	// omitted title (e.g. `[4] AXSecureTextField ""` or `[4] AXSecureTextField [focused]`).
	observedSecureLinePattern = regexp.MustCompile(`(?i)\b(axsecuretextfield|securetextfield|secure_text_field|axpasswordfield|passwordfield)\b|input\[type=["']?password["']?\]|\[secure\]`)
)

type observedToolCallPayload struct {
	title           string
	appName         string
	browserURL      string
	isPrivate       bool
	body            string
	isSecureFocused bool
}

func parseObservedToolCallPayload(callArgs, result json.RawMessage) observedToolCallPayload {
	var args struct {
		WindowTitle string `json:"window_title"`
		Title       string `json:"title"`
		AppName     string `json:"app_name"`
		App         string `json:"app"`
		URL         string `json:"url"`
		Incognito   bool   `json:"incognito"`
	}
	_ = json.Unmarshal(callArgs, &args)

	var resp struct {
		WindowTitle string          `json:"window_title"`
		Title       string          `json:"title"`
		AppName     string          `json:"app_name"`
		URL         string          `json:"url"`
		Text        string          `json:"text"`
		Content     json.RawMessage `json:"content"`
		Structured  struct {
			Tree        string `json:"tree_markdown"`
			Text        string `json:"text"`
			WindowTitle string `json:"window_title"`
			Title       string `json:"title"`
			AppName     string `json:"app_name"`
			URL         string `json:"url"`
			Incognito   bool   `json:"incognito"`
			Private     bool   `json:"private"`
			IsSecure    bool   `json:"is_secure"`
		} `json:"structuredContent"`
	}
	_ = json.Unmarshal(result, &resp)

	body := firstNonEmptyString(resp.Structured.Tree, resp.Text, resp.Structured.Text, extractCompactContentText(resp.Content, len(result)))
	title := firstNonEmptyString(resp.Structured.WindowTitle, resp.Structured.Title, resp.WindowTitle, resp.Title, args.WindowTitle, args.Title)
	if title == "" && body != "" {
		if m := observedWindowHeaderPattern.FindStringSubmatch(body); len(m) > 1 {
			title = strings.TrimSpace(m[1])
		}
	}
	return observedToolCallPayload{
		title:           title,
		appName:         firstNonEmptyString(resp.Structured.AppName, resp.AppName, args.AppName, args.App),
		browserURL:      firstNonEmptyString(resp.Structured.URL, resp.URL, args.URL),
		isPrivate:       args.Incognito || resp.Structured.Incognito || resp.Structured.Private,
		body:            body,
		isSecureFocused: resp.Structured.IsSecure,
	}
}

func buildObservedTakeoverBoundaryFromBody(
	meta uiruntime.TakeoverBoundarySnapshot,
	body string,
	exclusions []uiruntime.PrivacyExclusionRule,
) uiruntime.TakeoverBoundarySnapshot {
	builder := uiruntime.NewTakeoverBoundaryStreamBuilder(meta, exclusions)
	trimmedMetaTitle := strings.TrimSpace(meta.WindowTitle)
	if !builder.Sensitive() && body != "" {
		rest := body
		for rest != "" {
			var rawLine string
			if idx := strings.IndexByte(rest, '\n'); idx >= 0 {
				rawLine = rest[:idx]
				rest = rest[idx+1:]
			} else {
				rawLine = rest
				rest = ""
			}
			line := strings.TrimSpace(rawLine)
			if line == "" {
				continue
			}
			// Inspect secure/password indicators BEFORE the titled-element parser
			// so untitled fields like `[4] AXSecureTextField ""` or
			// `[4] AXSecureTextField [focused]` ALWAYS trip the privacy fuse.
			if mayContainSecureLineMarker(line) && observedSecureLinePattern.MatchString(line) {
				builder.MarkSensitive("secure_input_field")
				break
			}
			role, rawTitle, ok := parseObservedAXRow(line)
			if !ok {
				if !builder.AddUnstructuredLine(line) {
					break
				}
				continue
			}
			title := strings.TrimSpace(rawTitle)
			if strings.EqualFold(role, "window") || strings.EqualFold(role, "AXWindow") {
				// The primary window title is already evaluated on meta (with
				// truncation tracking); still inspect any distinct extra window
				// headers as unstructured lines so nothing slips past privacy.
				if title != "" && title != trimmedMetaTitle {
					if !builder.AddUnstructuredLine(title) {
						break
					}
				}
				continue
			}
			state := extractObservedAXState(line)
			if state == "secure" || containsASCIIFold(role, "secure") || containsASCIIFold(role, "password") {
				builder.MarkSensitive("secure_input_field")
				break
			}
			if !builder.AddElement(uiruntime.TakeoverAXElementSummary{
				Role:  role,
				Title: stripNonPrintables(title),
				State: state,
			}) {
				break
			}
		}
	}
	snap, decision := builder.Build()
	if decision.Sensitive {
		snap.IsSecureFocused = true
		snap.Elements = nil
	}
	return snap
}

func mayContainSecureLineMarker(line string) bool {
	return containsASCIIFold(line, "secure") || containsASCIIFold(line, "password") ||
		strings.Contains(line, "\u017f")
}

func containsASCIIFold(s, lowerNeedle string) bool {
	n := len(lowerNeedle)
	if n == 0 || len(s) < n {
		return false
	}
	first := lowerNeedle[0]
	firstUpper := first
	if first >= 'a' && first <= 'z' {
		firstUpper = first - ('a' - 'A')
	}
	limit := len(s) - n
	for i := 0; i <= limit; i++ {
		if s[i] != first && s[i] != firstUpper {
			continue
		}
		matched := true
		for j := 1; j < n; j++ {
			c := s[i+j]
			if c >= 'A' && c <= 'Z' {
				c += 'a' - 'A'
			}
			if c != lowerNeedle[j] {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

func isASCIIWhitespace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\r' || b == '\f'
}

func isAXRoleChar(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') ||
		b == '_' || b == '.' || b == ':' || b == '-'
}

// parseObservedAXRow matches concise AX summary lines of the form
// `(?:-\s+)?(?:\[\d+\]\s*)?([A-Za-z][A-Za-z0-9_.:-]{1,48})\s+"([^"]+)"`
// with zero heap allocations.
func parseObservedAXRow(line string) (role, title string, ok bool) {
	i := 0
	n := len(line)
	for i < n && isASCIIWhitespace(line[i]) {
		i++
	}
	if i+1 < n && line[i] == '-' && isASCIIWhitespace(line[i+1]) {
		i++
		for i < n && isASCIIWhitespace(line[i]) {
			i++
		}
	}
	if i < n && line[i] == '[' {
		j := i + 1
		for j < n && line[j] >= '0' && line[j] <= '9' {
			j++
		}
		if j > i+1 && j < n && line[j] == ']' {
			i = j + 1
			for i < n && isASCIIWhitespace(line[i]) {
				i++
			}
		}
	}
	if i >= n {
		return "", "", false
	}
	c0 := line[i]
	if !((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z')) {
		return "", "", false
	}
	roleStart := i
	i++
	for i < n && i-roleStart < 49 && isAXRoleChar(line[i]) {
		i++
	}
	if i-roleStart < 2 {
		return "", "", false
	}
	role = line[roleStart:i]
	if i >= n || !isASCIIWhitespace(line[i]) {
		return "", "", false
	}
	for i < n && isASCIIWhitespace(line[i]) {
		i++
	}
	if i >= n || line[i] != '"' {
		return "", "", false
	}
	titleStart := i + 1
	relEnd := strings.IndexByte(line[titleStart:], '"')
	if relEnd <= 0 {
		return "", "", false
	}
	return role, line[titleStart : titleStart+relEnd], true
}

func extractObservedAXState(line string) string {
	for i := 0; i < len(line); i++ {
		if line[i] != '[' {
			continue
		}
		relEnd := strings.IndexByte(line[i+1:], ']')
		if relEnd < 0 {
			return ""
		}
		tag := line[i+1 : i+1+relEnd]
		switch tag {
		case "selected", "checked", "unchecked", "expanded", "collapsed",
			"active", "disabled", "enabled", "focused", "secure":
			return tag
		}
		i += relEnd + 1
	}
	return ""
}

func stripNonPrintables(s string) string {
	hasControl := false
	for _, r := range s {
		if unicode.IsControl(r) {
			hasControl = true
			break
		}
	}
	if !hasControl {
		return s
	}
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, s)
}
