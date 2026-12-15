package localtools

import (
	"encoding/json"
	"net/url"
	"regexp"
	"strings"
	"time"

	"golang.org/x/net/publicsuffix"
)

// OpenKitchenBlockerKind classifies a deterministic page checkpoint that
// requires the human user to take over in the isolated browser.
type OpenKitchenBlockerKind string

// Open Kitchen human-takeover blocker kinds.
const (
	OpenKitchenBlockerLoginForm  OpenKitchenBlockerKind = "login_form"
	OpenKitchenBlockerQRCode     OpenKitchenBlockerKind = "qr_code"
	OpenKitchenBlockerPasskeySSO OpenKitchenBlockerKind = "passkey_sso"
	OpenKitchenBlockerTwoFactor  OpenKitchenBlockerKind = "two_factor"
	OpenKitchenBlockerCaptcha    OpenKitchenBlockerKind = "captcha"
)

// OpenKitchenBlocker captures structured metadata for a human-takeover checkpoint.
type OpenKitchenBlocker struct {
	Kind       OpenKitchenBlockerKind `json:"kind"`
	Domain     string                 `json:"domain"`
	DisplayURL string                 `json:"display_url"`
	ReasonCode string                 `json:"reason_code"`
	DetectedAt string                 `json:"detected_at"`
}

// OpenKitchenCursor describes the latest pointer/input highlight in the viewport.
type OpenKitchenCursor struct {
	X              float64 `json:"x"`
	Y              float64 `json:"y"`
	ViewportWidth  float64 `json:"viewport_width"`
	ViewportHeight float64 `json:"viewport_height"`
	Action         string  `json:"action"`
	Label          string  `json:"label,omitempty"`
	Seq            uint64  `json:"seq"`
}

const maxOpenKitchenPathLen = 96

func formatOriginHostPort(scheme, host, port string) string {
	if port == "" || port == "0" || (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		return host
	}
	return host + ":" + port
}

func truncateRunesWithEllipsis(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes-1]) + "\u2026"
}

var (
	pageTitleLinePattern = regexp.MustCompile(`(?m)^- Page Title:\s*(.+)$`)
	snapshotPasswordLine = regexp.MustCompile(`(?i)\b(?:type="password"|password\s+field|textbox\s+"[^"]*password[^"]*")`)
	snapshotOTPLine      = regexp.MustCompile(`(?i)(?:autocomplete="one-time-code"|one-time-code|\btotp\b|\b2fa\b)`)
	snapshotQRLine       = regexp.MustCompile(`(?i)-\s+(?:img|canvas|figure|image)\b[^\n]*(?:\bqr\b|qrcode|qr-code|qr_code)`)
	snapshotFormInput    = regexp.MustCompile(`(?i)-\s+(?:textbox|combobox|searchbox)\b`)
)

// SanitizeOpenKitchenDisplayURL returns a privacy-safe display URL (scheme + host
// + bounded path, never userinfo, query parameters, or fragments) and the
// display domain.
func SanitizeOpenKitchenDisplayURL(rawURL string) (displayURL string, domain string) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", ""
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		if scheme == "about" {
			return "about:blank", ""
		}
		return "", ""
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	if host == "" {
		return "", ""
	}
	domain = host
	if etld1, err := publicsuffix.EffectiveTLDPlusOne(host); err == nil && etld1 != "" {
		domain = etld1
	}
	cleanPath := parsed.EscapedPath()
	if cleanPath == "/" {
		cleanPath = ""
	}
	cleanPath = truncateRunesWithEllipsis(cleanPath, maxOpenKitchenPathLen)
	hostPort := formatOriginHostPort(scheme, host, parsed.Port())
	return scheme + "://" + hostPort + cleanPath, domain
}

func sanitizeOpenKitchenHost(host string) string {
	_, domain := SanitizeOpenKitchenDisplayURL("https://" + host)
	return domain
}

// extractPageURLAndTitle extracts the structured Page URL and Page Title lines
// from a Playwright MCP text payload.
func extractPageURLAndTitle(text string) (rawURL string, title string) {
	if match := pageURL.FindStringSubmatch(text); match != nil {
		rawURL = strings.TrimSpace(match[1])
	}
	if match := pageTitleLinePattern.FindStringSubmatch(text); match != nil {
		title = truncateRunesWithEllipsis(strings.TrimSpace(match[1]), 120)
	}
	return rawURL, title
}

// extractToolResultTextAndFrames extracts combined text content and structured
// _meta.frameURLs from a Playwright MCP JSON reply.
func extractToolResultTextAndFrames(result json.RawMessage) (text string, frameURLs []string, isErr bool) {
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return "", nil, false
	}
	if errFlag, _ := reply["isError"].(bool); errFlag {
		isErr = true
	}
	content, _ := reply["content"].([]any)
	var b strings.Builder
	for _, item := range content {
		part, _ := item.(map[string]any)
		if part["type"] == "text" {
			if s, ok := part["text"].(string); ok {
				b.WriteString(s)
				b.WriteByte('\n')
			}
		}
	}
	if rawMeta, ok := reply["_meta"].(map[string]any); ok {
		if rawURLs, ok := rawMeta["frameURLs"].([]any); ok {
			frameURLs = make([]string, 0, len(rawURLs))
			for _, entry := range rawURLs {
				if s, ok := entry.(string); ok && strings.TrimSpace(s) != "" {
					frameURLs = append(frameURLs, s)
				}
			}
		}
	}
	return b.String(), frameURLs, isErr
}

// DetectOpenKitchenBlocker inspects structured URL, iframe URLs, and Playwright
// ARIA snapshot signals to detect CAPTCHA, 2FA, Passkey/SSO redirects, QR login,
// or sign-in forms that require human takeover. It never attempts to bypass a
// verification gate.
func DetectOpenKitchenBlocker(rawURL, snapshotYAML string, frameURLs []string) *OpenKitchenBlocker {
	observedURL := strings.TrimSpace(rawURL)
	if observedURL == "" && snapshotYAML != "" {
		if match := pageURL.FindStringSubmatch(snapshotYAML); match != nil {
			observedURL = strings.TrimSpace(match[1])
		}
	}
	displayURL, domain := SanitizeOpenKitchenDisplayURL(observedURL)
	now := time.Now().UTC().Format(time.RFC3339)

	// 1. CAPTCHA / anti-bot verification (highest priority — strictly human-only).
	if family := classifyExtendedCaptchaURL(observedURL); family != "" {
		return &OpenKitchenBlocker{
			Kind:       OpenKitchenBlockerCaptcha,
			Domain:     domain,
			DisplayURL: displayURL,
			ReasonCode: "captcha:" + family,
			DetectedAt: now,
		}
	}
	allFrames := append([]string{}, extractSnapshotIframeURLs(observedURL, snapshotYAML)...)
	allFrames = append(allFrames, frameURLs...)
	var base *url.URL
	if observedURL != "" {
		base, _ = url.Parse(observedURL)
	}
	for _, rawFrame := range allFrames {
		href := strings.TrimSpace(rawFrame)
		if href == "" {
			continue
		}
		resolved := href
		if base != nil {
			if parsed, err := base.Parse(href); err == nil {
				resolved = parsed.String()
			}
		}
		if family := classifyExtendedCaptchaURL(resolved); family != "" {
			return &OpenKitchenBlocker{
				Kind:       OpenKitchenBlockerCaptcha,
				Domain:     domain,
				DisplayURL: displayURL,
				ReasonCode: "captcha:" + family,
				DetectedAt: now,
			}
		}
	}

	parsed, parseErr := url.Parse(observedURL)
	host := ""
	lowerPath := ""
	if parseErr == nil && parsed != nil {
		host = strings.ToLower(parsed.Hostname())
		lowerPath = strings.ToLower(parsed.Path)
	}

	// 2. Two-factor / OTP / MFA challenge.
	if reason := classifyTwoFactorSignal(lowerPath, snapshotYAML); reason != "" {
		return &OpenKitchenBlocker{
			Kind:       OpenKitchenBlockerTwoFactor,
			Domain:     domain,
			DisplayURL: displayURL,
			ReasonCode: reason,
			DetectedAt: now,
		}
	}

	// 3. Passkey / WebAuthn / SSO identity-provider redirect.
	if reason := classifyPasskeySSOSignal(host, lowerPath); reason != "" {
		return &OpenKitchenBlocker{
			Kind:       OpenKitchenBlockerPasskeySSO,
			Domain:     domain,
			DisplayURL: displayURL,
			ReasonCode: reason,
			DetectedAt: now,
		}
	}

	// 4. QR code sign-in screen.
	if reason := classifyQRLoginSignal(host, lowerPath, snapshotYAML); reason != "" {
		return &OpenKitchenBlocker{
			Kind:       OpenKitchenBlockerQRCode,
			Domain:     domain,
			DisplayURL: displayURL,
			ReasonCode: reason,
			DetectedAt: now,
		}
	}

	// 5. Standard sign-in / password form.
	if reason := classifyLoginFormSignal(host, lowerPath, snapshotYAML); reason != "" {
		return &OpenKitchenBlocker{
			Kind:       OpenKitchenBlockerLoginForm,
			Domain:     domain,
			DisplayURL: displayURL,
			ReasonCode: reason,
			DetectedAt: now,
		}
	}

	return nil
}

func classifyExtendedCaptchaURL(rawURL string) string {
	if family := classifyBotWallURL(rawURL); family != "" {
		return family
	}
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return ""
	}
	scheme := strings.ToLower(parsed.Scheme)
	if (scheme != "http" && scheme != "https") || parsed.Host == "" {
		return ""
	}
	host := strings.ToLower(parsed.Hostname())
	lowerPath := strings.ToLower(parsed.Path)
	switch {
	case (isGoogleHost(host) || hostMatches(host, "recaptcha.net")) &&
		(pathHasPrefixSegment(lowerPath, "/recaptcha/api2") ||
			pathHasPrefixSegment(lowerPath, "/recaptcha/enterprise")):
		return "recaptcha"
	case hostMatches(host, "hcaptcha.com"):
		return "hcaptcha"
	case hostMatches(host, "arkoselabs.com") || hostMatches(host, "funcaptcha.com"):
		return "arkose"
	case hostMatches(host, "altcha.org") || pathHasPrefixSegment(lowerPath, "/altcha"):
		return "altcha"
	default:
		return ""
	}
}

func classifyTwoFactorSignal(lowerPath, snapshotYAML string) string {
	for _, seg := range []string{
		"/2fa",
		"/mfa",
		"/otp",
		"/totp",
		"/two-factor",
		"/two_factor",
		"/twofactor",
		"/sessions/two-factor",
		"/challenge/totp",
		"/challenge/sms",
		"/challenge/otp",
		"/verify-code",
		"/verify_code",
	} {
		if pathHasPrefixSegment(lowerPath, seg) || strings.Contains(lowerPath, seg+"/") || strings.HasSuffix(lowerPath, seg) {
			return "two_factor_url"
		}
	}
	if snapshotYAML != "" && snapshotOTPLine.MatchString(snapshotYAML) && isAuthLikePath(lowerPath) {
		return "two_factor_input"
	}
	return ""
}

func classifyPasskeySSOSignal(host, lowerPath string) string {
	if host == "" {
		return ""
	}
	switch {
	case host == "accounts.google.com" && (pathHasPrefixSegment(lowerPath, "/o/oauth2") || pathHasPrefixSegment(lowerPath, "/v3/signin") || pathHasPrefixSegment(lowerPath, "/signin")):
		return "sso_google"
	case hostMatches(host, "login.microsoftonline.com") || host == "login.live.com":
		return "sso_microsoft"
	case host == "appleid.apple.com" && pathHasPrefixSegment(lowerPath, "/auth"):
		return "sso_apple"
	case hostMatches(host, "auth0.com") && (pathHasPrefixSegment(lowerPath, "/u/login") || pathHasPrefixSegment(lowerPath, "/authorize")):
		return "sso_auth0"
	case hostMatches(host, "okta.com") && (pathHasPrefixSegment(lowerPath, "/login") || pathHasPrefixSegment(lowerPath, "/oauth2")):
		return "sso_okta"
	case strings.HasPrefix(host, "sso."):
		return "sso_host"
	}
	for _, seg := range []string{
		"/webauthn",
		"/passkey",
		"/fido2",
		"/challenge/pk",
		"/challenge/sk",
	} {
		if pathHasPrefixSegment(lowerPath, seg) || strings.Contains(lowerPath, seg+"/") || strings.HasSuffix(lowerPath, seg) {
			return "passkey_challenge"
		}
	}
	for _, seg := range []string{
		"/oauth/authorize",
		"/oauth2/authorize",
		"/saml/sso",
		"/saml2",
		"/oidc/auth",
	} {
		if pathHasPrefixSegment(lowerPath, seg) {
			return "sso_redirect"
		}
	}
	return ""
}

func classifyQRLoginSignal(host, lowerPath, snapshotYAML string) string {
	if host == "open.weixin.qq.com" && pathHasPrefixSegment(lowerPath, "/connect/qrconnect") {
		return "qr_wechat"
	}
	if host == "login.weixin.qq.com" || host == "wx.qq.com" {
		return "qr_wechat"
	}
	for _, seg := range []string{
		"/qrlogin",
		"/qr-login",
		"/qr_login",
		"/qrcode/login",
		"/connect/qrconnect",
	} {
		if pathHasPrefixSegment(lowerPath, seg) || strings.Contains(lowerPath, seg) {
			return "qr_url"
		}
	}
	if snapshotYAML != "" && isAuthLikeHostOrPath(host, lowerPath) && snapshotQRLine.MatchString(snapshotYAML) {
		return "qr_snapshot"
	}
	return ""
}

func classifyLoginFormSignal(host, lowerPath, snapshotYAML string) string {
	if snapshotYAML != "" && snapshotPasswordLine.MatchString(snapshotYAML) {
		return "login_password_field"
	}
	if isAuthLikeHostOrPath(host, lowerPath) && (snapshotYAML == "" || snapshotFormInput.MatchString(snapshotYAML)) {
		return "login_page"
	}
	return ""
}

func isAuthLikePath(lowerPath string) bool {
	for _, seg := range []string{
		"/login",
		"/signin",
		"/sign-in",
		"/sign_in",
		"/session",
		"/sessions",
		"/auth",
		"/passport",
		"/account/login",
		"/users/sign_in",
		"/challenge",
	} {
		if pathHasPrefixSegment(lowerPath, seg) || strings.HasSuffix(lowerPath, seg) {
			return true
		}
	}
	return false
}

func isAuthLikeHostOrPath(host, lowerPath string) bool {
	if isAuthLikePath(lowerPath) {
		return true
	}
	for _, prefix := range []string{"login.", "signin.", "passport.", "id.", "auth."} {
		if strings.HasPrefix(host, prefix) {
			return true
		}
	}
	return false
}

// DescribeBrowserStep turns a low-level browser tool call into plain human copy
// and optional viewport cursor coordinates (without exposing tool names or raw
// DOM selectors).
func DescribeBrowserStep(toolName string, args json.RawMessage, domain, pageTitle string, seq uint64) (stepKind string, stepSummary string, cursor *OpenKitchenCursor) {
	var raw map[string]any
	_ = json.Unmarshal(args, &raw)

	strArg := func(key string) string {
		if raw == nil {
			return ""
		}
		v, _ := raw[key].(string)
		return strings.TrimSpace(v)
	}
	numArg := func(key string) (float64, bool) {
		if raw == nil {
			return 0, false
		}
		v, ok := raw[key].(float64)
		return v, ok
	}

	targetSite := domain
	if targetSite == "" {
		if rawURL := strArg("url"); rawURL != "" {
			_, targetSite = SanitizeOpenKitchenDisplayURL(rawURL)
		}
	}

	switch toolName {
	case "browser_navigate":
		if targetSite != "" {
			return "navigate", "Opening " + targetSite, nil
		}
		return "navigate", "Opening page", nil
	case "browser_navigate_back":
		return "navigate", "Going back to the previous page", nil
	case "browser_click":
		element := cleanHumanElementLabel(strArg("element"))
		if element != "" {
			return "click", "Clicking " + element, nil
		}
		return "click", "Clicking on the page", nil
	case "browser_mouse_click_xy":
		x, hasX := numArg("x")
		y, hasY := numArg("y")
		var c *OpenKitchenCursor
		if hasX && hasY {
			c = &OpenKitchenCursor{
				X:              x,
				Y:              y,
				ViewportWidth:  1280,
				ViewportHeight: 800,
				Action:         "click",
				Label:          cleanHumanElementLabel(strArg("element")),
				Seq:            seq,
			}
		}
		if c != nil && c.Label != "" {
			return "click", "Clicking " + c.Label, c
		}
		return "click", "Clicking on the page", c
	case "browser_hover":
		element := cleanHumanElementLabel(strArg("element"))
		if element != "" {
			return "click", "Pointing at " + element, nil
		}
		return "click", "Pointing on the page", nil
	case "browser_type", "browser_fill_form":
		element := cleanHumanElementLabel(strArg("element"))
		if element != "" {
			return "type", "Typing into " + element, nil
		}
		return "type", "Filling in the form", nil
	case "browser_select_option":
		element := cleanHumanElementLabel(strArg("element"))
		if element != "" {
			return "click", "Choosing an option in " + element, nil
		}
		return "click", "Choosing an option", nil
	case "browser_press_key":
		return "type", "Pressing a key", nil
	case "browser_mouse_wheel":
		return "scroll", "Scrolling the page", nil
	case "browser_wait_for":
		return "wait", "Waiting for the page to update", nil
	case "browser_tabs":
		action := strings.ToLower(strArg("action"))
		switch action {
		case "new":
			return "navigate", "Opening a new browser tab", nil
		case "close":
			return "navigate", "Closing a browser tab", nil
		case "select":
			return "navigate", "Switching browser tabs", nil
		default:
			return "inspect", "Checking open browser tabs", nil
		}
	case "browser_file_upload":
		return "type", "Attaching a file", nil
	case "browser_close":
		return "stopped", "Closing the browser session", nil
	default:
		if pageTitle != "" {
			return "inspect", "Reading " + pageTitle, nil
		}
		if targetSite != "" {
			return "inspect", "Reading " + targetSite, nil
		}
		return "inspect", "Reading the current page", nil
	}
}

func cleanHumanElementLabel(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	trimmed = strings.ReplaceAll(trimmed, "\n", " ")
	trimmed = strings.Join(strings.Fields(trimmed), " ")
	return truncateRunesWithEllipsis(trimmed, 48)
}
