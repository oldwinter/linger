package composio

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// ErrWebhookListTruncated reports that remote webhook listing could not
// traverse all pages (page limit reached, missing cursor, invalid Link header,
// or pagination cycle) so reconciliation must fail closed instead of treating a
// partial list as complete.
var ErrWebhookListTruncated = errors.New("remote webhook list was truncated before pagination completed")

// DefaultGitHubManagedWebhookEvents is the curated event set registered when
// LingerX automatically provisions a managed repository webhook via GitHub OAuth.
var DefaultGitHubManagedWebhookEvents = []string{
	"pull_request",
	"pull_request_review",
	"pull_request_review_comment",
	"issue_comment",
	"issues",
	"check_run",
	"check_suite",
	"workflow_run",
	"status",
	"deployment_status",
	"dependabot_alert",
	"code_scanning_alert",
	"secret_scanning_alert",
}

// GitHubRepoWebhook is a minimal representation of a GitHub repository webhook.
type GitHubRepoWebhook struct {
	ID        string
	Active    bool
	Events    []string
	ConfigURL string
}

// CreateGitHubRepoWebhook registers a managed repository webhook through the
// connected GitHub OAuth account via Composio's authenticated proxy.
func (c *Client) CreateGitHubRepoWebhook(
	ctx context.Context,
	connectedAccountID, owner, repo, callbackURL, secret string,
	events []string,
) (GitHubRepoWebhook, error) {
	owner = strings.TrimSpace(owner)
	repo = strings.TrimSpace(repo)
	if owner == "" || repo == "" || strings.TrimSpace(callbackURL) == "" || strings.TrimSpace(secret) == "" {
		return GitHubRepoWebhook{}, errors.New("invalid GitHub webhook provisioning request")
	}
	if len(events) == 0 {
		events = DefaultGitHubManagedWebhookEvents
	}
	payload, err := json.Marshal(map[string]any{
		"name":   "web",
		"active": true,
		"events": events,
		"config": map[string]any{
			"url":          callbackURL,
			"content_type": "json",
			"secret":       secret,
			"insecure_ssl": "0",
		},
	})
	if err != nil {
		return GitHubRepoWebhook{}, err
	}
	var wire struct {
		ID     int64    `json:"id"`
		Active bool     `json:"active"`
		Events []string `json:"events"`
		Config struct {
			URL string `json:"url"`
		} `json:"config"`
	}
	endpoint := "/repos/" + url.PathEscape(owner) + "/" + url.PathEscape(repo) + "/hooks"
	if err := c.proxy(ctx, proxyRequest{
		ConnectedAccountID: connectedAccountID,
		Endpoint:           endpoint,
		Method:             http.MethodPost,
		Body:               payload,
	}, &wire, "create GitHub repository webhook"); err != nil {
		return GitHubRepoWebhook{}, err
	}
	if wire.ID <= 0 {
		return GitHubRepoWebhook{}, errors.New("GitHub webhook creation returned no webhook ID")
	}
	return GitHubRepoWebhook{
		ID:        strconv.FormatInt(wire.ID, 10),
		Active:    wire.Active,
		Events:    wire.Events,
		ConfigURL: wire.Config.URL,
	}, nil
}

// ListGitHubRepoWebhooks lists all repository webhooks configured on owner/repo
// through the connected GitHub OAuth account via Composio's proxy. It traverses
// every page (honoring both Link rel="next" headers and full-page continuation)
// and returns ErrWebhookListTruncated instead of returning a partial list.
func (c *Client) ListGitHubRepoWebhooks(ctx context.Context, connectedAccountID, owner, repo string) ([]GitHubRepoWebhook, error) {
	return c.listGitHubRepoWebhooks(ctx, connectedAccountID, owner, repo, 100, 50)
}

func (c *Client) listGitHubRepoWebhooks(ctx context.Context, connectedAccountID, owner, repo string, perPage, maxPages int) ([]GitHubRepoWebhook, error) {
	owner = strings.TrimSpace(owner)
	repo = strings.TrimSpace(repo)
	if owner == "" || repo == "" {
		return nil, errors.New("invalid GitHub repository scope")
	}
	if perPage <= 0 {
		perPage = 100
	}
	if maxPages <= 0 {
		maxPages = 50
	}
	var out []GitHubRepoWebhook
	basePath := "/repos/" + url.PathEscape(owner) + "/" + url.PathEscape(repo) + "/hooks"
	endpoint := basePath + "?per_page=" + strconv.Itoa(perPage) + "&page=1"
	seenEndpoints := make(map[string]struct{}, 4)
	seenHookIDs := make(map[string]struct{}, 16)

	currentPage := 1
	advertisedLastPage := 0
	for step := 1; step <= maxPages; step++ {
		if _, visited := seenEndpoints[endpoint]; visited {
			return nil, fmt.Errorf("%w: GitHub webhook pagination cycle", ErrWebhookListTruncated)
		}
		seenEndpoints[endpoint] = struct{}{}

		var rawPage json.RawMessage
		headers, err := c.proxyWithHeaders(ctx, proxyRequest{
			ConnectedAccountID: connectedAccountID,
			Endpoint:           endpoint,
			Method:             http.MethodGet,
		}, &rawPage, "list GitHub repository webhooks")
		if err != nil {
			return nil, err
		}
		trimmedPage := bytes.TrimSpace(rawPage)
		if len(trimmedPage) == 0 || trimmedPage[0] != '[' {
			return nil, fmt.Errorf("%w: GitHub webhook list response was not a JSON array", ErrWebhookListTruncated)
		}
		var rawItems []json.RawMessage
		if err := json.Unmarshal(trimmedPage, &rawItems); err != nil {
			return nil, fmt.Errorf("%w: GitHub webhook list response had malformed JSON array", ErrWebhookListTruncated)
		}
		for _, rawItem := range rawItems {
			trimmedItem := bytes.TrimSpace(rawItem)
			if len(trimmedItem) == 0 || trimmedItem[0] != '{' {
				return nil, fmt.Errorf("%w: GitHub webhook list entry was not a JSON object", ErrWebhookListTruncated)
			}
			var item struct {
				ID     *int64   `json:"id"`
				Active bool     `json:"active"`
				Events []string `json:"events"`
				Config struct {
					URL string `json:"url"`
				} `json:"config"`
			}
			if err := json.Unmarshal(trimmedItem, &item); err != nil {
				return nil, fmt.Errorf("%w: GitHub webhook list entry was malformed", ErrWebhookListTruncated)
			}
			if item.ID == nil || *item.ID <= 0 {
				return nil, fmt.Errorf("%w: GitHub webhook list entry had missing or invalid id", ErrWebhookListTruncated)
			}
			idStr := strconv.FormatInt(*item.ID, 10)
			if _, dup := seenHookIDs[idStr]; dup {
				continue
			}
			seenHookIDs[idStr] = struct{}{}
			out = append(out, GitHubRepoWebhook{
				ID:        idStr,
				Active:    item.Active,
				Events:    item.Events,
				ConfigURL: strings.TrimSpace(item.Config.URL),
			})
		}

		linkHeader := strings.Trim(headerValue(headers, "link"), " \t")
		if linkHeader != "" {
			parsedLink := parseGitHubWebhookLinkHeader(linkHeader, basePath, currentPage, perPage)
			if parsedLink.malformed {
				return nil, fmt.Errorf("%w: invalid GitHub Link header", ErrWebhookListTruncated)
			}
			if parsedLink.hasLast {
				if advertisedLastPage > 0 && parsedLink.lastPage < advertisedLastPage {
					return nil, fmt.Errorf("%w: GitHub Link rel=last regressed from page %d to %d", ErrWebhookListTruncated, advertisedLastPage, parsedLink.lastPage)
				}
				if parsedLink.lastPage > advertisedLastPage {
					advertisedLastPage = parsedLink.lastPage
				}
			}
			if parsedLink.hasNext {
				if step == maxPages {
					return nil, fmt.Errorf("%w: GitHub webhook pagination exceeded %d pages", ErrWebhookListTruncated, maxPages)
				}
				endpoint = parsedLink.nextEndpoint
				currentPage = parsedLink.nextPage
				continue
			}
			if parsedLink.hasPaginationRel {
				if advertisedLastPage > 0 && currentPage < advertisedLastPage {
					return nil, fmt.Errorf("%w: GitHub webhook pagination ended at page %d before advertised last page %d", ErrWebhookListTruncated, currentPage, advertisedLastPage)
				}
				return out, nil
			}
			return nil, fmt.Errorf("%w: GitHub Link header had no pagination rel", ErrWebhookListTruncated)
		} else if len(rawItems) < perPage {
			if advertisedLastPage > 0 && currentPage < advertisedLastPage {
				return nil, fmt.Errorf("%w: GitHub webhook pagination ended at page %d before advertised last page %d", ErrWebhookListTruncated, currentPage, advertisedLastPage)
			}
			return out, nil
		}

		if step == maxPages {
			return nil, fmt.Errorf("%w: GitHub webhook pagination exceeded %d pages", ErrWebhookListTruncated, maxPages)
		}
		currentPage++
		endpoint = basePath + "?per_page=" + strconv.Itoa(perPage) + "&page=" + strconv.Itoa(currentPage)
	}
	return nil, fmt.Errorf("%w: GitHub webhook pagination exceeded %d pages", ErrWebhookListTruncated, maxPages)
}

type githubLinkParseResult struct {
	nextEndpoint     string
	nextPage         int
	lastPage         int
	hasNext          bool
	hasLast          bool
	hasPaginationRel bool
	malformed        bool
}

type githubLinkTarget struct {
	endpoint string
	rawURL   string
	page     int
}

type githubLinkRelations struct {
	first *githubLinkTarget
	prev  *githubLinkTarget
	next  *githubLinkTarget
	last  *githubLinkTarget
}

func parseGitHubWebhookLinkHeader(linkHeader, expectedPath string, currentPage, expectedPerPage int) githubLinkParseResult {
	var res githubLinkParseResult
	rest := strings.Trim(linkHeader, " \t")
	if rest == "" || currentPage <= 0 || expectedPerPage <= 0 {
		res.malformed = true
		return res
	}
	var rels githubLinkRelations
	for {
		rest = strings.TrimLeft(rest, " \t")
		if rest == "" || rest[0] != '<' {
			res.malformed = true
			return res
		}
		closeIdx := strings.IndexByte(rest, '>')
		if closeIdx < 0 {
			res.malformed = true
			return res
		}
		rawTarget := rest[1:closeIdx]
		parsedTarget, validURL := parseLinkTargetURL(rawTarget)
		if !validURL {
			res.malformed = true
			return res
		}
		target, validTarget := validateGitHubWebhookLinkTarget(parsedTarget, rawTarget, expectedPath, expectedPerPage)
		if !validTarget {
			res.malformed = true
			return res
		}

		paramPart, remaining, hasMore, ok := splitRFC8288LinkParams(rest[closeIdx+1:])
		if !ok {
			res.malformed = true
			return res
		}

		// paramPart always begins with ';'. Every ';'-separated segment after
		// it must be a single valid RFC 8288 key=value parameter, with no bare
		// trailing semicolon, consecutive semicolons, or blank segments.
		params, ok := splitUnquotedSemicolons(paramPart[1:])
		if !ok || len(params) == 0 {
			res.malformed = true
			return res
		}
		seenRel := false
		for _, param := range params {
			param = strings.Trim(param, " \t")
			if param == "" {
				res.malformed = true
				return res
			}
			k, v, hasEq := strings.Cut(param, "=")
			key := strings.Trim(k, " \t")
			if !hasEq || !isRFC7230Token(key) {
				res.malformed = true
				return res
			}
			val, validVal := parseLinkParamValue(strings.Trim(v, " \t"))
			if !validVal {
				res.malformed = true
				return res
			}
			if !strings.EqualFold(key, "rel") {
				continue
			}
			if seenRel {
				res.malformed = true
				return res
			}
			seenRel = true
			if !applyGitHubLinkRelValue(val, target, &rels) {
				res.malformed = true
				return res
			}
		}
		if !seenRel {
			res.malformed = true
			return res
		}
		if !hasMore {
			break
		}
		rest = remaining
	}
	if !validateGitHubLinkRelations(rels, currentPage) {
		res.malformed = true
		return res
	}
	res.hasPaginationRel = true
	if rels.next != nil {
		res.hasNext = true
		res.nextEndpoint = rels.next.endpoint
		res.nextPage = rels.next.page
	}
	if rels.last != nil {
		res.hasLast = true
		res.lastPage = rels.last.page
	}
	return res
}

func applyGitHubLinkRelValue(val string, target githubLinkTarget, rels *githubLinkRelations) bool {
	relTokens := strings.FieldsFunc(val, func(r rune) bool { return r == ' ' })
	if len(relTokens) == 0 {
		return false
	}
	var itemHasFirst, itemHasPrev, itemHasNext, itemHasLast bool
	for _, token := range relTokens {
		rel := strings.ToLower(token)
		switch rel {
		case "first":
			if itemHasFirst || rels.first != nil {
				return false
			}
			itemHasFirst = true
			t := target
			rels.first = &t
		case "prev":
			if itemHasPrev || rels.prev != nil {
				return false
			}
			itemHasPrev = true
			t := target
			rels.prev = &t
		case "next":
			if itemHasNext || rels.next != nil {
				return false
			}
			itemHasNext = true
			t := target
			rels.next = &t
		case "last":
			if itemHasLast || rels.last != nil {
				return false
			}
			itemHasLast = true
			t := target
			rels.last = &t
		default:
			return false
		}
	}
	// A single pagination target cannot simultaneously point backward/start and forward/end.
	if (itemHasFirst || itemHasPrev) && (itemHasNext || itemHasLast) {
		return false
	}
	return true
}

func validateGitHubLinkRelations(rels githubLinkRelations, currentPage int) bool {
	if currentPage <= 0 {
		return false
	}
	if rels.first == nil && rels.prev == nil && rels.next == nil && rels.last == nil {
		return false
	}
	if rels.first != nil {
		if rels.first.page != 1 {
			return false
		}
		if currentPage == 1 && rels.next == nil {
			return false
		}
	}
	if rels.prev != nil {
		if currentPage <= 1 || rels.prev.page != currentPage-1 {
			return false
		}
	}
	if rels.next != nil {
		if rels.next.page != currentPage+1 {
			return false
		}
	}
	if rels.last != nil {
		if rels.next == nil {
			if rels.last.page != currentPage {
				return false
			}
		} else if rels.last.page < rels.next.page {
			return false
		}
	}
	backward := [2]*githubLinkTarget{rels.first, rels.prev}
	forward := [2]*githubLinkTarget{rels.next, rels.last}
	for _, b := range backward {
		if b == nil {
			continue
		}
		for _, f := range forward {
			if f == nil {
				continue
			}
			if b.page >= f.page || b.endpoint == f.endpoint || b.rawURL == f.rawURL {
				return false
			}
		}
	}
	return true
}

func parseLinkTargetURL(rawTarget string) (*url.URL, bool) {
	if rawTarget == "" || hasInvalidRFC3986URIChars(rawTarget) || strings.IndexByte(rawTarget, '#') >= 0 {
		return nil, false
	}
	if strings.HasPrefix(rawTarget, "//") {
		return nil, false
	}
	parsed, err := url.Parse(rawTarget)
	if err != nil || parsed.Opaque != "" || parsed.User != nil {
		return nil, false
	}
	if parsed.Scheme != "" || parsed.Host != "" {
		scheme := strings.ToLower(parsed.Scheme)
		if (scheme != "https" && scheme != "http") || parsed.Host == "" || parsed.Hostname() == "" {
			return nil, false
		}
	} else if !strings.HasPrefix(parsed.Path, "/") {
		return nil, false
	}
	if strings.ContainsAny(parsed.Path, "[]") || strings.ContainsAny(parsed.RawPath, "[]") || strings.ContainsAny(parsed.RawQuery, "[]") {
		return nil, false
	}
	if parsed.RawQuery != "" {
		if _, err := url.ParseQuery(parsed.RawQuery); err != nil {
			return nil, false
		}
	}
	return parsed, true
}

func splitRFC8288LinkParams(afterTarget string) (paramPart string, rest string, hasMore bool, ok bool) {
	trimmed := strings.TrimLeft(afterTarget, " \t")
	if trimmed == "" || trimmed[0] != ';' {
		return "", "", false, false
	}
	inQuote := false
	escaped := false
	for i := 0; i < len(trimmed); i++ {
		ch := trimmed[i]
		if escaped {
			escaped = false
			continue
		}
		if inQuote {
			if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inQuote = false
			}
			continue
		}
		if ch == '"' {
			inQuote = true
		} else if ch == ',' {
			return trimmed[:i], trimmed[i+1:], true, true
		}
	}
	if inQuote || escaped {
		return "", "", false, false
	}
	return trimmed, "", false, true
}

func splitUnquotedSemicolons(paramPart string) ([]string, bool) {
	if strings.Trim(paramPart, " \t") == "" {
		return nil, false
	}
	var out []string
	start := 0
	inQuote := false
	escaped := false
	for i := 0; i < len(paramPart); i++ {
		ch := paramPart[i]
		if escaped {
			escaped = false
			continue
		}
		if inQuote {
			if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inQuote = false
			}
			continue
		}
		if ch == '"' {
			inQuote = true
		} else if ch == ';' {
			out = append(out, paramPart[start:i])
			start = i + 1
		}
	}
	if inQuote || escaped {
		return nil, false
	}
	out = append(out, paramPart[start:])
	return out, true
}

func isHexDigit(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F') || (c >= 'a' && c <= 'f')
}

func isRFC3986URIChar(c byte) bool {
	if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') {
		return true
	}
	// RFC 3986 Section 2.2 (gen-delims + sub-delims) and Section 2.3 (unreserved).
	// Excludes spaces, control bytes, non-ASCII bytes, <, >, ", `, {, }, |, \, and ^.
	return strings.IndexByte("-._~:/?#[]@!$&'()*+,;=", c) >= 0
}

func hasInvalidRFC3986URIChars(raw string) bool {
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if ch == '%' {
			if i+2 >= len(raw) || !isHexDigit(raw[i+1]) || !isHexDigit(raw[i+2]) {
				return true
			}
			i += 2
			continue
		}
		if !isRFC3986URIChar(ch) {
			return true
		}
	}
	return false
}

func isRFC7230TokenChar(c byte) bool {
	if (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') {
		return true
	}
	return strings.IndexByte("!#$%&'*+-.^_`|~", c) >= 0
}

func isRFC7230Token(s string) bool {
	if len(s) == 0 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !isRFC7230TokenChar(s[i]) {
			return false
		}
	}
	return true
}

func parseLinkParamValue(raw string) (string, bool) {
	if raw == "" {
		return "", false
	}
	if raw[0] != '"' {
		if !isRFC7230Token(raw) {
			return "", false
		}
		return raw, true
	}
	if len(raw) < 2 || raw[len(raw)-1] != '"' {
		return "", false
	}
	var b strings.Builder
	b.Grow(len(raw) - 2)
	escaped := false
	for i := 1; i < len(raw)-1; i++ {
		ch := raw[i]
		if escaped {
			if ch != '\t' && ch != ' ' && (ch < 0x21 || ch == 0x7f) {
				return "", false
			}
			b.WriteByte(ch)
			escaped = false
			continue
		}
		if ch == '\\' {
			escaped = true
			continue
		}
		if ch == '"' {
			return "", false
		}
		if ch != '\t' && (ch < 0x20 || ch == 0x7f) {
			return "", false
		}
		b.WriteByte(ch)
	}
	if escaped {
		return "", false
	}
	return b.String(), true
}

func parseStrictPositiveInt(raw string) (int, bool) {
	if len(raw) == 0 || raw[0] < '1' || raw[0] > '9' {
		return 0, false
	}
	for i := 1; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n <= 0 {
		return 0, false
	}
	return n, true
}

func validateGitHubWebhookLinkTarget(parsed *url.URL, rawTarget, expectedPath string, expectedPerPage int) (githubLinkTarget, bool) {
	if parsed == nil || parsed.RawQuery == "" || expectedPerPage <= 0 {
		return githubLinkTarget{}, false
	}
	if parsed.EscapedPath() != expectedPath && parsed.Path != expectedPath {
		return githubLinkTarget{}, false
	}
	var (
		page        int
		seenPage    bool
		seenPerPage bool
	)
	for _, seg := range strings.Split(parsed.RawQuery, "&") {
		if seg == "" {
			return githubLinkTarget{}, false
		}
		k, v, hasEq := strings.Cut(seg, "=")
		if !hasEq {
			return githubLinkTarget{}, false
		}
		switch k {
		case "page":
			if seenPage {
				return githubLinkTarget{}, false
			}
			n, ok := parseStrictPositiveInt(v)
			if !ok {
				return githubLinkTarget{}, false
			}
			page = n
			seenPage = true
		case "per_page":
			if seenPerPage {
				return githubLinkTarget{}, false
			}
			n, ok := parseStrictPositiveInt(v)
			if !ok || n != expectedPerPage {
				return githubLinkTarget{}, false
			}
			seenPerPage = true
		default:
			return githubLinkTarget{}, false
		}
	}
	if !seenPage {
		return githubLinkTarget{}, false
	}
	return githubLinkTarget{
		endpoint: expectedPath + "?per_page=" + strconv.Itoa(expectedPerPage) + "&page=" + strconv.Itoa(page),
		rawURL:   rawTarget,
		page:     page,
	}, true
}

// DeleteGitHubRepoWebhook removes a managed GitHub repository webhook.
// Only a provider-confirmed HTTP 404/410 is treated as already removed so a
// missing Composio connected account error is preserved for active-upstream
// fallback instead of being mistaken for a deleted remote hook.
func (c *Client) DeleteGitHubRepoWebhook(ctx context.Context, connectedAccountID, owner, repo, remoteWebhookID string) error {
	owner = strings.TrimSpace(owner)
	repo = strings.TrimSpace(repo)
	remoteWebhookID = strings.TrimSpace(remoteWebhookID)
	if owner == "" || repo == "" || remoteWebhookID == "" {
		return nil
	}
	endpoint := "/repos/" + url.PathEscape(owner) + "/" + url.PathEscape(repo) + "/hooks/" + url.PathEscape(remoteWebhookID)
	var ignored json.RawMessage
	err := c.proxy(ctx, proxyRequest{
		ConnectedAccountID: connectedAccountID,
		Endpoint:           endpoint,
		Method:             http.MethodDelete,
	}, &ignored, "delete GitHub repository webhook")
	if IsProviderNotFoundError(err) {
		return nil
	}
	return err
}

// IsWebhookPermissionError reports whether an upstream OAuth error indicates
// missing webhook scopes or repository/team admin permissions. Errors from
// Composio's own API (such as a missing connected account) return false.
func IsWebhookPermissionError(err error) bool {
	if status, ok := ErrorStatus(err); ok {
		if src, hasSrc := ErrorSourceOf(err); hasSrc && src == ErrorSourceComposio {
			return false
		}
		return status == http.StatusUnauthorized || status == http.StatusForbidden || status == http.StatusNotFound || status == http.StatusUnprocessableEntity
	}
	return false
}
