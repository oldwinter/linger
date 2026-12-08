// Package wikisync handles Personal Wiki vault synchronization (Git/Obsidian
// frontmatter and link conversion) and sanitized public Knowledge Garden
// export with fail-closed secret scanning.
package wikisync

import (
	"fmt"
	"path"
	"regexp"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
)

// SecretFinding mirrors agentpackage.SecretFinding without leaking raw secret bytes.
type SecretFinding = agentpackage.SecretFinding

// GardenLinkFormat selects how internal Wiki links are rewritten for a public
// digital garden export.
type GardenLinkFormat string

const (
	// GardenLinkFormatMarkdown rewrites internal links as standard relative Markdown links.
	GardenLinkFormatMarkdown GardenLinkFormat = "markdown"
	// GardenLinkFormatObsidian rewrites internal links as Obsidian [[slug|alias]] wikilinks.
	GardenLinkFormatObsidian GardenLinkFormat = "obsidian"
)

// GardenExportOptions controls how a Wiki page is sanitized for public digital
// garden publishing.
type GardenExportOptions struct {
	LinkFormat         GardenLinkFormat
	IncludeFrontmatter bool
	AnonymizeContacts  bool
}

// DefaultGardenExportOptions returns safe defaults for public Knowledge Garden
// publishing (Markdown links, clean frontmatter, private contacts anonymized).
func DefaultGardenExportOptions() GardenExportOptions {
	return GardenExportOptions{
		LinkFormat:         GardenLinkFormatMarkdown,
		IncludeFrontmatter: true,
		AnonymizeContacts:  true,
	}
}

// GardenExportInput describes one Wiki page to scan and sanitize.
type GardenExportInput struct {
	DocumentID string
	PageKey    string
	Title      string
	Collection string
	UpdatedAt  string
	Markdown   string
	Options    GardenExportOptions
}

// GardenRedaction summarizes one class of private data stripped during export.
type GardenRedaction struct {
	Kind        string `json:"kind"`
	Count       int    `json:"count"`
	Description string `json:"description"`
}

// GardenExportResult holds either a hard-blocked secret finding report or the
// verified, sanitized public Markdown ready for confirmation and publishing.
type GardenExportResult struct {
	Blocked           bool              `json:"blocked"`
	Slug              string            `json:"slug"`
	Findings          []SecretFinding   `json:"findings"`
	Redactions        []GardenRedaction `json:"redactions"`
	SanitizedMarkdown string            `json:"sanitized_markdown"`
}

type extraSecretRule struct {
	name     string
	severity string
	pattern  *regexp.Regexp
}

// extraSensitiveTextRules mirrors the free-text token patterns from
// apps/node-services/src/sensitive-text.ts on top of agentpackage.ScanContent.
var extraSensitiveTextRules = []extraSecretRule{
	{
		name:     "linger_context_token",
		severity: "critical",
		pattern:  regexp.MustCompile(`\b(?:mcp|cli)_ctx_[A-Za-z0-9_-]{32,}\b`),
	},
	{
		name:     "playwright_extension_token",
		severity: "critical",
		pattern:  regexp.MustCompile(`(?i)\bPLAYWRIGHT_MCP_EXTENSION_TOKEN\s*=\s*["']?[A-Za-z0-9_-]{8,}["']?`),
	},
	{
		name:     "http_cookie_header",
		severity: "high",
		pattern:  regexp.MustCompile(`(?i)(?:^|[\s;])(?:set-)?cookie\s*[:=]\s*[^\s"'\x60;]{12,}`),
	},
	{
		name:     "proxy_authorization_header",
		severity: "high",
		pattern:  regexp.MustCompile(`(?i)\bproxy-authorization\s*[:=]\s*[^\s"'\x60]{12,}`),
	},
	{
		name:     "inline_data_uri_secret_blob",
		severity: "high",
		pattern:  regexp.MustCompile(`(?i)data:[^\s,;]+;base64,[A-Za-z0-9+/=_-]{64,}`),
	},
}

var (
	// Internal TeamHub/LingerX links and citations.
	mdTeamHubLinkPattern     = regexp.MustCompile(`\[([^\]]*)\]\(teamhub://[^)\s]+(?:\s+"[^"]*")?\)`)
	bareTeamHubURIPattern    = regexp.MustCompile(`\bteamhub://[^\s<>)\]"'` + "`" + `]+`)
	mdInternalRoutePattern   = regexp.MustCompile(`\[([^\]]*)\]\((?:https?://(?:localhost|127\.0\.0\.1)(?::\d+)?)?/t/[A-Za-z0-9_-]+/(?:rooms|documents|work-items|memory|wiki)/[^)\s]+(?:\s+"[^"]*")?\)`)
	bareInternalRoutePattern = regexp.MustCompile(`(?:https?://(?:localhost|127\.0\.0\.1)(?::\d+)?)?/t/[A-Za-z0-9_-]+/(?:rooms|documents|work-items)/[A-Za-z0-9_/?=&#.-]+`)

	// Internal LingerX/TeamHub entity IDs.
	internalIDPattern = regexp.MustCompile(`\b(?:room|actor_anotherme|actor|document_version|document_revision|document|workitem|tenant|thread|message|wiki|capture_session)_[a-f0-9]{12,}\b|\braw_[a-f0-9]{16}_[a-f0-9]{16}\b`)

	// Private intranet URLs (loopback, RFC1918, CGNAT/Tailscale, link-local, or private intranet TLDs).
	privateIntranetURLPattern = regexp.MustCompile(`(?i)\b(?:https?|wss?|ssh|ftps?|sftp|redis|rediss|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|amqps?)://(?:(?:localhost|\[::1\]|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2})|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:internal|local|corp|lan|intranet|home\.arpa))(?::\d{1,5})?(?:/[^\s<>)\]"'` + "`" + `]*)?`)

	// Bare private IPv4 addresses (RFC1918, CGNAT/Tailscale, link-local) with optional :port.
	barePrivateIPv4Pattern = regexp.MustCompile(`(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2})(?::\d{1,5})?`)

	// Personal email addresses.
	emailPattern = regexp.MustCompile(`\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b`)

	// International or formatted phone numbers (guards against ISO dates & versions).
	phonePattern = regexp.MustCompile(`(?:\+\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,4}|\(\d{3}\)\s*\d{3}[\s.-]\d{4})`)

	// Mainland China 11-digit mobile numbers (plain or grouped with spaces/dashes).
	cnMobilePhonePattern = regexp.MustCompile(`1[3-9]\d(?:[\s-]\d{4}[\s-]\d{4}|\d{8})`)

	// Private contact and client links (Markdown and Obsidian WikiLink forms).
	mdContactLinkPattern       = regexp.MustCompile(`\[([^\]]+)\]\((?:\.\./|\./|/)?(?:contacts|clients)/[a-z0-9._/-]+\.md(?:#[^)\s]+)?\)`)
	obsidianContactLinkPattern = regexp.MustCompile(`\[\[(?:contacts|clients)/([a-z0-9._/-]+)(?:#[^|\]]+)?(?:\|([^\]]+))?\]\]`)

	// Private session/chat transcript links (Markdown and Obsidian WikiLink forms).
	mdSessionLinkPattern       = regexp.MustCompile(`\[([^\]]+)\]\((?:\.\./|\./|/)?sessions/[a-z0-9._/-]+\.md(?:#[^)\s]+)?\)`)
	obsidianSessionLinkPattern = regexp.MustCompile(`\[\[sessions/([a-z0-9._/-]+)(?:#[^|\]]+)?(?:\|([^\]]+))?\]\]`)

	// Internal non-contact relative Wiki links.
	mdRelativeWikiLinkPattern = regexp.MustCompile(`\[([^\]]+)\]\(((?:\.\./|\./)?(?:[a-z0-9._-]+/)*[a-z0-9._-]+\.md(?:#[^)\s]+)?)\)`)

	// Heading detector for private citation sections.
	markdownH2Pattern = regexp.MustCompile(`^##\s+(.+?)\s*$`)

	// Non-alphanumeric slug sanitizer.
	slugUnsafePattern = regexp.MustCompile(`[^a-z0-9-]+`)
)

// ScanSecretsForGarden scans content with both agentpackage.ScanContent and
// sensitive-text token patterns. Findings strictly omit matched secret values.
func ScanSecretsForGarden(file, content string) []SecretFinding {
	findings := agentpackage.ScanContent(file, content)
	seen := make(map[string]struct{}, len(findings))
	for _, f := range findings {
		seen[fmt.Sprintf("%s:%d:%d:%s", f.File, f.Line, f.Column, f.Rule)] = struct{}{}
	}

	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	for idx, lineText := range lines {
		lineNo := idx + 1
		for _, rule := range extraSensitiveTextRules {
			for _, match := range rule.pattern.FindAllStringIndex(lineText, -1) {
				col := match[0] + 1
				key := fmt.Sprintf("%s:%d:%d:%s", file, lineNo, col, rule.name)
				if _, dup := seen[key]; dup {
					continue
				}
				seen[key] = struct{}{}
				findings = append(findings, SecretFinding{
					File:           file,
					Line:           lineNo,
					Column:         col,
					Rule:           rule.name,
					Severity:       rule.severity,
					MaskedLocation: fmt.Sprintf("%s:%d:%d [redacted %d chars]", file, lineNo, col, match[1]-match[0]),
				})
			}
		}
	}

	slices.SortFunc(findings, func(a, b SecretFinding) int {
		if a.File != b.File {
			return strings.Compare(a.File, b.File)
		}
		if a.Line != b.Line {
			return a.Line - b.Line
		}
		if a.Column != b.Column {
			return a.Column - b.Column
		}
		return strings.Compare(a.Rule, b.Rule)
	})
	return findings
}

// SanitizeForGarden runs mandatory secret detection and strips internal links,
// private identifiers, personal emails, and private contact links before
// emitting public digital garden Markdown.
func SanitizeForGarden(input GardenExportInput) GardenExportResult {
	fileLabel := strings.TrimSpace(input.PageKey)
	if fileLabel == "" {
		fileLabel = strings.TrimSpace(input.Title)
	}
	if fileLabel == "" {
		fileLabel = "wiki-page.md"
	}
	slug := GardenSlug(input.PageKey, input.Title)

	// 1. Hard-block gate on raw input before any transformation.
	rawFindings := ScanSecretsForGarden(fileLabel, input.Markdown)
	if len(rawFindings) > 0 {
		return GardenExportResult{
			Blocked:    true,
			Slug:       slug,
			Findings:   rawFindings,
			Redactions: []GardenRedaction{},
		}
	}

	opts := input.Options
	if opts.LinkFormat == "" {
		opts.LinkFormat = GardenLinkFormatMarkdown
	}

	counts := map[string]int{}
	body := strings.ReplaceAll(input.Markdown, "\r\n", "\n")

	// Strip any existing sync frontmatter so internal IDs never leak into public output.
	if _, strippedBody, hadFM := ParseVaultMarkdown(body); hadFM {
		body = strippedBody
		counts["internal_frontmatter"]++
	}

	// 2. Strip private teamhub:// links & internal workspace citations.
	body = replaceOutsideCodeFences(body, func(segment string) string {
		segment = mdTeamHubLinkPattern.ReplaceAllStringFunc(segment, func(match string) string {
			counts["teamhub_links"]++
			sub := mdTeamHubLinkPattern.FindStringSubmatch(match)
			if len(sub) > 1 {
				label := strings.TrimSpace(sub[1])
				if isPureCitationLabel(label) {
					return ""
				}
				return label
			}
			return ""
		})
		segment = bareTeamHubURIPattern.ReplaceAllStringFunc(segment, func(_ string) string {
			counts["teamhub_links"]++
			return ""
		})
		segment = mdInternalRoutePattern.ReplaceAllStringFunc(segment, func(match string) string {
			counts["internal_citations"]++
			sub := mdInternalRoutePattern.FindStringSubmatch(match)
			if len(sub) > 1 {
				label := strings.TrimSpace(sub[1])
				if isPureCitationLabel(label) {
					return ""
				}
				return label
			}
			return ""
		})
		segment = bareInternalRoutePattern.ReplaceAllStringFunc(segment, func(_ string) string {
			counts["internal_citations"]++
			return "[redacted-internal-link]"
		})
		return segment
	})

	// 3. Redact private emails, phone numbers, internal entity IDs, and intranet addresses everywhere.
	body = emailPattern.ReplaceAllStringFunc(body, func(match string) string {
		lower := strings.ToLower(match)
		if strings.HasSuffix(lower, "@example.com") ||
			strings.HasSuffix(lower, "@example.org") ||
			strings.HasSuffix(lower, "@example.test") ||
			strings.HasSuffix(lower, "@example.net") {
			return match
		}
		counts["personal_emails"]++
		return "[redacted-email]"
	})

	body = phonePattern.ReplaceAllStringFunc(body, func(_ string) string {
		counts["phone_numbers"]++
		return "[redacted-phone]"
	})
	body = redactChineseMobileNumbers(body, counts)

	body = internalIDPattern.ReplaceAllStringFunc(body, func(_ string) string {
		counts["internal_ids"]++
		return "[redacted-id]"
	})

	body = privateIntranetURLPattern.ReplaceAllStringFunc(body, func(_ string) string {
		counts["internal_addresses"]++
		return "[redacted-internal-address]"
	})
	body = redactBarePrivateIPv4(body, counts)

	// 4. Anonymize or delink private contact, client, and session references.
	body = replaceOutsideCodeFences(body, func(segment string) string {
		segment = mdContactLinkPattern.ReplaceAllStringFunc(segment, func(match string) string {
			counts["private_contacts"]++
			if opts.AnonymizeContacts {
				return "[redacted-contact]"
			}
			sub := mdContactLinkPattern.FindStringSubmatch(match)
			if len(sub) > 1 {
				return strings.TrimSpace(sub[1])
			}
			return "[redacted-contact]"
		})
		segment = obsidianContactLinkPattern.ReplaceAllStringFunc(segment, func(match string) string {
			counts["private_contacts"]++
			if opts.AnonymizeContacts {
				return "[redacted-contact]"
			}
			sub := obsidianContactLinkPattern.FindStringSubmatch(match)
			if len(sub) > 2 && strings.TrimSpace(sub[2]) != "" {
				return strings.TrimSpace(sub[2])
			}
			return "[redacted-contact]"
		})
		segment = mdSessionLinkPattern.ReplaceAllStringFunc(segment, func(_ string) string {
			counts["internal_citations"]++
			return "[redacted-internal-link]"
		})
		segment = obsidianSessionLinkPattern.ReplaceAllStringFunc(segment, func(_ string) string {
			counts["internal_citations"]++
			return "[redacted-internal-link]"
		})
		return segment
	})

	// 5. Rewrite remaining internal Wiki links into clean public garden links.
	body = replaceOutsideCodeFences(body, func(segment string) string {
		return mdRelativeWikiLinkPattern.ReplaceAllStringFunc(segment, func(match string) string {
			sub := mdRelativeWikiLinkPattern.FindStringSubmatch(match)
			if len(sub) < 3 {
				return match
			}
			label := sub[1]
			rawHref := sub[2]
			resolved, anchor := resolveRelativePageKey(input.PageKey, rawHref)
			if resolved == "" {
				return match
			}
			targetSlug := GardenSlug(resolved, "")
			if opts.LinkFormat == GardenLinkFormatObsidian {
				if anchor != "" {
					return fmt.Sprintf("[[%s%s|%s]]", targetSlug, anchor, label)
				}
				return fmt.Sprintf("[[%s|%s]]", targetSlug, label)
			}
			return fmt.Sprintf("[%s](./%s.md%s)", label, targetSlug, anchor)
		})
	})

	// 6. Prune private-only Sources / References bullets that became empty or redacted.
	body, prunedSources := prunePrivateSourceBullets(body)
	if prunedSources > 0 {
		counts["private_source_entries"] += prunedSources
	}

	body = normalizeBlankLines(body)

	// 7. Prepend clean public YAML frontmatter if enabled.
	finalMarkdown := body
	if opts.IncludeFrontmatter {
		frontmatter := renderGardenFrontmatter(input.Title, slug, input.Collection, input.UpdatedAt)
		finalMarkdown = frontmatter + "\n" + strings.TrimLeft(body, "\n")
	}
	if !strings.HasSuffix(finalMarkdown, "\n") {
		finalMarkdown += "\n"
	}

	// 8. Defense-in-depth post-scan on final emitted bytes.
	postFindings := ScanSecretsForGarden(fileLabel, finalMarkdown)
	if len(postFindings) > 0 {
		return GardenExportResult{
			Blocked:    true,
			Slug:       slug,
			Findings:   postFindings,
			Redactions: []GardenRedaction{},
		}
	}

	return GardenExportResult{
		Blocked:           false,
		Slug:              slug,
		Findings:          []SecretFinding{},
		Redactions:        buildRedactionSummary(counts),
		SanitizedMarkdown: finalMarkdown,
	}
}

// GardenSlug derives a deterministic URL-safe slug from pageKey or title.
func GardenSlug(pageKey, title string) string {
	base := strings.TrimSpace(pageKey)
	if base != "" {
		base = strings.TrimSuffix(base, ".md")
		base = strings.TrimSuffix(base, "/index")
		base = path.Base(base)
	}
	if base == "" || base == "." || base == "/" {
		base = strings.TrimSpace(title)
	}
	lower := strings.ToLower(base)
	cleaned := strings.Trim(slugUnsafePattern.ReplaceAllString(lower, "-"), "-")
	if cleaned == "" {
		return "wiki-page"
	}
	return cleaned
}

func renderGardenFrontmatter(title, slug, collection, updatedAt string) string {
	safeTitle := strings.TrimSpace(title)
	if safeTitle == "" {
		safeTitle = slug
	}
	lines := []string{
		"---",
		fmt.Sprintf("title: %s", yamlQuote(safeTitle)),
		fmt.Sprintf("slug: %s", yamlQuote(slug)),
	}
	if c := strings.TrimSpace(collection); c != "" {
		lines = append(lines, fmt.Sprintf("collection: %s", yamlQuote(c)))
	}
	if u := strings.TrimSpace(updatedAt); u != "" {
		lines = append(lines, fmt.Sprintf("updated_at: %s", yamlQuote(u)))
	}
	lines = append(lines,
		"published_from: lingerx-wiki",
		"sanitized: true",
		"---",
	)
	return strings.Join(lines, "\n")
}

func isPureCitationLabel(label string) bool {
	trimmed := strings.TrimSpace(label)
	if trimmed == "" {
		return true
	}
	if strings.HasPrefix(trimmed, "[") && strings.HasSuffix(trimmed, "]") {
		trimmed = strings.TrimSpace(trimmed[1 : len(trimmed)-1])
	}
	if trimmed == "" {
		return true
	}
	// Citation markers like "1", "S1", "source", "msg", "chat".
	for _, r := range trimmed {
		if (r < '0' || r > '9') && r != 'S' && r != 's' {
			return false
		}
	}
	return true
}

func prunePrivateSourceBullets(markdown string) (string, int) {
	lines := strings.Split(markdown, "\n")
	out := make([]string, 0, len(lines))
	inSources := false
	pruned := 0
	var sectionLines []string
	var sectionHeading string

	flushSection := func() {
		if sectionHeading == "" {
			return
		}
		hasContent := false
		for _, line := range sectionLines {
			if strings.TrimSpace(line) != "" {
				hasContent = true
				break
			}
		}
		if hasContent {
			out = append(out, sectionHeading)
			out = append(out, sectionLines...)
		}
		sectionHeading = ""
		sectionLines = nil
	}

	for _, line := range lines {
		if m := markdownH2Pattern.FindStringSubmatch(line); len(m) > 1 {
			if inSources {
				flushSection()
			}
			norm := strings.ToLower(strings.TrimSpace(m[1]))
			if norm == "sources" || norm == "references" || norm == "raw sources" {
				inSources = true
				sectionHeading = line
				sectionLines = nil
				continue
			}
			inSources = false
			out = append(out, line)
			continue
		}
		if !inSources {
			out = append(out, line)
			continue
		}
		trimmed := strings.TrimSpace(line)
		isBullet := strings.HasPrefix(trimmed, "- ") || strings.HasPrefix(trimmed, "* ")
		if isBullet {
			bodyText := strings.TrimSpace(trimmed[2:])
			if isPrivateSourceBullet(bodyText) {
				pruned++
				continue
			}
		}
		sectionLines = append(sectionLines, line)
	}
	if inSources {
		flushSection()
	}
	return strings.Join(out, "\n"), pruned
}

func normalizeBlankLines(markdown string) string {
	lines := strings.Split(markdown, "\n")
	out := make([]string, 0, len(lines))
	blankRun := 0
	for _, line := range lines {
		trimmedRight := strings.TrimRight(line, " \t")
		if trimmedRight == "" {
			blankRun++
			if blankRun <= 2 {
				out = append(out, "")
			}
			continue
		}
		blankRun = 0
		out = append(out, trimmedRight)
	}
	return strings.TrimSpace(strings.Join(out, "\n"))
}

func buildRedactionSummary(counts map[string]int) []GardenRedaction {
	catalog := []struct {
		kind string
		desc string
	}{
		{"internal_frontmatter", "Stripped internal LingerX sync frontmatter metadata"},
		{"teamhub_links", "Stripped internal teamhub:// private links"},
		{"internal_citations", "Stripped internal workspace room and document citation links"},
		{"personal_emails", "Redacted personal email addresses"},
		{"phone_numbers", "Redacted phone numbers"},
		{"internal_ids", "Redacted internal room, actor, document, and work-item IDs"},
		{"internal_addresses", "Redacted private intranet URLs and internal IP addresses"},
		{"private_contacts", "Anonymized private contact references"},
		{"private_source_entries", "Removed private conversation and email source bullets"},
	}
	out := make([]GardenRedaction, 0, len(counts))
	for _, entry := range catalog {
		if n := counts[entry.kind]; n > 0 {
			out = append(out, GardenRedaction{
				Kind:        entry.kind,
				Count:       n,
				Description: entry.desc,
			})
		}
	}
	return out
}

func redactChineseMobileNumbers(text string, counts map[string]int) string {
	locs := cnMobilePhonePattern.FindAllStringIndex(text, -1)
	if len(locs) == 0 {
		return text
	}
	var out strings.Builder
	last := 0
	for _, loc := range locs {
		start, end := loc[0], loc[1]
		if start > 0 && isAlphaNumByte(text[start-1]) {
			continue
		}
		if end < len(text) && isAlphaNumByte(text[end]) {
			continue
		}
		out.WriteString(text[last:start])
		out.WriteString("[redacted-phone]")
		counts["phone_numbers"]++
		last = end
	}
	if last == 0 {
		return text
	}
	out.WriteString(text[last:])
	return out.String()
}

func redactBarePrivateIPv4(text string, counts map[string]int) string {
	locs := barePrivateIPv4Pattern.FindAllStringIndex(text, -1)
	if len(locs) == 0 {
		return text
	}
	var out strings.Builder
	last := 0
	for _, loc := range locs {
		start, end := loc[0], loc[1]
		if start > 0 {
			prev := text[start-1]
			if isAlphaNumByte(prev) || prev == '.' {
				continue
			}
		}
		if end < len(text) {
			next := text[end]
			if isAlphaNumByte(next) || (next == '.' && end+1 < len(text) && isAlphaNumByte(text[end+1])) {
				continue
			}
		}
		if !isValidIPv4WithOptionalPort(text[start:end]) {
			continue
		}
		out.WriteString(text[last:start])
		out.WriteString("[redacted-internal-address]")
		counts["internal_addresses"]++
		last = end
	}
	if last == 0 {
		return text
	}
	out.WriteString(text[last:])
	return out.String()
}

func isValidIPv4WithOptionalPort(raw string) bool {
	host := raw
	if colon := strings.IndexByte(raw, ':'); colon >= 0 {
		host = raw[:colon]
		port := raw[colon+1:]
		if len(port) == 0 || len(port) > 5 {
			return false
		}
		p := 0
		for i := range len(port) {
			ch := port[i]
			if ch < '0' || ch > '9' {
				return false
			}
			p = p*10 + int(ch-'0')
		}
		if p < 1 || p > 65535 {
			return false
		}
	}
	parts := strings.Split(host, ".")
	if len(parts) != 4 {
		return false
	}
	for _, part := range parts {
		if len(part) == 0 || len(part) > 3 {
			return false
		}
		v := 0
		for i := range len(part) {
			ch := part[i]
			if ch < '0' || ch > '9' {
				return false
			}
			v = v*10 + int(ch-'0')
		}
		if v > 255 {
			return false
		}
	}
	return true
}

func isAlphaNumByte(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_'
}

func isPrivateSourceBullet(bodyText string) bool {
	if bodyText == "" ||
		strings.Contains(bodyText, "[redacted-id]") ||
		strings.Contains(bodyText, "[redacted-internal-link]") ||
		strings.Contains(bodyText, "[redacted-email]") ||
		strings.Contains(bodyText, "[redacted-phone]") ||
		strings.Contains(bodyText, "[redacted-contact]") ||
		strings.Contains(bodyText, "[redacted-internal-address]") {
		return true
	}
	lower := strings.ToLower(bodyText)
	for _, marker := range []string{
		"gmail:",
		"email:",
		"mail:",
		"dm:",
		"direct message",
		"private chat",
		"slack dm",
		"room transcript",
		"room message",
		// Localized CJK private-chat and email source prefixes.
		"\u79c1\u804a",
		"\u90ae\u4ef6",
	} {
		if strings.HasPrefix(lower, marker) || strings.Contains(lower, " "+marker) {
			return true
		}
	}
	return false
}
