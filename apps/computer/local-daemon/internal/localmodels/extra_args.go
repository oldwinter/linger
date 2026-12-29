package localmodels

import (
	"errors"
	"fmt"
	"strings"
	"unicode"
)

type blockedLongOption struct {
	display string
	name    string
}

// ValidateExtraCLIArgs checks user-supplied CLI arguments against blocked long
// and short options. It rejects control and shell metacharacters, the "--"
// option terminator, exact/equals/underscore/abbreviated long flags, single-dash
// long-flag aliases, and exact/equals/attached/bundled short flags.
func ValidateExtraCLIArgs(extraArgs, blockedLong, blockedShort []string) error {
	longOpts := make([]blockedLongOption, 0, len(blockedLong))
	for _, b := range blockedLong {
		display := strings.TrimSpace(b)
		name := canonicalLongFlagName(strings.TrimPrefix(display, "--"))
		if name != "" {
			longOpts = append(longOpts, blockedLongOption{display: display, name: name})
		}
	}

	shortOpts := make(map[rune]string, len(blockedShort))
	for _, b := range blockedShort {
		trimmed := strings.TrimSpace(b)
		if !strings.HasPrefix(trimmed, "-") || strings.HasPrefix(trimmed, "--") {
			continue
		}
		runes := []rune(trimmed[1:])
		if len(runes) == 1 {
			shortOpts[runes[0]] = trimmed
		}
	}

	for _, raw := range extraArgs {
		for _, r := range raw {
			if unicode.IsControl(r) {
				return errors.New("extra arg contains forbidden control or shell characters")
			}
		}
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if strings.ContainsAny(trimmed, ";|&$`<>") {
			return errors.New("extra arg contains forbidden control or shell characters")
		}
		if trimmed == "--" {
			return errors.New(`extra arg "--" is forbidden`)
		}
		if strings.HasPrefix(trimmed, "--") {
			flagPart, _, _ := strings.Cut(trimmed, "=")
			head, _, _ := strings.Cut(flagPart, " ")
			name := canonicalLongFlagName(strings.TrimPrefix(head, "--"))
			if name == "" {
				return errors.New("extra arg contains malformed long flag")
			}
			for _, blocked := range longOpts {
				if name == blocked.name || strings.HasPrefix(blocked.name, name) {
					return fmt.Errorf("extra arg %q is forbidden", blocked.display)
				}
			}
			continue
		}
		if strings.HasPrefix(trimmed, "-") && len(trimmed) > 1 {
			cluster, _, _ := strings.Cut(trimmed[1:], "=")
			head, _, _ := strings.Cut(cluster, " ")
			if len(head) >= 2 {
				singleLong := canonicalLongFlagName(head)
				for _, blocked := range longOpts {
					if singleLong == blocked.name {
						return fmt.Errorf("extra arg %q is forbidden", blocked.display)
					}
				}
			}
			for _, r := range cluster {
				if r == '/' || r == '\\' || r == ':' || r == '.' {
					break
				}
				if orig, blocked := shortOpts[r]; blocked {
					return fmt.Errorf("extra arg %q is forbidden", orig)
				}
			}
		}
	}
	return nil
}

func canonicalLongFlagName(raw string) string {
	return strings.ReplaceAll(strings.ToLower(strings.TrimSpace(raw)), "_", "-")
}
