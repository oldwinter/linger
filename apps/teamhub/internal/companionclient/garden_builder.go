package companionclient

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html"
	"regexp"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/wikisync"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/extension"
	gmhtml "github.com/yuin/goldmark/renderer/html"
)

// GardenStrictCSP is the zero-CDN, script-free Content-Security-Policy embedded
// into every generated Public Garden HTML document.
const GardenStrictCSP = "default-src 'none'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

var gardenSlugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,159}$`)

// BuildStaticGarden applies the fail-closed wikisync allowlist, runs mandatory
// ScanSecretsForGarden checks (blocking with *SecretScanError / ErrGardenBlocked
// if any credential is detected), renders sanitized Markdown with goldmark in
// safe HTML mode (no raw HTML passthrough), and outputs a deterministic,
// zero-CDN static site bundle with strict CSP.
func BuildStaticGarden(input GardenPublishInput) (GardenStaticBundle, error) {
	slug := strings.ToLower(strings.TrimSpace(input.Slug))
	if slug == "" {
		slug = wikisync.GardenSlug("", input.Title)
	}
	if !gardenSlugPattern.MatchString(slug) {
		return GardenStaticBundle{}, fmt.Errorf("%w: garden slug must match ^[a-z0-9][a-z0-9-]{0,159}$", ErrInvalidConfig)
	}
	title := strings.TrimSpace(input.Title)
	if title == "" {
		title = "Public Garden"
	}
	description := strings.TrimSpace(input.Description)

	// Fail-closed allowlist filter: permanently private collections and
	// unapproved pages are excluded before slug allocation and scanning.
	approved := make([]GardenPageSource, 0, len(input.Pages))
	candidates := make([]wikisync.GardenSlugCandidate, 0, len(input.Pages))
	for _, page := range input.Pages {
		if !wikisync.IsGardenPagePublishable(page.PageKey, page.Collection, page.Markdown, page.PublishApproved) {
			continue
		}
		approved = append(approved, page)
		candidates = append(candidates, wikisync.GardenSlugCandidate{
			PageKey:    page.PageKey,
			Title:      page.Title,
			Collection: page.Collection,
		})
	}
	slices.SortFunc(approved, func(a, b GardenPageSource) int {
		return strings.Compare(a.PageKey, b.PageKey)
	})

	slugsByKey := wikisync.AllocateGardenSlugs(candidates)
	allowedSlugs := wikisync.BuildAllowedPageSlugMap(slugsByKey)

	// Run secret scan + sanitization on every approved page.
	var blockedFindings []wikisync.SecretFinding
	if metaFindings := wikisync.ScanSecretsForGarden("garden:title", title); len(metaFindings) > 0 {
		blockedFindings = append(blockedFindings, metaFindings...)
	}
	if description != "" {
		if metaFindings := wikisync.ScanSecretsForGarden("garden:description", description); len(metaFindings) > 0 {
			blockedFindings = append(blockedFindings, metaFindings...)
		}
	}

	type renderedPage struct {
		Slug       string
		Title      string
		Collection string
		UpdatedAt  string
		Markdown   string
		HTMLBody   string
	}
	publicInputs := make([]wikisync.GardenPublicPageInput, 0, len(approved))
	rendered := make([]renderedPage, 0, len(approved))

	mdEngine := goldmark.New(
		goldmark.WithExtensions(extension.GFM),
		// Intentionally omit gmhtml.WithUnsafe() so raw HTML / <script> tags
		// in Markdown are never emitted into the static Public Garden.
		goldmark.WithRendererOptions(gmhtml.WithXHTML()),
	)

	for _, page := range approved {
		opts := wikisync.DefaultGardenExportOptions()
		opts.EnforceAllowedLinks = true
		opts.AllowedPageSlugs = allowedSlugs
		opts.SlugOverride = slugsByKey[page.PageKey]

		sanitized := wikisync.SanitizeForGarden(wikisync.GardenExportInput{
			DocumentID: page.DocumentID,
			PageKey:    page.PageKey,
			Title:      page.Title,
			Collection: page.Collection,
			UpdatedAt:  page.UpdatedAt,
			Markdown:   page.Markdown,
			Options:    opts,
		})
		if sanitized.Blocked {
			blockedFindings = append(blockedFindings, sanitized.Findings...)
			continue
		}
		_, bodyMD, hadFM := wikisync.ExtractFrontmatterHeader(sanitized.SanitizedMarkdown)
		if !hadFM {
			bodyMD = sanitized.SanitizedMarkdown
		}
		// Rewrite relative .md garden links to rendered static .html pages.
		bodyMD = rewriteMarkdownLinksToHTML(bodyMD)

		var htmlBuf bytes.Buffer
		if err := mdEngine.Convert([]byte(bodyMD), &htmlBuf); err != nil {
			return GardenStaticBundle{}, fmt.Errorf("render garden page %s: %w", sanitized.Slug, err)
		}
		publicInputs = append(publicInputs, wikisync.GardenPublicPageInput{
			Slug:              sanitized.Slug,
			Title:             sanitized.Title,
			Collection:        page.Collection,
			SanitizedMarkdown: sanitized.SanitizedMarkdown,
		})
		rendered = append(rendered, renderedPage{
			Slug:       sanitized.Slug,
			Title:      sanitized.Title,
			Collection: page.Collection,
			UpdatedAt:  page.UpdatedAt,
			Markdown:   sanitized.SanitizedMarkdown,
			HTMLBody:   htmlBuf.String(),
		})
	}

	graph := wikisync.BuildGardenPublicGraph(publicInputs)
	searchIndex := wikisync.BuildGardenSearchIndex(publicInputs)
	if metaFindings := wikisync.ScanGardenMetadataForSecrets(title, description, graph, searchIndex); len(metaFindings) > 0 {
		blockedFindings = append(blockedFindings, metaFindings...)
	}

	if len(blockedFindings) > 0 {
		return GardenStaticBundle{}, &SecretScanError{
			Cause:    ErrGardenBlocked,
			Findings: blockedFindings,
		}
	}

	files := make([]GardenStaticFile, 0, len(rendered)+5)
	files = append(files, newGardenStaticFile("assets/garden.css", "text/css; charset=utf-8", []byte(gardenStaticCSS)))

	// Index page.
	var listHTML strings.Builder
	for _, p := range rendered {
		fmt.Fprintf(&listHTML,
			`<li><a href="pages/%s.html">%s</a> <span class="col">%s</span></li>`+"\n",
			html.EscapeString(p.Slug),
			html.EscapeString(p.Title),
			html.EscapeString(p.Collection),
		)
	}
	indexHTML := renderGardenDocumentHTML(
		title,
		"assets/garden.css",
		fmt.Sprintf(
			`<header><h1>%s</h1><p class="desc">%s</p></header><main><ul class="garden-list">%s</ul></main>`,
			html.EscapeString(title),
			html.EscapeString(description),
			listHTML.String(),
		),
	)
	files = append(files, newGardenStaticFile("index.html", "text/html; charset=utf-8", []byte(indexHTML)))

	// Individual page HTML documents.
	for _, p := range rendered {
		pageHTML := renderGardenDocumentHTML(
			p.Title+" - "+title,
			"../assets/garden.css",
			fmt.Sprintf(
				`<nav class="crumb"><a href="../index.html">%s</a></nav><article><h1>%s</h1>%s</article>`,
				html.EscapeString(title),
				html.EscapeString(p.Title),
				p.HTMLBody,
			),
		)
		files = append(files, newGardenStaticFile("pages/"+p.Slug+".html", "text/html; charset=utf-8", []byte(pageHTML)))
	}

	graphJSON, err := json.MarshalIndent(graph, "", "  ")
	if err != nil {
		return GardenStaticBundle{}, err
	}
	files = append(files, newGardenStaticFile("graph.json", "application/json; charset=utf-8", graphJSON))

	searchJSON, err := json.MarshalIndent(searchIndex, "", "  ")
	if err != nil {
		return GardenStaticBundle{}, err
	}
	files = append(files, newGardenStaticFile("search-index.json", "application/json; charset=utf-8", searchJSON))

	// Defense-in-depth final scan across every emitted file.
	for _, f := range files {
		if postFindings := wikisync.ScanSecretsForGarden(f.Path, string(f.Content)); len(postFindings) > 0 {
			return GardenStaticBundle{}, &SecretScanError{
				Cause:    ErrGardenBlocked,
				Findings: postFindings,
			}
		}
	}

	slices.SortFunc(files, func(a, b GardenStaticFile) int {
		return strings.Compare(a.Path, b.Path)
	})
	bundleSHA := computeBundleSHA256(files)

	manifestPayload, err := json.MarshalIndent(map[string]any{
		"slug":          slug,
		"title":         title,
		"description":   description,
		"page_count":    len(rendered),
		"bundle_sha256": bundleSHA,
		"csp_policy":    GardenStrictCSP,
		"zero_cdn":      true,
	}, "", "  ")
	if err != nil {
		return GardenStaticBundle{}, err
	}
	files = append(files, newGardenStaticFile("manifest.json", "application/json; charset=utf-8", manifestPayload))
	slices.SortFunc(files, func(a, b GardenStaticFile) int {
		return strings.Compare(a.Path, b.Path)
	})

	return GardenStaticBundle{
		Slug:         slug,
		Title:        title,
		Description:  description,
		PageCount:    len(rendered),
		BundleSHA256: bundleSHA,
		CSPPolicy:    GardenStrictCSP,
		Files:        files,
	}, nil
}

func newGardenStaticFile(filePath, contentType string, content []byte) GardenStaticFile {
	sum := sha256.Sum256(content)
	return GardenStaticFile{
		Path:        filePath,
		ContentType: contentType,
		Content:     content,
		SHA256:      hex.EncodeToString(sum[:]),
	}
}

func computeBundleSHA256(files []GardenStaticFile) string {
	h := sha256.New()
	for _, f := range files {
		_, _ = h.Write([]byte(f.Path))
		_, _ = h.Write([]byte{0})
		_, _ = h.Write([]byte(f.SHA256))
		_, _ = h.Write([]byte{'\n'})
	}
	return hex.EncodeToString(h.Sum(nil))
}

func renderGardenDocumentHTML(title, cssHref, bodyHTML string) string {
	return fmt.Sprintf(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="%s" />
<meta name="referrer" content="no-referrer" />
<title>%s</title>
<link rel="stylesheet" href="%s" />
</head>
<body>
%s
</body>
</html>
`, html.EscapeString(GardenStrictCSP), html.EscapeString(title), html.EscapeString(cssHref), bodyHTML)
}

var gardenRelativeMDLinkPattern = regexp.MustCompile(`\]\(([a-z0-9][a-z0-9-]*)\.md(#[^)]*)?\)`)

func rewriteMarkdownLinksToHTML(markdown string) string {
	return gardenRelativeMDLinkPattern.ReplaceAllString(markdown, `]($1.html$2)`)
}

const gardenStaticCSS = `:root {
  color-scheme: light dark;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  line-height: 1.65;
}
body {
  max-width: 760px;
  margin: 0 auto;
  padding: 2rem 1.25rem 4rem;
  color: #18181b;
  background: #fafafa;
}
@media (prefers-color-scheme: dark) {
  body { color: #f4f4f5; background: #09090b; }
  a { color: #93c5fd; }
  code, pre { background: #18181b; }
}
a { color: #1d4ed8; text-decoration: none; }
a:hover { text-decoration: underline; }
.crumb { font-size: 0.9rem; margin-bottom: 1.5rem; opacity: 0.8; }
.desc { opacity: 0.78; margin-top: 0.25rem; }
.garden-list { list-style: none; padding: 0; display: grid; gap: 0.75rem; }
.garden-list li { display: flex; justify-content: space-between; border-bottom: 1px solid rgba(127,127,127,0.2); padding-bottom: 0.5rem; }
.col { font-size: 0.85rem; opacity: 0.65; }
pre { overflow-x: auto; padding: 0.9rem 1rem; border-radius: 8px; background: #f4f4f5; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 0.9em; }
`
