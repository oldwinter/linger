package permission

import (
	"fmt"
	"net/url"
	"path"
	"slices"
	"strings"
)

// validateReadOnlyGH permits only explicit read-only GitHub CLI inspection
// commands against github.com and rejects write flags, non-GET methods, and
// non-github.com hosts.
func validateReadOnlyGH(args []string) (bool, string) {
	if len(args) == 0 {
		return false, "gh requires an allowlisted read-only subcommand"
	}
	for i := 0; i < len(args); i++ {
		arg := args[i]
		name, eqVal, hasEq := strings.Cut(arg, "=")

		// Enforce github.com host only.
		if name == "--hostname" {
			host := eqVal
			if !hasEq {
				if i+1 >= len(args) {
					return false, "gh --hostname requires a value"
				}
				i++
				host = args[i]
			}
			if !strings.EqualFold(strings.TrimSpace(host), "github.com") {
				return false, fmt.Sprintf("gh non-github.com host %q is forbidden in read_only_sweep mode", host)
			}
			continue
		}
		if name == "-R" || name == "--repo" {
			repo := eqVal
			if !hasEq {
				if i+1 >= len(args) {
					return false, "gh --repo requires a value"
				}
				i++
				repo = args[i]
			}
			if reason := checkGHRepoHost(repo); reason != "" {
				return false, reason
			}
			continue
		}
		if arg == "-w" || arg == "--web" {
			return false, "gh --web is forbidden in read_only_sweep mode"
		}
		if name == "-X" || name == "--method" {
			method := eqVal
			if !hasEq {
				if i+1 >= len(args) {
					return false, "gh --method requires a value"
				}
				i++
				method = args[i]
			}
			if !strings.EqualFold(strings.TrimSpace(method), "GET") {
				return false, fmt.Sprintf("gh HTTP method %q is forbidden in read_only_sweep mode", method)
			}
			continue
		}
		if name == "-f" || name == "-F" || name == "--field" || name == "--raw-field" || name == "--input" ||
			name == "--output" || name == "--dir" || name == "--clobber" || name == "--download" || name == "-D" {
			return false, fmt.Sprintf("gh mutating flag %q is forbidden in read_only_sweep mode", arg)
		}
		if strings.HasPrefix(arg, "-") && !strings.HasPrefix(arg, "--") && len(arg) > 2 {
			if strings.ContainsAny(arg[1:], "fFXwD") {
				return false, fmt.Sprintf("gh flag %q is forbidden in read_only_sweep mode", arg)
			}
		}
	}

	group := args[0]
	if group == "api" {
		return validateReadOnlyGHAPI(args[1:])
	}
	if len(args) < 2 {
		return false, fmt.Sprintf("gh %q requires an allowlisted read-only subcommand", group)
	}
	sub := args[1]
	allowedSubcommands := map[string][]string{
		"pr":      {"list", "view", "checks", "diff", "status"},
		"issue":   {"list", "view", "status"},
		"run":     {"list", "view"},
		"repo":    {"view", "list"},
		"release": {"list", "view"},
		"search":  {"issues", "prs", "commits", "code", "repos"},
	}
	if allowed, ok := allowedSubcommands[group]; ok && slices.Contains(allowed, sub) {
		return true, ""
	}
	return false, fmt.Sprintf("gh subcommand \"%s %s\" is not in the read_only_sweep allowlist", group, sub)
}

func checkGHRepoHost(repo string) string {
	trimmed := strings.TrimSpace(repo)
	if trimmed == "" {
		return "gh --repo must not be empty"
	}
	if strings.Contains(trimmed, "://") {
		parsed, err := url.Parse(trimmed)
		if err != nil || parsed.Scheme != "https" || !strings.EqualFold(parsed.Hostname(), "github.com") || parsed.User != nil {
			return fmt.Sprintf("gh repo URL %q must target https://github.com without credentials", repo)
		}
		return ""
	}
	parts := strings.Split(trimmed, "/")
	if len(parts) >= 3 && !strings.EqualFold(parts[0], "github.com") {
		return fmt.Sprintf("gh repo host %q is forbidden in read_only_sweep mode", parts[0])
	}
	return ""
}

func validateReadOnlyGHAPI(args []string) (bool, string) {
	endpoints := make([]string, 0, 1)
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			endpoints = append(endpoints, args[i+1:]...)
			break
		}
		if strings.HasPrefix(arg, "-") {
			name, _, hasEq := strings.Cut(arg, "=")
			if !hasEq && slices.Contains([]string{"--hostname", "-X", "--method", "-H", "--header", "-q", "--jq", "-t", "--template", "--cache", "-p", "--preview"}, name) && i+1 < len(args) {
				i++
			}
			continue
		}
		endpoints = append(endpoints, arg)
	}
	if len(endpoints) == 0 {
		return false, "gh api requires a read-only endpoint"
	}
	if len(endpoints) > 1 {
		return false, "gh api accepts only a single read-only endpoint in read_only_sweep mode"
	}
	return validateReadOnlyGHAPIEndpoint(endpoints[0])
}

func validateReadOnlyGHAPIEndpoint(endpoint string) (bool, string) {
	trimmed := strings.TrimSpace(endpoint)
	if trimmed == "" {
		return false, "gh api requires a read-only endpoint"
	}
	if strings.ContainsRune(trimmed, '\\') {
		return false, fmt.Sprintf("gh api endpoint %q contains forbidden backslash", endpoint)
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Opaque != "" {
		return false, fmt.Sprintf("gh api endpoint %q is invalid", endpoint)
	}
	isURL := strings.Contains(trimmed, "://") || strings.HasPrefix(trimmed, "//") || parsed.Scheme != "" || parsed.Host != ""
	if isURL {
		if !strings.EqualFold(parsed.Scheme, "https") || parsed.User != nil {
			return false, fmt.Sprintf("gh api URL %q must use https without embedded credentials", endpoint)
		}
		host := strings.ToLower(strings.TrimSuffix(parsed.Hostname(), "."))
		if host != "api.github.com" && host != "github.com" {
			return false, fmt.Sprintf("gh api non-github.com host %q is forbidden in read_only_sweep mode", host)
		}
	}

	candidates := []string{parsed.Path}
	if parsed.RawPath != "" && parsed.RawPath != parsed.Path {
		candidates = append(candidates, parsed.RawPath)
	}
	if unescaped, uErr := url.PathUnescape(parsed.Path); uErr == nil && unescaped != parsed.Path {
		candidates = append(candidates, unescaped)
	}
	for _, rawPath := range candidates {
		if hasDotDotPathSegment(rawPath) {
			return false, fmt.Sprintf("gh api path traversal %q is forbidden in read_only_sweep mode", endpoint)
		}
		cleaned := strings.TrimLeft(strings.ToLower(path.Clean("/"+rawPath)), "/")
		if cleaned == "" {
			return false, "gh api requires a read-only endpoint"
		}
		if isForbiddenGHGraphQLPath(cleaned) {
			return false, "gh api graphql is forbidden in read_only_sweep mode"
		}
	}
	return true, ""
}

func hasDotDotPathSegment(rawPath string) bool {
	for _, seg := range strings.Split(rawPath, "/") {
		if seg == ".." {
			return true
		}
		if unescaped, err := url.PathUnescape(seg); err == nil && unescaped == ".." {
			return true
		}
	}
	return false
}

func isForbiddenGHGraphQLPath(cleaned string) bool {
	return cleaned == "graphql" ||
		strings.HasPrefix(cleaned, "graphql/") ||
		cleaned == "api/graphql" ||
		strings.HasPrefix(cleaned, "api/graphql/")
}

var readOnlySweepTeamHubPaths = [][]string{
	{"message", "read"},
	{"message", "search"},
	{"docs", "list"},
	{"docs", "get"},
	{"knowledge", "search"},
	{"knowledge", "read"},
	{"task", "check"},
	{"work-items", "list"},
	{"work-items", "get"},
	{"work-item", "list"},
	{"work-item", "get"},
	{"tracking-items", "list"},
	{"automation", "list"},
	{"automation", "show"},
	{"automation", "runs"},
	{"routine", "list"},
	{"routine", "show"},
	{"routine", "runs"},
	{"mcp", "list"},
	{"agent", "list"},
	{"agent", "get"},
	{"agent", "look-around", "get"},
	{"agent", "look-around", "list"},
	{"agent", "look-around", "suggest"},
	{"agent", "suggest"},
}

func validateReadOnlyTeamHub(args []string) (bool, string) {
	if len(args) < 2 {
		return false, "teamhub requires an allowlisted read-only subcommand"
	}
	var matched []string
	for _, allowed := range readOnlySweepTeamHubPaths {
		if len(args) >= len(allowed) && slices.Equal(args[:len(allowed)], allowed) {
			if len(allowed) > len(matched) {
				matched = allowed
			}
		}
	}
	if len(matched) == 0 {
		return false, fmt.Sprintf("teamhub subcommand %q is not in the read_only_sweep allowlist", strings.Join(args[:min(len(args), 3)], " "))
	}
	rest := args[len(matched):]
	for _, arg := range rest {
		name, _, _ := strings.Cut(arg, "=")
		switch name {
		case "-o", "--output", "--file", "--message-file", "--prompt-file", "--requirement-file":
			return false, fmt.Sprintf("teamhub file I/O flag %q is forbidden in read_only_sweep mode", arg)
		}
	}
	return true, ""
}
