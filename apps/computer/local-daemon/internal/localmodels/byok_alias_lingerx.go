package localmodels

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	byokAliasSchema   = "localmodels.byok-alias/v1"
	byokAliasFileName = "byok-alias.json"
	// MaxByokDisplayNameRunes caps optional BYOK display aliases in runes.
	MaxByokDisplayNameRunes = 64
)

type byokAliasRecord struct {
	Schema      string `json:"schema"`
	BaseURL     string `json:"base_url"`
	Path        string `json:"path,omitempty"`
	Endpoint    string `json:"endpoint,omitempty"`
	ModelID     string `json:"model_id"`
	DisplayName string `json:"display_name,omitempty"`
}

// SanitizeByokDisplayName trims surrounding whitespace, strips control
// characters, and caps the display alias at MaxByokDisplayNameRunes runes.
// Empty results mean "no alias; fall back to ModelID".
func SanitizeByokDisplayName(raw string) string {
	if raw == "" {
		return ""
	}
	cleaned := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, raw)
	cleaned = strings.TrimSpace(cleaned)
	if cleaned == "" {
		return ""
	}
	if utf8.RuneCountInString(cleaned) <= MaxByokDisplayNameRunes {
		return cleaned
	}
	var b strings.Builder
	count := 0
	for _, r := range cleaned {
		if count >= MaxByokDisplayNameRunes {
			break
		}
		b.WriteRune(r)
		count++
	}
	return strings.TrimSpace(b.String())
}

// SaveByokAlias atomically persists (0600) an optional UI-only display alias
// for the saved BYOK model in <stateDir>/byok-alias.json without modifying
// byok.json or altering the upstream wire ModelID. An empty displayName clears
// any previously stored alias.
func SaveByokAlias(stateDir string, creds ByokCredentials, displayName string) error {
	if strings.TrimSpace(stateDir) == "" {
		return nil
	}
	path := filepath.Join(stateDir, byokAliasFileName)
	sanitized := SanitizeByokDisplayName(displayName)
	if sanitized == "" {
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	rec := byokAliasRecord{
		Schema:      byokAliasSchema,
		BaseURL:     strings.TrimSpace(creds.BaseURL),
		Path:        strings.TrimSpace(creds.Path),
		Endpoint:    strings.TrimSpace(creds.Endpoint),
		ModelID:     strings.TrimSpace(creds.ModelID),
		DisplayName: sanitized,
	}
	return writePrivateJSON(path, rec)
}

// LoadByokAlias returns the persisted UI display alias when it matches the
// active BYOK credentials' endpoint and real ModelID; otherwise returns empty
// so stale aliases never bleed onto a different model.
func LoadByokAlias(stateDir string, creds *ByokCredentials) string {
	if strings.TrimSpace(stateDir) == "" || creds == nil {
		return ""
	}
	path := filepath.Join(stateDir, byokAliasFileName)
	raw, err := readBounded(path, 8*1024)
	if err != nil {
		return ""
	}
	var rec byokAliasRecord
	if json.Unmarshal(raw, &rec) != nil || rec.Schema != byokAliasSchema {
		return ""
	}
	if strings.TrimSpace(rec.ModelID) != strings.TrimSpace(creds.ModelID) ||
		strings.TrimSpace(rec.BaseURL) != strings.TrimSpace(creds.BaseURL) ||
		strings.TrimSpace(rec.Path) != strings.TrimSpace(creds.Path) ||
		strings.TrimSpace(rec.Endpoint) != strings.TrimSpace(creds.Endpoint) {
		return ""
	}
	return SanitizeByokDisplayName(rec.DisplayName)
}

// AttachByokDisplayName attaches the matching UI-only display alias onto a
// redacted wire.ByokSummary while keeping ModelID intact.
func AttachByokDisplayName(stateDir string, creds *ByokCredentials, summary wire.ByokSummary) wire.ByokSummary {
	if !summary.Configured || creds == nil {
		return summary
	}
	summary.DisplayName = LoadByokAlias(stateDir, creds)
	return summary
}

// ByokDisplayLabel returns the configured display alias if set, otherwise the
// real ModelID.
func ByokDisplayLabel(stateDir string, creds *ByokCredentials) string {
	if creds == nil {
		return ""
	}
	if alias := LoadByokAlias(stateDir, creds); alias != "" {
		return alias
	}
	return strings.TrimSpace(creds.ModelID)
}
