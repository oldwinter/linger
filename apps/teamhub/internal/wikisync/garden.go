// Package wikisync handles Personal Wiki vault synchronization (Git/Obsidian
// frontmatter and link conversion) and sanitized public Knowledge Garden
// export with fail-closed secret scanning.
package wikisync

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/netip"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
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
	LinkFormat          GardenLinkFormat
	IncludeFrontmatter  bool
	AnonymizeContacts   bool
	EnforceAllowedLinks bool
	AllowedPageSlugs    map[string]string
	SlugOverride        string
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
	Title             string            `json:"title,omitempty"`
	Findings          []SecretFinding   `json:"findings"`
	Redactions        []GardenRedaction `json:"redactions"`
	SanitizedMarkdown string            `json:"sanitized_markdown"`
}

type extraSecretRule struct {
	name       string
	severity   string
	pattern    *regexp.Regexp
	lowerHints []string
}

// extraSensitiveTextRules mirrors the free-text token patterns from
// apps/node-services/src/sensitive-text.ts on top of agentpackage.ScanContent.
var extraSensitiveTextRules = []extraSecretRule{
	{
		name:       "linger_context_token",
		severity:   "critical",
		pattern:    regexp.MustCompile(`\b(?:mcp|cli)_ctx_[A-Za-z0-9_-]{32,}\b`),
		lowerHints: []string{"mcp_ctx_", "cli_ctx_"},
	},
	{
		name:       "playwright_extension_token",
		severity:   "critical",
		pattern:    regexp.MustCompile(`(?i)\bPLAYWRIGHT_MCP_EXTENSION_TOKEN\s*=\s*["']?[A-Za-z0-9_-]{8,}["']?`),
		lowerHints: []string{"playwright_mcp_extension_token"},
	},
	{
		name:       "http_cookie_header",
		severity:   "high",
		pattern:    regexp.MustCompile(`(?i)(?:^|[\s;])(?:set-)?cookie\s*[:=]\s*[^\s"'\x60;]{12,}`),
		lowerHints: []string{"cookie"},
	},
	{
		name:       "proxy_authorization_header",
		severity:   "high",
		pattern:    regexp.MustCompile(`(?i)\bproxy-authorization\s*[:=]\s*[^\s"'\x60]{12,}`),
		lowerHints: []string{"proxy-authorization"},
	},
	{
		name:       "inline_data_uri_secret_blob",
		severity:   "high",
		pattern:    regexp.MustCompile(`(?i)data:[^\s,;]+;base64,[A-Za-z0-9+/=_-]{64,}`),
		lowerHints: []string{";base64,"},
	},
}

var (
	// Internal TeamHub/LingerX links and citations.
	mdTeamHubLinkPattern     = regexp.MustCompile(`(?i)\[([^\]]*)\]\([ \t]*<?teamhub://[^)>\r\n]+>?\)`)
	bareTeamHubURIPattern    = regexp.MustCompile(`(?i)\bteamhub://[^\s<>)\]"'` + "`" + `]+`)
	mdInternalRoutePattern   = regexp.MustCompile(`(?i)\[([^\]]*)\]\([ \t]*<?(?:https?://[^/\s)>]+)?/t/[A-Za-z0-9_-]+/(?:rooms|documents|work-items|memory|wiki)/[^)>\r\n]+>?\)`)
	bareInternalRoutePattern = regexp.MustCompile(`(?i)(?:https?://[^/\s<>)\]"'` + "`" + `]+)?/t/[A-Za-z0-9_-]+/(?:rooms|documents|work-items|memory|wiki)/[^\s<>)\]"'` + "`" + `]+`)

	// Internal LingerX/TeamHub entity IDs.
	internalIDPattern = regexp.MustCompile(`\b(?:room|actor_anotherme|actor|document_version|document_revision|document|workitem|tenant|thread|message|wiki|capture_session)_[a-f0-9]{12,}\b|\braw_[a-f0-9]{16}_[a-f0-9]{16}\b`)

	// Candidate URLs for intranet / loopback / IPv6 / unspecified host redaction.
	candidateIntranetURLPattern = regexp.MustCompile(`(?i)\b(?:https?|wss?|ssh|ftps?|sftp|redis|rediss|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|amqps?)://(?:[^\s/@<>)\]"'` + "`" + `]+@)?(?:\[[^\]\s<>)"'` + "`" + `]+\](?::\d{1,5})?(?:[/?#][^\s<>)\]"'` + "`" + `]*)?|[^\s<>)\]"'` + "`" + `]+)`)

	// Match host-shaped candidates only. The same classifier handles URLs and bare hosts.
	bareHostPattern = regexp.MustCompile(`(?i)\[[a-f0-9:.]+(?:%[a-z0-9_.-]+)?\](?::\d{1,5})?|[a-f0-9]*:[a-f0-9:.]*:[a-f0-9:.]*(?:%[a-z0-9_.-]+)?|(?:localhost|(?:[a-z0-9_-]+\.)+(?:localhost|internal|local|corp|lan|intranet|home\.arpa)|(?:\d{1,3}\.){3}\d{1,3})(?::\d{1,5})?`)

	// Personal email addresses.
	emailPattern = regexp.MustCompile(`\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b`)

	// International or formatted phone numbers (guards against ISO dates & versions).
	phonePattern = regexp.MustCompile(`(?:\+\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,4}|\(\d{3}\)\s*\d{3}[\s.-]\d{4})`)

	// Mainland China 11-digit mobile numbers (plain or grouped with spaces/dashes).
	cnMobilePhonePattern = regexp.MustCompile(`1[3-9]\d(?:[\s-]\d{4}[\s-]\d{4}|\d{8})`)

	// Generic Markdown links/embeds and Obsidian WikiLinks for normalized private-collection redaction.
	mdGenericLinkPattern       = regexp.MustCompile(`(!?)\[([^\]]*)\]\([ \t]*(?:<([^>\r\n]+)>|([^)\r\n]+?))[ \t]*(?:["'][^"'\r\n]*["'])?[ \t]*\)`)
	obsidianGenericLinkPattern = regexp.MustCompile(`(!?)\[\[[ \t]*([^\]|#\r\n]+)(?:#[^|\]\r\n]+)?(?:\|([^\]\r\n]+))?\]\]`)

	// Internal non-contact relative Wiki links and .md embeds (supports ASCII, uppercase, CJK,
	// percent-encoded paths, and angle-bracket targets containing spaces).
	mdRelativeWikiLinkPattern = regexp.MustCompile(`(?i)(!?)\[([^\]]+)\]\([ \t]*(?:<([^>\r\n]+\.md(?:#[^>\r\n]+)?)>|((?:\.\./|\./|/)?[^():\s<>]+\.md(?:#[^)>\s]+)?))[ \t]*(?:["'][^"'\r\n]*["'])?[ \t]*\)`)

	// Markdown reference-style link definitions: [label]: target "optional title"
	mdReferenceLinkDefPattern = regexp.MustCompile(`(?im)^[ ]{0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\r\n]+)>|([^\s\r\n]+))(?:[ \t]+.*)?$`)

	// Heading detector for private citation sections (H2-H6).
	markdownHeadingPattern = regexp.MustCompile(`^(#{2,6})\s+(.+?)\s*$`)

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
		lowerLine := strings.ToLower(lineText)
		for _, rule := range extraSensitiveTextRules {
			if len(rule.lowerHints) > 0 {
				hit := false
				for _, h := range rule.lowerHints {
					if strings.Contains(lowerLine, h) {
						hit = true
						break
					}
				}
				if !hit {
					continue
				}
			}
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
	slug := strings.TrimSpace(input.Options.SlugOverride)
	if slug == "" {
		slug = GardenSlug(input.PageKey, input.Title)
	}

	// 1. Hard-block gate on raw input (body, frontmatter, title, and collection) before any transformation.
	rawFindings := ScanSecretsForGarden(fileLabel, input.Markdown)
	if strings.TrimSpace(input.Title) != "" {
		rawFindings = mergeUniqueFindings(rawFindings, ScanSecretsForGarden(fileLabel, input.Title))
	}
	if strings.TrimSpace(input.Collection) != "" {
		rawFindings = mergeUniqueFindings(rawFindings, ScanSecretsForGarden(fileLabel, input.Collection))
	}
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

	// Strip any existing frontmatter (including internal sync fields and lint_warnings)
	// so internal IDs and nightly lint warnings never leak into public output.
	if header, strippedBody, hadFM := ExtractFrontmatterHeader(body); hadFM {
		body = strippedBody
		counts["internal_frontmatter"] += countInternalFrontmatterKeys(header)
	}

	// 2-4. Strip teamhub:// links, internal routes (any host), PII, internal IDs,
	// intranet addresses, and private contact/client/session/timeline/daily/private
	// references everywhere, including inside fenced code blocks.
	body = sanitizeGardenPrivateContent(body, opts, counts)

	// 5. Rewrite remaining internal Wiki links (Markdown and Obsidian WikiLinks)
	// into clean public garden links outside fenced code blocks, pruning any link
	// targeting an unpublished or private page when EnforceAllowedLinks is enabled.
	body = rewriteGardenInternalLinks(body, input.PageKey, opts, counts)

	// 6. Prune private-only Sources / References bullets that became empty or redacted.
	body, prunedSources := prunePrivateSourceBullets(body)
	if prunedSources > 0 {
		counts["private_source_entries"] += prunedSources
	}

	body = normalizeBlankLines(body)

	// Sanitize public metadata fields through the same PII/link/contact pipeline.
	metaCounts := counts
	if !opts.IncludeFrontmatter {
		metaCounts = map[string]int{}
	}
	sanitizedTitle := strings.TrimSpace(sanitizeGardenPrivateContent(input.Title, opts, metaCounts))
	if sanitizedTitle == "" {
		sanitizedTitle = slug
	}
	sanitizedCollection := strings.TrimSpace(sanitizeGardenPrivateContent(input.Collection, opts, metaCounts))

	// 7. Prepend clean public YAML frontmatter if enabled.
	finalMarkdown := body
	if opts.IncludeFrontmatter {
		frontmatter := renderGardenFrontmatter(sanitizedTitle, slug, sanitizedCollection, input.UpdatedAt)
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
		Title:             sanitizedTitle,
		Findings:          []SecretFinding{},
		Redactions:        buildRedactionSummary(counts),
		SanitizedMarkdown: finalMarkdown,
	}
}

func mergeUniqueFindings(base, extra []SecretFinding) []SecretFinding {
	if len(extra) == 0 {
		return base
	}
	seen := make(map[string]struct{}, len(base)+len(extra))
	out := make([]SecretFinding, 0, len(base)+len(extra))
	for _, f := range base {
		key := fmt.Sprintf("%s:%d:%d:%s", f.File, f.Line, f.Column, f.Rule)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, f)
	}
	for _, f := range extra {
		key := fmt.Sprintf("%s:%d:%d:%s", f.File, f.Line, f.Column, f.Rule)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, f)
	}
	slices.SortFunc(out, func(a, b SecretFinding) int {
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
	return out
}

func lookupAllowedGardenSlug(currentPageKey, resolvedKey string, allowed map[string]string) (string, bool) {
	if len(allowed) == 0 {
		return "", false
	}
	lowerKey := strings.ToLower(strings.Trim(strings.TrimSpace(resolvedKey), "/"))
	if slug, ok := allowed[lowerKey]; ok {
		return slug, true
	}
	norm := NormalizeGardenPageLookupKey(lowerKey)
	if slug, ok := allowed[norm]; ok {
		return slug, true
	}
	// Try sibling path in currentPageKey's directory if resolvedKey had no folder.
	if !strings.Contains(lowerKey, "/") && currentPageKey != "" {
		dir := path.Dir(strings.ToLower(strings.Trim(strings.TrimSpace(currentPageKey), "/")))
		if dir != "" && dir != "." {
			if slug, ok := allowed[dir+"/"+lowerKey]; ok {
				return slug, true
			}
			if slug, ok := allowed[dir+"/"+norm]; ok {
				return slug, true
			}
		}
	}
	// If resolvedKey is a bare stem/slug, allow unambiguous match against approved slugs.
	if !strings.Contains(norm, "/") && norm != "" {
		matchedSlug := ""
		for _, slug := range allowed {
			if slug == norm {
				if matchedSlug != "" && matchedSlug != slug {
					return "", false
				}
				matchedSlug = slug
			}
		}
		if matchedSlug != "" {
			return matchedSlug, true
		}
	}
	return "", false
}

func formatGardenPublicLink(opts GardenExportOptions, targetSlug, anchor, label string) string {
	if opts.LinkFormat == GardenLinkFormatObsidian {
		if anchor != "" {
			return fmt.Sprintf("[[%s%s|%s]]", targetSlug, anchor, label)
		}
		return fmt.Sprintf("[[%s|%s]]", targetSlug, label)
	}
	return fmt.Sprintf("[%s](./%s.md%s)", label, targetSlug, anchor)
}

func rewriteGardenInternalLinks(body, currentPageKey string, opts GardenExportOptions, counts map[string]int) string {
	// Pass 1: resolve existing Obsidian [[target#anchor|alias]] wikilinks outside
	// code fences and inline code into normalized relative Markdown links (or
	// redact unpublished/private targets) so Pass 2 handles final formatting once
	// without double-processing emitted [[slug|label]] links.
	body = replaceOutsideCodeFences(body, func(segment string) string {
		return replaceOutsideInlineCode(segment, func(chunk string) string {
			return obsidianLinkPattern.ReplaceAllStringFunc(chunk, func(match string) string {
				sub := obsidianLinkPattern.FindStringSubmatch(match)
				if len(sub) < 4 {
					return match
				}
				rawTarget := strings.TrimSpace(sub[1])
				anchor := sub[2]
				alias := strings.TrimSpace(sub[3])
				if rawTarget == "" || strings.Contains(rawTarget, "://") {
					return match
				}
				targetKey := strings.TrimPrefix(strings.ReplaceAll(rawTarget, "\\", "/"), "/")
				if !strings.HasSuffix(strings.ToLower(targetKey), ".md") {
					targetKey += ".md"
				}
				if IsPermanentlyPrivateGardenPage(targetKey, CollectionFromPageKey(targetKey)) {
					counts["internal_citations"]++
					return "[redacted-internal-link]"
				}
				if opts.EnforceAllowedLinks {
					slug, ok := lookupAllowedGardenSlug(currentPageKey, targetKey, opts.AllowedPageSlugs)
					if !ok {
						counts["unpublished_links"]++
						return "[redacted-internal-link]"
					}
					label := alias
					if label == "" {
						label = strings.TrimSuffix(path.Base(targetKey), ".md")
					}
					return fmt.Sprintf("[%s](./%s.md%s)", label, slug, anchor)
				}
				return match
			})
		})
	})

	// Pass 2: rewrite relative Markdown .md links and .md embeds outside code fences and inline code.
	body = replaceOutsideCodeFences(body, func(segment string) string {
		return replaceOutsideInlineCode(segment, func(chunk string) string {
			return mdRelativeWikiLinkPattern.ReplaceAllStringFunc(chunk, func(match string) string {
				sub := mdRelativeWikiLinkPattern.FindStringSubmatch(match)
				if len(sub) < 5 {
					return match
				}
				label := sub[2]
				rawHref := strings.TrimSpace(sub[3])
				if rawHref == "" {
					rawHref = strings.TrimSpace(sub[4])
				}
				if rawHref == "" || strings.Contains(rawHref, "://") || strings.HasPrefix(strings.ToLower(rawHref), "mailto:") {
					return match
				}
				resolved, anchor := resolveRelativePageKey(currentPageKey, rawHref)
				if resolved == "" {
					// Fail closed on root/traversal or leading-slash .md targets so private or
					// unpublished paths never survive in Public Garden output.
					cleaned := strings.TrimPrefix(strings.TrimPrefix(rawHref, "/"), "./")
					for strings.HasPrefix(cleaned, "../") {
						cleaned = strings.TrimPrefix(cleaned, "../")
					}
					if IsPermanentlyPrivateGardenPage(cleaned, CollectionFromPageKey(cleaned)) {
						counts["internal_citations"]++
						return "[redacted-internal-link]"
					}
					if opts.EnforceAllowedLinks {
						counts["unpublished_links"]++
						return "[redacted-internal-link]"
					}
					return match
				}
				if IsPermanentlyPrivateGardenPage(resolved, CollectionFromPageKey(resolved)) {
					counts["internal_citations"]++
					return "[redacted-internal-link]"
				}
				if opts.EnforceAllowedLinks {
					slug, ok := lookupAllowedGardenSlug(currentPageKey, resolved, opts.AllowedPageSlugs)
					if !ok {
						// Also check if Pass 1 already emitted ./<approved-slug>.md.
						baseSlug := strings.TrimSuffix(path.Base(resolved), ".md")
						slug, ok = lookupAllowedGardenSlug(currentPageKey, baseSlug, opts.AllowedPageSlugs)
					}
					if !ok {
						counts["unpublished_links"]++
						return "[redacted-internal-link]"
					}
					return formatGardenPublicLink(opts, slug, anchor, label)
				}
				targetSlug := GardenSlug(resolved, "")
				return formatGardenPublicLink(opts, targetSlug, anchor, label)
			})
		})
	})

	// Pass 3: prune or rewrite Markdown reference-style link definitions targeting .md pages.
	return replaceOutsideCodeFences(body, func(segment string) string {
		return mdReferenceLinkDefPattern.ReplaceAllStringFunc(segment, func(match string) string {
			sub := mdReferenceLinkDefPattern.FindStringSubmatch(match)
			if len(sub) < 4 {
				return match
			}
			refLabel := sub[1]
			rawHref := strings.TrimSpace(sub[2])
			if rawHref == "" {
				rawHref = strings.TrimSpace(sub[3])
			}
			if rawHref == "" || strings.Contains(rawHref, "://") || strings.HasPrefix(strings.ToLower(rawHref), "mailto:") {
				return match
			}
			hrefNoAnchor := rawHref
			if hashIdx := strings.IndexByte(hrefNoAnchor, '#'); hashIdx >= 0 {
				hrefNoAnchor = hrefNoAnchor[:hashIdx]
			}
			if !strings.HasSuffix(strings.ToLower(hrefNoAnchor), ".md") {
				return match
			}
			resolved, anchor := resolveRelativePageKey(currentPageKey, rawHref)
			if resolved == "" {
				cleaned := strings.TrimPrefix(strings.TrimPrefix(hrefNoAnchor, "/"), "./")
				for strings.HasPrefix(cleaned, "../") {
					cleaned = strings.TrimPrefix(cleaned, "../")
				}
				if IsPermanentlyPrivateGardenPage(cleaned, CollectionFromPageKey(cleaned)) {
					counts["internal_citations"]++
					return ""
				}
				if opts.EnforceAllowedLinks {
					counts["unpublished_links"]++
					return ""
				}
				return match
			}
			if IsPermanentlyPrivateGardenPage(resolved, CollectionFromPageKey(resolved)) {
				counts["internal_citations"]++
				return ""
			}
			if opts.EnforceAllowedLinks {
				slug, ok := lookupAllowedGardenSlug(currentPageKey, resolved, opts.AllowedPageSlugs)
				if !ok {
					baseSlug := strings.TrimSuffix(path.Base(resolved), ".md")
					slug, ok = lookupAllowedGardenSlug(currentPageKey, baseSlug, opts.AllowedPageSlugs)
				}
				if !ok {
					counts["unpublished_links"]++
					return ""
				}
				return fmt.Sprintf("[%s]: ./%s.md%s", refLabel, slug, anchor)
			}
			targetSlug := GardenSlug(resolved, "")
			return fmt.Sprintf("[%s]: ./%s.md%s", refLabel, targetSlug, anchor)
		})
	})
}

func sanitizeGardenPrivateContent(text string, opts GardenExportOptions, counts map[string]int) string {
	if text == "" {
		return ""
	}
	// Strip private teamhub:// links & internal workspace routes on any host.
	text = mdTeamHubLinkPattern.ReplaceAllStringFunc(text, func(match string) string {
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
	text = bareTeamHubURIPattern.ReplaceAllStringFunc(text, func(_ string) string {
		counts["teamhub_links"]++
		return ""
	})
	text = mdInternalRoutePattern.ReplaceAllStringFunc(text, func(match string) string {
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
	text = bareInternalRoutePattern.ReplaceAllStringFunc(text, func(_ string) string {
		counts["internal_citations"]++
		return "[redacted-internal-link]"
	})

	// Redact private emails, phone numbers, internal entity IDs, and intranet addresses.
	text = emailPattern.ReplaceAllStringFunc(text, func(match string) string {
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

	text = phonePattern.ReplaceAllStringFunc(text, func(_ string) string {
		counts["phone_numbers"]++
		return "[redacted-phone]"
	})
	text = redactChineseMobileNumbers(text, counts)

	text = internalIDPattern.ReplaceAllStringFunc(text, func(_ string) string {
		counts["internal_ids"]++
		return "[redacted-id]"
	})

	text = redactPrivateIntranetURLs(text, counts)
	text = redactBarePrivateHosts(text, counts)

	// Anonymize or delink private contact, client, and session references (inline, embed, and reference definitions)
	// after canonicalizing path traversal segments and backslashes.
	text = mdReferenceLinkDefPattern.ReplaceAllStringFunc(text, func(match string) string {
		sub := mdReferenceLinkDefPattern.FindStringSubmatch(match)
		if len(sub) < 4 {
			return match
		}
		rawHref := strings.TrimSpace(sub[2])
		if rawHref == "" {
			rawHref = strings.TrimSpace(sub[3])
		}
		switch classifyPrivateGardenTarget(rawHref) {
		case "contact":
			counts["private_contacts"]++
			return ""
		case "session":
			counts["internal_citations"]++
			return ""
		default:
			return match
		}
	})
	text = mdGenericLinkPattern.ReplaceAllStringFunc(text, func(match string) string {
		sub := mdGenericLinkPattern.FindStringSubmatch(match)
		if len(sub) < 5 {
			return match
		}
		rawHref := strings.TrimSpace(sub[3])
		if rawHref == "" {
			rawHref = strings.TrimSpace(sub[4])
		}
		switch classifyPrivateGardenTarget(rawHref) {
		case "contact":
			counts["private_contacts"]++
			if opts.AnonymizeContacts {
				return "[redacted-contact]"
			}
			if label := strings.TrimSpace(sub[2]); label != "" {
				return label
			}
			return "[redacted-contact]"
		case "session":
			counts["internal_citations"]++
			return "[redacted-internal-link]"
		default:
			return match
		}
	})
	text = obsidianGenericLinkPattern.ReplaceAllStringFunc(text, func(match string) string {
		sub := obsidianGenericLinkPattern.FindStringSubmatch(match)
		if len(sub) < 4 {
			return match
		}
		rawTarget := strings.TrimSpace(sub[2])
		switch classifyPrivateGardenTarget(rawTarget) {
		case "contact":
			counts["private_contacts"]++
			if opts.AnonymizeContacts {
				return "[redacted-contact]"
			}
			if alias := strings.TrimSpace(sub[3]); alias != "" {
				return alias
			}
			return "[redacted-contact]"
		case "session":
			counts["internal_citations"]++
			return "[redacted-internal-link]"
		default:
			return match
		}
	})

	return text
}

func classifyPrivateGardenTarget(rawTarget string) string {
	trimmed := strings.TrimSpace(rawTarget)
	if trimmed == "" ||
		strings.HasPrefix(trimmed, "#") ||
		strings.Contains(trimmed, "://") ||
		strings.HasPrefix(strings.ToLower(trimmed), "mailto:") {
		return ""
	}
	if idx := strings.IndexAny(trimmed, "#?"); idx >= 0 {
		trimmed = trimmed[:idx]
	}
	_, segments, _ := canonicalizeGardenPath(trimmed)
	for _, seg := range segments {
		switch seg {
		case "contacts", "clients":
			return "contact"
		}
	}
	for _, seg := range segments {
		switch seg {
		case "sessions", "timeline", "daily", "private":
			return "session"
		}
	}
	return ""
}

func redactPrivateIntranetURLs(text string, counts map[string]int) string {
	return candidateIntranetURLPattern.ReplaceAllStringFunc(text, func(match string) string {
		rawURL := match
		trailing := ""
		for len(rawURL) > 0 {
			last := rawURL[len(rawURL)-1]
			if last == '.' || last == ',' || last == ';' || last == '!' || last == '?' {
				trailing = string(last) + trailing
				rawURL = rawURL[:len(rawURL)-1]
				continue
			}
			break
		}
		if rawURL == "" || !isPrivateOrInternalURL(rawURL) {
			return match
		}
		counts["internal_addresses"]++
		return "[redacted-internal-address]" + trailing
	})
}

func isPrivateOrInternalURL(rawURL string) bool {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	host := strings.TrimSpace(parsed.Hostname())
	return isPrivateGardenHost(host)
}

func isPrivateGardenHost(host string) bool {
	if host == "" {
		return false
	}
	if strings.Contains(host, "%") {
		return true
	}
	lower := strings.TrimRight(strings.ToLower(host), ".")
	if lower == "localhost" ||
		strings.HasSuffix(lower, ".localhost") ||
		strings.HasSuffix(lower, ".internal") ||
		strings.HasSuffix(lower, ".local") ||
		strings.HasSuffix(lower, ".corp") ||
		strings.HasSuffix(lower, ".lan") ||
		strings.HasSuffix(lower, ".intranet") ||
		strings.HasSuffix(lower, ".home.arpa") ||
		netaddr.IsMetadataHostname(lower) ||
		netaddr.IsNonCanonicalNumericHost(lower) {
		return true
	}
	if addr, parseErr := netip.ParseAddr(lower); parseErr == nil {
		return netaddr.IsPrivateIP(addr) || netaddr.IsDisallowedMetadataOrSpecial(addr)
	}
	return false
}

// GardenSlug derives a deterministic URL-safe slug from pageKey or title.
// Purely non-ASCII paths receive a stable short SHA-256 suffix so distinct
// pages (for example CJK titles in the same collection) do not all collide.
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
		seed := strings.TrimSpace(pageKey)
		if seed == "" {
			seed = strings.TrimSpace(title)
		}
		if seed == "" {
			return "wiki-page"
		}
		sum := sha256.Sum256([]byte(seed))
		return "wiki-page-" + hex.EncodeToString(sum[:])[:8]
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

func isSourcesSectionHeading(heading string) bool {
	norm := strings.ToLower(strings.TrimSpace(heading))
	norm = strings.TrimRight(norm, ":\uff1a")
	switch norm {
	case "sources",
		"references",
		"raw sources",
		// Localized CJK source/reference section headings (zh-Hans).
		"\u6765\u6e90",
		"\u53c2\u8003\u6765\u6e90",
		"\u539f\u59cb\u6765\u6e90",
		"\u4fe1\u606f\u6765\u6e90",
		"\u5f15\u7528\u6765\u6e90",
		"\u53c2\u8003\u8d44\u6599",
		"\u8d44\u6599\u6765\u6e90":
		return true
	default:
		return false
	}
}

func prunePrivateSourceBullets(markdown string) (string, int) {
	lines := strings.Split(markdown, "\n")
	out := make([]string, 0, len(lines))
	inSources := false
	sectionLevel := 0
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
		if m := markdownHeadingPattern.FindStringSubmatch(line); len(m) > 2 {
			level := len(m[1])
			headingText := m[2]
			if inSources && level > sectionLevel {
				sectionLines = append(sectionLines, line)
				continue
			}
			if inSources {
				flushSection()
			}
			if isSourcesSectionHeading(headingText) {
				inSources = true
				sectionLevel = level
				sectionHeading = line
				sectionLines = nil
				continue
			}
			inSources = false
			sectionLevel = 0
			out = append(out, line)
			continue
		}
		if !inSources {
			out = append(out, line)
			continue
		}
		trimmed := strings.TrimSpace(line)
		isBullet := strings.HasPrefix(trimmed, "- ") || strings.HasPrefix(trimmed, "* ") || strings.HasPrefix(trimmed, "+ ")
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
		{"internal_frontmatter", "Stripped internal LingerX sync and lint frontmatter metadata"},
		{"teamhub_links", "Stripped internal teamhub:// private links"},
		{"internal_citations", "Stripped internal workspace room and document citation links"},
		{"unpublished_links", "Pruned links pointing to unpublished Wiki pages"},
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

func redactBarePrivateHosts(text string, counts map[string]int) string {
	locs := bareHostPattern.FindAllStringIndex(text, -1)
	if len(locs) == 0 {
		return text
	}
	var out strings.Builder
	last := 0
	for _, loc := range locs {
		start, end := loc[0], loc[1]
		if start > 0 {
			prev := text[start-1]
			if isAlphaNumByte(prev) || prev == '.' || prev == '-' {
				continue
			}
		}
		if end < len(text) {
			next := text[end]
			if isAlphaNumByte(next) || next == '-' || (next == '.' && end+1 < len(text) && isAlphaNumByte(text[end+1])) {
				continue
			}
		}
		raw := strings.TrimRight(text[start:end], ".")
		host := raw
		if strings.HasPrefix(raw, "[") {
			host, _, _ = strings.Cut(raw[1:], "]")
		} else if strings.Count(raw, ":") == 1 {
			host, _, _ = strings.Cut(raw, ":")
		}
		if !isPrivateGardenHost(host) {
			continue
		}
		out.WriteString(text[last:start])
		out.WriteString("[redacted-internal-address]")
		counts["internal_addresses"]++
		last = start + len(raw)
	}
	if last == 0 {
		return text
	}
	out.WriteString(text[last:])
	return out.String()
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
	strippedLeading := strings.TrimLeft(lower, "*_[\u3010` ")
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
	} {
		if strings.HasPrefix(lower, marker) ||
			strings.HasPrefix(strippedLeading, marker) ||
			strings.Contains(lower, " "+marker) {
			return true
		}
	}
	// Localized CJK private-chat and email source markers (no whitespace word boundaries).
	for _, cjkMarker := range []string{
		"\u79c1\u804a", // zh-Hans: private chat
		"\u90ae\u4ef6", // zh-Hans: email
	} {
		if strings.Contains(lower, cjkMarker) {
			return true
		}
	}
	return false
}
