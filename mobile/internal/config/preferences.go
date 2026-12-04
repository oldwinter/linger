package config

import "strings"

// LanguagePreference controls whether the app follows the OS language or forces a locale.
type LanguagePreference string

const (
	LanguageSystem LanguagePreference = "system"
	LanguageEN     LanguagePreference = "en"
	LanguageZhHans LanguagePreference = "zh-Hans"
)

// ParseThemePreference parses a user-supplied theme preference string.
func ParseThemePreference(raw string) (ThemePreference, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "system", "auto":
		return ThemeSystem, true
	case "light":
		return ThemeLight, true
	case "dark":
		return ThemeDark, true
	default:
		return ThemeSystem, false
	}
}

// NormalizeThemePreference normalizes any theme value to a valid ThemePreference.
func NormalizeThemePreference(raw string) ThemePreference {
	t, _ := ParseThemePreference(raw)
	return t
}

// ParseLanguagePreference parses a user-supplied language preference string.
func ParseLanguagePreference(raw string) (LanguagePreference, bool) {
	norm := strings.ToLower(strings.TrimSpace(strings.ReplaceAll(raw, "_", "-")))
	switch norm {
	case "", "system", "auto":
		return LanguageSystem, true
	case "en":
		return LanguageEN, true
	case "zh":
		return LanguageZhHans, true
	default:
		if strings.HasPrefix(norm, "en-") {
			return LanguageEN, true
		}
		if strings.HasPrefix(norm, "zh-") {
			return LanguageZhHans, true
		}
		return LanguageSystem, false
	}
}

// NormalizeLanguagePreference normalizes any language value to a valid LanguagePreference.
func NormalizeLanguagePreference(raw string) LanguagePreference {
	lang, _ := ParseLanguagePreference(raw)
	return lang
}

// Default Edge AI guardrail constants.
const (
	DefaultEdgeMaxMemoryMB       = 1024
	MinEdgeMaxMemoryMB           = 256
	MaxEdgeMaxMemoryMB           = 4096
	DefaultEdgeMinBatteryPercent = 20
	MinEdgeMinBatteryPercent     = 5
	MaxEdgeMinBatteryPercent     = 80
)

// EdgeAIPreferences configures LingerX Mobile's opt-in on-device small model runtime,
// resource guardrails, and per-scenario feature toggles.
type EdgeAIPreferences struct {
	Enabled                 bool   `json:"enabled,omitempty"`
	Backend                 string `json:"backend,omitempty"`
	BridgeURL               string `json:"bridge_url,omitempty"`
	MaxMemoryMB             int    `json:"max_memory_mb,omitempty"`
	MinBatteryPercent       int    `json:"min_battery_percent,omitempty"`
	ThermalGuard            string `json:"thermal_guard,omitempty"`
	SecretGuardMode         string `json:"secret_guard_mode,omitempty"`
	VoiceStructureDisabled  bool   `json:"voice_structure_disabled,omitempty"`
	HybridSearchDisabled    bool   `json:"hybrid_search_disabled,omitempty"`
	DecisionTriageDisabled  bool   `json:"decision_triage_disabled,omitempty"`
	DraftGuardDisabled      bool   `json:"draft_guard_disabled,omitempty"`
	EmergencyAssistDisabled bool   `json:"emergency_assist_disabled,omitempty"`
}

// NormalizeEdgeAIPreferences clamps numeric budgets and normalizes enum fields.
func NormalizeEdgeAIPreferences(p EdgeAIPreferences) EdgeAIPreferences {
	switch strings.ToLower(strings.TrimSpace(p.Backend)) {
	case "builtin", "llama_cpp", "apple_fm", "mlx_swift", "litert":
		p.Backend = strings.ToLower(strings.TrimSpace(p.Backend))
	default:
		p.Backend = "auto"
	}
	p.BridgeURL = strings.TrimRight(strings.TrimSpace(p.BridgeURL), "/")
	if p.MaxMemoryMB <= 0 {
		p.MaxMemoryMB = DefaultEdgeMaxMemoryMB
	} else if p.MaxMemoryMB < MinEdgeMaxMemoryMB {
		p.MaxMemoryMB = MinEdgeMaxMemoryMB
	} else if p.MaxMemoryMB > MaxEdgeMaxMemoryMB {
		p.MaxMemoryMB = MaxEdgeMaxMemoryMB
	}
	if p.MinBatteryPercent <= 0 {
		p.MinBatteryPercent = DefaultEdgeMinBatteryPercent
	} else if p.MinBatteryPercent < MinEdgeMinBatteryPercent {
		p.MinBatteryPercent = MinEdgeMinBatteryPercent
	} else if p.MinBatteryPercent > MaxEdgeMinBatteryPercent {
		p.MinBatteryPercent = MaxEdgeMinBatteryPercent
	}
	switch strings.ToLower(strings.TrimSpace(p.ThermalGuard)) {
	case "strict", "off":
		p.ThermalGuard = strings.ToLower(strings.TrimSpace(p.ThermalGuard))
	default:
		p.ThermalGuard = "balanced"
	}
	switch strings.ToLower(strings.TrimSpace(p.SecretGuardMode)) {
	case "warn":
		p.SecretGuardMode = "warn"
	default:
		p.SecretGuardMode = "block"
	}
	return p
}

// EffectiveBackend returns the normalized preferred backend selector.
func (p EdgeAIPreferences) EffectiveBackend() string {
	return NormalizeEdgeAIPreferences(p).Backend
}

// EffectiveMaxMemoryMB returns the normalized memory budget in megabytes.
func (p EdgeAIPreferences) EffectiveMaxMemoryMB() int {
	return NormalizeEdgeAIPreferences(p).MaxMemoryMB
}

// EffectiveMinBatteryPercent returns the normalized minimum battery floor.
func (p EdgeAIPreferences) EffectiveMinBatteryPercent() int {
	return NormalizeEdgeAIPreferences(p).MinBatteryPercent
}

// EffectiveThermalGuard returns "strict", "balanced", or "off".
func (p EdgeAIPreferences) EffectiveThermalGuard() string {
	return NormalizeEdgeAIPreferences(p).ThermalGuard
}

// EffectiveSecretGuardMode returns "block" or "warn".
func (p EdgeAIPreferences) EffectiveSecretGuardMode() string {
	return NormalizeEdgeAIPreferences(p).SecretGuardMode
}

// VoiceStructureEnabled reports whether Scenario A (voice-to-structured Pocket Notes) is active.
func (p EdgeAIPreferences) VoiceStructureEnabled() bool {
	return p.Enabled && !p.VoiceStructureDisabled
}

// HybridSearchEnabled reports whether Scenario B (offline hybrid FTS5 + vector search) is active.
func (p EdgeAIPreferences) HybridSearchEnabled() bool {
	return p.Enabled && !p.HybridSearchDisabled
}

// DecisionTriageEnabled reports whether Scenario C (commute decision risk triage) is active.
func (p EdgeAIPreferences) DecisionTriageEnabled() bool {
	return p.Enabled && !p.DecisionTriageDisabled
}

// DraftGuardEnabled reports whether Scenario D (pre-send secret guard & polish) is active.
func (p EdgeAIPreferences) DraftGuardEnabled() bool {
	return p.Enabled && !p.DraftGuardDisabled
}

// EmergencyAssistEnabled reports whether Scenario E (offline mini Another Me) is active.
func (p EdgeAIPreferences) EmergencyAssistEnabled() bool {
	return p.Enabled && !p.EmergencyAssistDisabled
}

// UpdatePreferences persists mobile app update settings, skipped versions,
// and GitHub Releases polling metadata.
type UpdatePreferences struct {
	AutoCheckDisabled bool   `json:"auto_check_disabled,omitempty"`
	SkippedVersion    string `json:"skipped_version,omitempty"`
	LastCheckedAtUnix int64  `json:"last_checked_at_unix,omitempty"`
	ETag              string `json:"etag,omitempty"`
}

// AutoCheckEnabled reports whether silent update checks on launch are enabled (on by default).
func (p UpdatePreferences) AutoCheckEnabled() bool {
	return !p.AutoCheckDisabled
}

// NormalizeUpdatePreferences trims persisted update strings and guards negative timestamps.
func NormalizeUpdatePreferences(p UpdatePreferences) UpdatePreferences {
	ver := strings.TrimSpace(p.SkippedVersion)
	ver = strings.TrimPrefix(ver, "v")
	ver = strings.TrimPrefix(ver, "V")
	p.SkippedVersion = strings.TrimSpace(ver)
	p.ETag = strings.TrimSpace(p.ETag)
	if p.LastCheckedAtUnix < 0 {
		p.LastCheckedAtUnix = 0
	}
	return p
}
