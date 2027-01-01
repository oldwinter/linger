package localtools

import (
	"encoding/json"
	"strings"
	"unicode/utf8"
)

func (u *uiExecution) playbook() string {
	_, hasBrowser := u.endpoints["browser"]
	_, hasComputer := u.endpoints["computer"]
	if u.features.GuideV2 {
		return buildUIPlaybookV2ForSession(u.targetOS(), hasBrowser, hasComputer, u.features, u.phoneBrowser)
	}
	return buildUIPlaybookForSession(u.targetOS(), hasBrowser, hasComputer, u.phoneBrowser)
}

func (u *uiExecution) playbookForCall(receipts []uiDispatchReceipt) string {
	_, hasBrowser := u.endpoints["browser"]
	_, hasComputer := u.endpoints["computer"]
	if !u.features.GuideV2 {
		if u.guideInjected {
			return ""
		}
		u.guideInjected = true
		u.guideBrowserInjected = hasBrowser
		u.guideComputerInjected = hasComputer
		return u.playbook()
	}
	usedBrowser := false
	usedComputer := false
	for _, r := range receipts {
		switch r.Server {
		case "browser":
			usedBrowser = true
		case "computer":
			usedComputer = true
		}
	}
	if !u.guideInjected {
		u.guideInjected = true
		wantBrowser := hasBrowser
		wantComputer := hasComputer
		if usedBrowser && !usedComputer {
			wantComputer = false
		} else if usedComputer && !usedBrowser {
			wantBrowser = false
		}
		u.guideBrowserInjected = wantBrowser
		u.guideComputerInjected = wantComputer
		return buildUIPlaybookV2ForSession(u.targetOS(), wantBrowser, wantComputer, u.features, u.phoneBrowser)
	}
	var extra []string
	if usedBrowser && hasBrowser && !u.guideBrowserInjected {
		u.guideBrowserInjected = true
		extra = append(extra, buildUIPlaybookSurfaceSection(u.targetOS(), "browser", u.features, u.phoneBrowser))
	}
	if usedComputer && hasComputer && !u.guideComputerInjected {
		u.guideComputerInjected = true
		extra = append(extra, buildUIPlaybookSurfaceSection(u.targetOS(), "computer", u.features, u.phoneBrowser))
	}
	return strings.Join(extra, "\n\n")
}

// compactHelpMethods trims verbose schema prose from ui.help responses so
// inspecting driver methods stays compact (~1.2K tokens instead of ~8.5K) and
// never crowds out 16K-32K local-model context windows.
func compactHelpMethods(topic string, methods []tool) []tool {
	listed := make([]tool, len(methods))
	for i, m := range methods {
		if topic == "browser" {
			m.Name = strings.TrimPrefix(m.Name, "browser_")
		}
		m.Description = compactHelpText(m.Description, 100)
		m.InputSchema = compactHelpSchema(m.InputSchema)
		listed[i] = m
	}
	return listed
}

func compactHelpText(text string, maxBytes int) string {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return ""
	}
	if nl := strings.IndexByte(trimmed, '\n'); nl >= 0 {
		trimmed = strings.TrimSpace(trimmed[:nl])
	}
	if idx := strings.Index(trimmed, ". "); idx > 0 && idx+1 <= maxBytes {
		return trimmed[:idx+1]
	}
	if len(trimmed) <= maxBytes {
		return trimmed
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(trimmed[cut]) {
		cut--
	}
	if sp := strings.LastIndexByte(trimmed[:cut], ' '); sp > maxBytes/2 {
		cut = sp
	}
	return strings.TrimRight(trimmed[:cut], " ,;:") + "..."
}

func compactHelpSchema(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return raw
	}
	var schema any
	if json.Unmarshal(raw, &schema) != nil {
		return raw
	}
	compactHelpSchemaNode(schema)
	encoded, err := json.Marshal(schema)
	if err != nil {
		return raw
	}
	return encoded
}

func compactHelpSchemaNode(node any) {
	switch v := node.(type) {
	case map[string]any:
		if _, isBool := v["additionalProperties"].(bool); isBool {
			delete(v, "additionalProperties")
		}
		delete(v, "description")
		delete(v, "title")
		for key, child := range v {
			switch key {
			case "enum", "const", "default", "examples":
				continue
			case "properties", "patternProperties", "$defs", "definitions":
				if container, ok := child.(map[string]any); ok {
					for _, sub := range container {
						compactHelpSchemaNode(sub)
					}
					continue
				}
			}
			compactHelpSchemaNode(child)
		}
	case []any:
		for _, item := range v {
			compactHelpSchemaNode(item)
		}
	}
}
