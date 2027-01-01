package localtools

import (
	"encoding/json"
	"strings"
)

func extractComputerTargetHintMeta(method string, callArgs, result json.RawMessage) (pid int, windowID int64, hasExplicitAppTarget bool, sharedHostPID bool) {
	var args struct {
		App         string  `json:"app"`
		Application string  `json:"application"`
		BundleID    string  `json:"bundle_id"`
		PID         float64 `json:"pid"`
		WindowID    float64 `json:"window_id"`
	}
	_ = json.Unmarshal(callArgs, &args)
	var resp struct {
		Structured struct {
			PID        float64 `json:"pid"`
			WindowID   float64 `json:"window_id"`
			Exe        string  `json:"exe"`
			Executable string  `json:"executable"`
			Windows    []struct {
				PID      float64 `json:"pid"`
				WindowID float64 `json:"window_id"`
				AppName  string  `json:"app_name"`
				Exe      string  `json:"exe"`
			} `json:"windows"`
		} `json:"structuredContent"`
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
	}
	_ = json.Unmarshal(result, &resp)
	hasExplicitAppTarget = method == "launch_app" ||
		method == "open_application" ||
		strings.TrimSpace(args.App) != "" ||
		strings.TrimSpace(args.Application) != "" ||
		strings.TrimSpace(args.BundleID) != ""
	pid = int(args.PID)
	windowID = int64(args.WindowID)
	if isApplicationFrameHostName(resp.Structured.Exe) || isApplicationFrameHostName(resp.Structured.Executable) {
		sharedHostPID = true
	}
	if hasExplicitAppTarget && len(resp.Structured.Windows) > 0 {
		win0 := resp.Structured.Windows[0]
		if isApplicationFrameHostName(win0.AppName) || isApplicationFrameHostName(win0.Exe) {
			sharedHostPID = true
		}
		if pid <= 0 && win0.PID > 0 {
			pid = int(win0.PID)
		}
		if windowID <= 0 && win0.WindowID > 0 {
			windowID = int64(win0.WindowID)
		}
	}
	if pid <= 0 {
		pid = int(resp.Structured.PID)
	}
	if windowID <= 0 {
		windowID = int64(resp.Structured.WindowID)
	}
	if pid <= 0 || windowID <= 0 {
		for _, part := range resp.Content {
			trimmed := strings.TrimSpace(part.Text)
			if strings.HasPrefix(trimmed, "{") && strings.HasSuffix(trimmed, "}") {
				var meta struct {
					PID      float64 `json:"pid"`
					WindowID float64 `json:"window_id"`
				}
				if json.Unmarshal([]byte(trimmed), &meta) == nil {
					if pid <= 0 && meta.PID > 0 {
						pid = int(meta.PID)
					}
					if windowID <= 0 && meta.WindowID > 0 {
						windowID = int64(meta.WindowID)
					}
				}
			}
		}
	}
	return pid, windowID, hasExplicitAppTarget, sharedHostPID
}

func (u *uiExecution) observeSiteHint(rawURL string) {
	u.lastLearnedTargetKey = ""
	u.lastAppHintKey = ""
	u.lastHintPID = 0
	u.lastHintWID = 0
	u.lastHintSharedHostPID = false
	if !u.features.SiteHints {
		return
	}
	host, regSite, targetKey, ok := canonicalSiteHintTarget(rawURL)
	if !ok {
		return
	}
	u.lastLearnedTargetKey = targetKey
	key, baseHint, hasStatic := lookupStaticSiteHint(host, regSite)
	learnedText := ""
	if u.manager != nil {
		learnedText = u.manager.LearnedUIHintText(u.tenantID, u.ownerActorID, targetKey)
	}
	if !hasStatic && learnedText == "" {
		return
	}
	if key == "" {
		key = targetKey
	}
	hint := combineBoundedUIHint(baseHint, learnedText)
	if hint == "" {
		return
	}
	u.lastAppHintKey = key
	if u.injectedAppHints == nil {
		u.injectedAppHints = map[string]bool{}
	}
	if u.injectedAppHints[key] {
		return
	}
	u.injectedAppHints[key] = true
	u.pendingAppHints = append(u.pendingAppHints, hint)
}

func (u *uiExecution) notePendingUIQuirk(quirk learnedUIQuirk) {
	if !u.features.SiteHints || u.lastLearnedTargetKey == "" || !isValidLearnedUIQuirk(quirk) {
		return
	}
	if u.pendingQuirks == nil {
		u.pendingQuirks = map[string]learnedUIQuirk{}
	}
	u.pendingQuirks[u.lastLearnedTargetKey] = quirk
}

func (u *uiExecution) commitRecoveredUIQuirk() {
	if !u.features.SiteHints || u.manager == nil || u.lastLearnedTargetKey == "" || len(u.pendingQuirks) == 0 {
		return
	}
	quirk, pending := u.pendingQuirks[u.lastLearnedTargetKey]
	if !pending {
		return
	}
	delete(u.pendingQuirks, u.lastLearnedTargetKey)
	_ = u.manager.RecordLearnedUIQuirk(u.tenantID, u.ownerActorID, u.lastLearnedTargetKey, quirk)
}
