package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/credentialvault"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

const (
	vaultListToolName       = "vault_list"
	vaultFillToolName       = "vault_fill"
	vaultScreenshotGuardTTL = 30 * time.Second
)

// ErrVaultScreenshotBlocked is returned when browser_take_screenshot is called
// while a credential fill is in flight or immediately after sensitive secrets
// were injected into the current page.
var ErrVaultScreenshotBlocked = errors.New("VAULT_SCREENSHOT_BLOCKED: screenshots are temporarily suppressed while credential vault secrets are injected on this page; submit or navigate away first")

const vaultMaskedInputCheckJS = `(element) => {
  const tag = element && element.tagName ? String(element.tagName).toLowerCase() : "";
  const type = element && typeof element.type === "string" ? element.type.toLowerCase() : "";
  return {
    __lingerVaultTargetCheck: true,
    tag,
    type,
    isPassword: tag === "input" && type === "password",
    url: String(window.location.href || "")
  };
}`

var vaultPlaceholderRE = regexp.MustCompile(`\{\{vault:(vault_[a-z0-9][a-z0-9_-]{1,63})\.([a-z0-9_]+)\}\}`)

// SetCredentialVault attaches the local Fill-Not-Reveal Credential Vault to
// this Manager and wires the browser-side Inline Secure Form filler callback.
func (m *Manager) SetCredentialVault(svc *credentialvault.Service) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.credentialVault = svc
	m.mu.Unlock()
	if svc != nil {
		svc.SetSecureFormFiller(m.ExecuteSecureFormFill)
	}
}

func (m *Manager) getCredentialVault() *credentialvault.Service {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.credentialVault
}

func (m *Manager) activeSecretScrubber() *credentialvault.SecretScrubber {
	if svc := m.getCredentialVault(); svc != nil {
		return svc.Scrubber()
	}
	return nil
}

func (op *operation) scrubSensitiveBytes(raw []byte) []byte {
	if len(raw) == 0 {
		return raw
	}
	out := raw
	if op != nil && op.secretScrubber != nil {
		out = op.secretScrubber.ScrubJSONBytes(out)
	}
	if op != nil {
		if shared := op.manager.activeSecretScrubber(); shared != nil {
			out = shared.ScrubJSONBytes(out)
		}
	}
	return out
}

func (op *operation) scrubSensitiveString(text string) string {
	if text == "" {
		return text
	}
	out := text
	if op != nil && op.secretScrubber != nil {
		out = op.secretScrubber.ScrubString(out)
	}
	if op != nil {
		if shared := op.manager.activeSecretScrubber(); shared != nil {
			out = shared.ScrubString(out)
		}
	}
	return out
}

func (op *operation) registerSecretForScrubbing(secret []byte) {
	if len(secret) == 0 {
		return
	}
	if op != nil && op.secretScrubber != nil {
		op.secretScrubber.Register(secret)
	}
	if op != nil {
		if shared := op.manager.activeSecretScrubber(); shared != nil {
			shared.Register(secret)
		}
	}
}

func vaultBrowserTools() []tool {
	return []tool{
		{
			Name: vaultListToolName,
			Description: "List metadata and opaque vault_ref identifiers in the user's Local Fill-Not-Reveal Credential Vault. " +
				"Never returns passwords, TOTP secrets, or private values. Use this before signing into a site to find a matching vault_ref; " +
				"if no matching entry exists or a one-time sensitive field is needed, run `teamhub browser secure-form` instead of asking for secrets in chat.",
			InputSchema: schema(map[string]any{
				"domain": map[string]any{
					"type":        "string",
					"description": "Optional site hostname or URL to filter entries whose domain whitelist matches.",
				},
				"kind": map[string]any{
					"type":        "string",
					"enum":        []string{"login", "totp", "contact"},
					"description": "Optional entry category filter.",
				},
				"tag": map[string]any{
					"type":        "string",
					"description": "Optional tag filter.",
				},
			}),
		},
		{
			Name: vaultFillToolName,
			Description: "Inject credentials, live 6-digit TOTP codes, or contact fields from the Local Fill-Not-Reveal Vault directly into the active browser page DOM. " +
				"Local Daemon verifies the active page domain matches the vault entry's bound domain whitelist before injecting, computes TOTP codes at fill instant, and never reveals secret values to you.",
			InputSchema: schema(map[string]any{
				"vault_ref": map[string]any{
					"type":        "string",
					"description": "Opaque vault entry reference returned by vault_list (for example vault_erp_prod).",
				},
				"fields": map[string]any{
					"type":        "array",
					"description": "Target DOM inputs on the current page to fill.",
					"items": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"field": map[string]any{
								"type":        "string",
								"description": "Vault field key: username, password, totp_code, full_name, email, phone, address, company, etc.",
							},
							"ref": map[string]any{
								"type":        "string",
								"description": "Element reference from browser_snapshot (for example e12).",
							},
							"element": map[string]any{
								"type":        "string",
								"description": "Human-readable target input label from browser_snapshot.",
							},
							"type": map[string]any{
								"type":        "string",
								"description": "Playwright field type (defaults to textbox).",
							},
						},
						"required": []string{"field", "ref"},
					},
				},
				"submit": map[string]any{
					"type":        "boolean",
					"description": "Press Enter after filling the last field (default false).",
				},
			}, "vault_ref", "fields"),
		},
	}
}

func (op *operation) handleVaultTool(ctx context.Context, name string, args json.RawMessage) (json.RawMessage, bool, error) {
	switch name {
	case vaultListToolName:
		res, err := op.vaultListCall(args)
		return res, true, err
	case vaultFillToolName:
		res, err := op.vaultFillCall(ctx, args)
		return res, true, err
	default:
		return nil, false, nil
	}
}

func (op *operation) vaultListCall(args json.RawMessage) (json.RawMessage, error) {
	svc := op.manager.getCredentialVault()
	if svc == nil {
		return nil, errors.New("VAULT_UNAVAILABLE: local credential vault is not enabled on this Computer")
	}
	var params struct {
		Domain string `json:"domain"`
		Kind   string `json:"kind"`
		Tag    string `json:"tag"`
	}
	if len(args) > 0 {
		if err := json.Unmarshal(args, &params); err != nil {
			return nil, errors.New("INVALID_REQUEST: vault_list arguments must be a JSON object")
		}
	}
	entries, err := svc.ListMetadata(credentialvault.ListFilter{
		Domain:                  strings.TrimSpace(params.Domain),
		Kind:                    credentialvault.EntryKind(strings.TrimSpace(params.Kind)),
		Tag:                     strings.TrimSpace(params.Tag),
		IncludeReadableContacts: true,
	})
	if err != nil {
		return nil, err
	}
	if entries == nil {
		entries = []credentialvault.EntryMetadata{}
	}
	structured := map[string]any{
		"entries": entries,
		"count":   len(entries),
	}
	textJSON, _ := json.Marshal(structured)
	return mcpTextAndStructuredResult(string(textJSON), structured), nil
}

type vaultFillFieldSpec struct {
	Field   string `json:"field"`
	Ref     string `json:"ref"`
	Element string `json:"element"`
	Type    string `json:"type"`
}

func (op *operation) beginVaultInjection() func() {
	if op == nil {
		return func() {}
	}
	op.vaultFillInFlight.Add(1)
	if op.manager != nil {
		op.manager.vaultInjectionInFlight.Add(1)
		if op.manager.cuaPip != nil {
			op.manager.cuaPip.SetDaemonVaultFillActive(true)
		}
	}
	return func() {
		op.vaultFillInFlight.Add(-1)
		if op.manager != nil {
			op.manager.vaultInjectionInFlight.Add(-1)
			if op.manager.cuaPip != nil {
				op.manager.cuaPip.SetDaemonVaultFillActive(false)
			}
		}
	}
}

func normalizeGuardURL(rawURL string) string {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || parsed.Host == "" {
		return strings.TrimSpace(rawURL)
	}
	parsed.Fragment = ""
	parsed.RawQuery = ""
	return strings.ToLower(parsed.Scheme) + "://" + strings.ToLower(parsed.Host) + parsed.Path
}

// Recheck the evaluated URL against the snapshot origin. ResolveForFill
// separately binds that snapshot to the vault entry's domain whitelist.
func sameVaultOrigin(liveURL, evalURL string) bool {
	live, err := url.Parse(strings.TrimSpace(liveURL))
	if err != nil || live.User != nil || !credentialvault.MatchDomain(evalURL, live.Hostname()) {
		return false
	}
	// A root expected URL checks scheme, canonical host and effective port
	// without pinning the login flow to its original path.
	return credentialvault.MatchExpectedPageURL(evalURL, live.Scheme+"://"+live.Host) == nil
}

func (op *operation) recordVaultSecretFilled(pageURL string) {
	if op == nil {
		return
	}
	op.vaultScreenGuardMu.Lock()
	op.vaultScreenGuardURL = normalizeGuardURL(pageURL)
	op.vaultScreenGuardUntil = op.manager.guardPooledVaultFill(op.spec.AgentID)
	op.vaultScreenGuardMu.Unlock()
}

func (op *operation) maybeClearVaultScreenshotGuardOnNavigate(newURL string) {
	if op == nil || strings.TrimSpace(newURL) == "" {
		return
	}
	norm := normalizeGuardURL(newURL)
	op.vaultScreenGuardMu.Lock()
	if op.vaultScreenGuardURL != "" && norm != op.vaultScreenGuardURL {
		// A previous operation must never clear a newer fill's guard.
		pooledVaultGuards.CompareAndDelete(pooledGuardKey{op.manager, op.spec.AgentID}, op.vaultScreenGuardUntil)
		op.vaultScreenGuardURL = ""
		op.vaultScreenGuardUntil = time.Time{}
	}
	op.vaultScreenGuardMu.Unlock()
}

// Browsers can outlive their active operation. Share the guard across
// turns for the same Agent, including fills performed while already pooled.
type pooledGuardKey struct {
	manager *Manager
	agentID string
}

var pooledVaultGuards sync.Map // pooledGuardKey -> expiration time.Time

func (m *Manager) guardPooledVaultFill(agentID string) time.Time {
	key := pooledGuardKey{m, agentID}
	until := time.Now().Add(vaultScreenshotGuardTTL)
	if m == nil {
		return until
	}
	pooledVaultGuards.Store(key, until)
	time.AfterFunc(vaultScreenshotGuardTTL, func() { pooledVaultGuards.CompareAndDelete(key, until) })
	return until
}

func (op *operation) isVaultScreenshotSuppressed() bool {
	if op == nil {
		return false
	}
	if op.vaultFillInFlight.Load() > 0 {
		return true
	}
	if op.manager != nil && op.manager.vaultInjectionInFlight.Load() > 0 {
		return true
	}
	if expiry, ok := pooledVaultGuards.Load(pooledGuardKey{op.manager, op.spec.AgentID}); ok && time.Now().Before(expiry.(time.Time)) {
		return true
	}
	op.vaultScreenGuardMu.Lock()
	until := op.vaultScreenGuardUntil
	op.vaultScreenGuardMu.Unlock()
	return !until.IsZero() && time.Now().Before(until)
}

func (op *operation) enforceVaultBrowserGuards(ctx context.Context, name string, args json.RawMessage) error {
	if op == nil {
		return nil
	}
	if op.openKitchenStopped.Load() {
		return ErrOpenKitchenStopped
	}
	if op.openKitchenGate != nil && op.openKitchenGate.IsPaused() {
		if _, _, waitErr := op.openKitchenGate.Wait(ctx); waitErr != nil {
			if op.openKitchenStopped.Load() {
				return ErrOpenKitchenStopped
			}
			return waitErr
		}
	}
	if op.openKitchenStopped.Load() {
		return ErrOpenKitchenStopped
	}
	if err := op.checkBrowserAirgap(name, args); err != nil {
		return err
	}
	if err := op.refuseBrowserOnChromeSite(name, args); err != nil {
		return err
	}
	return nil
}

func (op *operation) callBrowserForVault(ctx context.Context, name string, args json.RawMessage) (json.RawMessage, error) {
	if op != nil && op.vaultBrowserCallFn != nil {
		return op.vaultBrowserCallFn(ctx, name, args)
	}
	return op.nativeBrowserCall(ctx, name, args)
}

// queryLiveBrowserURL queries the live top-level page URL directly from the
// active browser session. It NEVER trusts cached op.pages.current() or
// untrusted tool output such as browser_console_messages.
func (op *operation) queryLiveBrowserURL(ctx context.Context) (string, error) {
	snapRaw, err := op.callBrowserForVault(ctx, "browser_snapshot", json.RawMessage(`{}`))
	if err != nil {
		return "", fmt.Errorf("VAULT_PAGE_UNKNOWN: cannot verify active browser domain: %w", err)
	}
	liveURL := extractPageURLFromToolResult(snapRaw)
	if strings.TrimSpace(liveURL) == "" {
		return "", errors.New("VAULT_PAGE_UNKNOWN: cannot verify active browser domain from live browser snapshot")
	}
	return liveURL, nil
}

func requiresPasswordInputDOM(fieldName string) bool {
	switch strings.ToLower(strings.TrimSpace(fieldName)) {
	case "password", "secret", "passphrase", "pin":
		return true
	default:
		return false
	}
}

type vaultTargetDOMCheck struct {
	Marker     bool   `json:"__lingerVaultTargetCheck"`
	Tag        string `json:"tag"`
	Type       string `json:"type"`
	IsPassword bool   `json:"isPassword"`
	URL        string `json:"url"`
}

func parseVaultTargetDOMCheck(result json.RawMessage) (vaultTargetDOMCheck, bool) {
	// Read only the evaluation result, never a marker embedded in logs or page text.
	text := strings.TrimSpace(browserResultText(result))
	text = strings.TrimPrefix(text, "### Result\n")
	var check vaultTargetDOMCheck
	if err := json.NewDecoder(strings.NewReader(text)).Decode(&check); err != nil || !check.Marker || check.URL == "" {
		return vaultTargetDOMCheck{}, false
	}
	return check, true
}

// Every target must report its live origin. Password-like fields additionally
// require a masked input, even if the caller supplied a different field label.
func verifyPasswordInputViaCaller(
	ctx context.Context,
	call func(ctx context.Context, name string, args json.RawMessage) (json.RawMessage, error),
	ref, elementLabel string, requirePassword bool,
) (string, error) {
	trimmedRef := strings.TrimSpace(ref)
	if trimmedRef == "" {
		return "", errors.New("VAULT_PAGE_UNKNOWN: vault field requires a valid target element ref")
	}
	label := strings.TrimSpace(elementLabel)
	if label == "" {
		label = "form field"
	}
	evalArgs, err := json.Marshal(map[string]any{
		"element":  label,
		"ref":      trimmedRef,
		"target":   trimmedRef,
		"function": vaultMaskedInputCheckJS,
	})
	if err != nil {
		return "", err
	}
	res, callErr := call(ctx, "browser_evaluate", evalArgs)
	if callErr != nil {
		return "", fmt.Errorf("VAULT_PAGE_UNKNOWN: failed to verify target origin: %w", callErr)
	}
	check, ok := parseVaultTargetDOMCheck(res)
	if !ok {
		return "", errors.New("VAULT_PAGE_UNKNOWN: missing live target origin")
	}
	if requirePassword && (!check.IsPassword || check.Tag != "input" || check.Type != "password") {
		return "", fmt.Errorf("VAULT_TARGET_NOT_PASSWORD: refused to inject password into non-password DOM element (tag=%q type=%q); target must be <input type=\"password\">", check.Tag, check.Type)
	}
	return strings.TrimSpace(check.URL), nil
}

func (op *operation) vaultFillCall(ctx context.Context, args json.RawMessage) (json.RawMessage, error) {
	svc := op.manager.getCredentialVault()
	if svc == nil {
		return nil, errors.New("VAULT_UNAVAILABLE: local credential vault is not enabled on this Computer")
	}
	var params struct {
		VaultRef string               `json:"vault_ref"`
		Fields   []vaultFillFieldSpec `json:"fields"`
		Submit   bool                 `json:"submit"`
	}
	if err := json.Unmarshal(args, &params); err != nil {
		return nil, errors.New("INVALID_REQUEST: vault_fill arguments are invalid")
	}
	if len(params.Fields) == 0 || len(params.Fields) > 12 {
		return nil, errors.New("INVALID_REQUEST: vault_fill requires 1 to 12 target fields")
	}
	fieldNames := make([]string, 0, len(params.Fields))
	for _, f := range params.Fields {
		if strings.TrimSpace(f.Field) == "" || strings.TrimSpace(f.Ref) == "" {
			return nil, errors.New("INVALID_REQUEST: each vault_fill field requires non-empty field and ref")
		}
		fieldNames = append(fieldNames, f.Field)
	}

	// Enforce Open Kitchen Stop / PauseGate, Flight Mode (Air-Gap), and Chrome
	// site guards BEFORE touching the browser or decrypting any secret.
	if err := op.enforceVaultBrowserGuards(ctx, vaultFillToolName, args); err != nil {
		return nil, err
	}

	if op.manager != nil {
		var releaseLane func()
		var laneErr error
		ctx, releaseLane, laneErr = op.manager.holdLane(ctx, browserLaneForEnv(op.spec.AgentID, op.getBrowserEnvID()))
		if laneErr != nil {
			return nil, laneErr
		}
		defer releaseLane()
	}

	// Query LIVE top-level page URL directly from the browser (never cached op.pages).
	liveURL, err := op.queryLiveBrowserURL(ctx)
	if err != nil {
		return nil, err
	}
	if err := op.checkBrowserAirgapTarget(liveURL, vaultFillToolName); err != nil {
		return nil, err
	}
	if err := op.refuseBrowserOnURL(liveURL); err != nil {
		return nil, err
	}

	for _, f := range params.Fields {
		evalURL, verifyErr := verifyPasswordInputViaCaller(ctx, op.callBrowserForVault, f.Ref, f.Element, requiresPasswordInputDOM(f.Field))
		if verifyErr != nil {
			return nil, verifyErr
		}
		if !sameVaultOrigin(liveURL, evalURL) {
			return nil, errors.New("VAULT_DOMAIN_MISMATCH: active browser page origin changed during target verification")
		}
	}

	resolved, err := svc.ResolveForFill(params.VaultRef, liveURL, fieldNames)
	if err != nil {
		return nil, err
	}
	defer resolved.Clear()

	endInjection := op.beginVaultInjection()
	defer endInjection()
	op.recordVaultSecretFilled(liveURL)

	// Register every resolved secret for output scrubbing BEFORE sending any
	// input to Playwright so echoed snapshots or errors can never leak them.
	for _, sec := range resolved.Fields {
		op.registerSecretForScrubbing(sec.Bytes())
	}

	if err := op.injectFieldsViaBrowser(ctx, params.Fields, resolved.Fields, params.Submit); err != nil {
		return nil, errors.New(op.scrubSensitiveString(err.Error()))
	}

	filledNames := make([]string, 0, len(params.Fields))
	for _, f := range params.Fields {
		filledNames = append(filledNames, strings.ToLower(strings.TrimSpace(f.Field)))
	}
	receipt := map[string]any{
		"status":        "filled",
		"vault_ref":     resolved.VaultRef,
		"domain":        resolved.VerifiedHost,
		"filled_fields": filledNames,
	}
	text := fmt.Sprintf("Filled %d vault field(s) (%s) from %s into verified domain %s. Secret values remain hidden from the assistant.",
		len(filledNames), strings.Join(filledNames, ", "), resolved.VaultRef, resolved.VerifiedHost)
	return mcpTextAndStructuredResult(text, receipt), nil
}

func (op *operation) injectFieldsViaBrowser(
	ctx context.Context,
	targets []vaultFillFieldSpec,
	values map[string]*credentialvault.SecureBytes,
	submit bool,
) error {
	if len(targets) == 1 {
		target := targets[0]
		key := strings.ToLower(strings.TrimSpace(target.Field))
		sec := values[key]
		if sec == nil {
			return errors.New("VAULT_FIELD_MISSING: resolved field missing")
		}
		elementLabel := strings.TrimSpace(target.Element)
		if elementLabel == "" {
			elementLabel = key
		}
		typeArgs, err := json.Marshal(map[string]any{
			"element": elementLabel,
			"ref":     strings.TrimSpace(target.Ref),
			"text":    string(sec.Bytes()),
			"submit":  submit,
		})
		if err != nil {
			return err
		}
		defer credentialvault.ZeroBytes(typeArgs)
		result, callErr := op.callBrowserForVault(ctx, "browser_type", typeArgs)
		if callErr != nil {
			return callErr
		}
		if toolErr := toolResultError(result); toolErr != nil {
			return toolErr
		}
		return nil
	}

	pwFields := make([]map[string]any, 0, len(targets))
	for _, target := range targets {
		key := strings.ToLower(strings.TrimSpace(target.Field))
		sec := values[key]
		if sec == nil {
			return errors.New("VAULT_FIELD_MISSING: resolved field missing")
		}
		fieldType := strings.TrimSpace(target.Type)
		if fieldType == "" {
			fieldType = "textbox"
		}
		name := strings.TrimSpace(target.Element)
		if name == "" {
			name = key
		}
		pwFields = append(pwFields, map[string]any{
			"name":  name,
			"type":  fieldType,
			"ref":   strings.TrimSpace(target.Ref),
			"value": string(sec.Bytes()),
		})
	}
	fillArgs, err := json.Marshal(map[string]any{"fields": pwFields})
	if err != nil {
		return err
	}
	defer credentialvault.ZeroBytes(fillArgs)
	result, callErr := op.callBrowserForVault(ctx, "browser_fill_form", fillArgs)
	if callErr != nil {
		return callErr
	}
	if toolErr := toolResultError(result); toolErr != nil {
		return toolErr
	}
	if submit {
		pressArgs := json.RawMessage(`{"key":"Enter"}`)
		_, _ = op.callBrowserForVault(ctx, "browser_press_key", pressArgs)
	}
	return nil
}

// nativeBrowserCallWithVaultPlaceholders resolves {{vault:<ref>.<field>}}
// placeholders only at the Playwright dispatch boundary so Open Kitchen step
// summaries and airgap checks never see plaintext secret bytes, and wipes the
// resolved secret material immediately after nativeBrowserCall returns.
func (op *operation) nativeBrowserCallWithVaultPlaceholders(ctx context.Context, name string, args json.RawMessage) (json.RawMessage, error) {
	if (name == "browser_fill_form" || name == "browser_type") && strings.Contains(string(args), "{{vault:") {
		if op.manager != nil {
			var releaseLane func()
			var laneErr error
			ctx, releaseLane, laneErr = op.manager.holdLane(ctx, browserLaneForEnv(op.spec.AgentID, op.getBrowserEnvID()))
			if laneErr != nil {
				return nil, laneErr
			}
			defer releaseLane()
		}
		endInjection := op.beginVaultInjection()
		defer endInjection()
		resolvedArgs, cleanup, _, err := op.resolveVaultPlaceholders(ctx, name, args)
		if err != nil {
			return nil, err
		}
		defer cleanup()
		return op.nativeBrowserCall(ctx, name, resolvedArgs)
	}
	return op.nativeBrowserCall(ctx, name, args)
}

func extractTargetRefFromMap(obj map[string]any) string {
	for _, key := range []string{"ref", "target"} {
		if v, ok := obj[key].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func extractElementLabelFromMap(obj map[string]any) string {
	for _, key := range []string{"element", "name"} {
		if v, ok := obj[key].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// resolveVaultPlaceholders intercepts Hark-Pro-style {{vault:<ref>.<field>}}
// placeholders inside browser_fill_form / browser_type arguments right before
// dispatching to Playwright, verifying live domain binding and password DOM
// input type at the drop point and registering resolved secrets in the output
// scrubber.
func (op *operation) resolveVaultPlaceholders(ctx context.Context, name string, args json.RawMessage) (resolvedArgs json.RawMessage, cleanup func(), substituted bool, err error) {
	noop := func() {}
	if name != "browser_fill_form" && name != "browser_type" {
		return args, noop, false, nil
	}
	if !strings.Contains(string(args), "{{vault:") {
		return args, noop, false, nil
	}
	svc := op.manager.getCredentialVault()
	if svc == nil {
		return nil, noop, false, errors.New("VAULT_UNAVAILABLE: local credential vault is not enabled on this Computer")
	}
	if err := op.enforceVaultBrowserGuards(ctx, name, args); err != nil {
		return nil, noop, false, err
	}

	// Query LIVE top-level page URL directly from the browser (never cached op.pages).
	liveURL, urlErr := op.queryLiveBrowserURL(ctx)
	if urlErr != nil {
		return nil, noop, false, urlErr
	}
	if err := op.checkBrowserAirgapTarget(liveURL, vaultFillToolName); err != nil {
		return nil, noop, false, err
	}
	if err := op.refuseBrowserOnURL(liveURL); err != nil {
		return nil, noop, false, err
	}

	var payload map[string]any
	if err := json.Unmarshal(args, &payload); err != nil {
		return nil, noop, false, fmt.Errorf("VAULT_INVALID_ARGS: decode browser tool arguments: %w", err)
	}

	var activeFills []*credentialvault.ResolvedFill
	clearAll := func() {
		for _, f := range activeFills {
			f.Clear()
		}
	}

	resolveString := func(s, targetRef, targetLabel string) (string, bool, error) {
		matches := vaultPlaceholderRE.FindAllStringSubmatch(s, -1)
		if len(matches) == 0 {
			return s, false, nil
		}
		out := s
		for _, m := range matches {
			token, ref, field := m[0], m[1], m[2]
			evalURL, verifyErr := verifyPasswordInputViaCaller(ctx, op.callBrowserForVault, targetRef, targetLabel, requiresPasswordInputDOM(field))
			if verifyErr != nil {
				return "", false, verifyErr
			}
			if !sameVaultOrigin(liveURL, evalURL) {
				return "", false, errors.New("VAULT_DOMAIN_MISMATCH: active browser page origin changed during target verification")
			}
			fill, resErr := svc.ResolveForFill(ref, liveURL, []string{field})
			if resErr != nil {
				return "", false, resErr
			}
			activeFills = append(activeFills, fill)
			sec := fill.Fields[strings.ToLower(field)]
			if sec == nil {
				return "", false, errors.New("VAULT_FIELD_MISSING: referenced vault field is missing")
			}
			op.recordVaultSecretFilled(liveURL)
			op.registerSecretForScrubbing(sec.Bytes())
			out = strings.ReplaceAll(out, token, string(sec.Bytes()))
		}
		return out, true, nil
	}

	changed := false
	switch name {
	case "browser_type":
		if text, ok := payload["text"].(string); ok {
			next, sub, resErr := resolveString(text, extractTargetRefFromMap(payload), extractElementLabelFromMap(payload))
			if resErr != nil {
				clearAll()
				return nil, noop, false, resErr
			}
			if sub {
				payload["text"] = next
				changed = true
			}
		}
	case "browser_fill_form":
		if rawFields, ok := payload["fields"].([]any); ok {
			for i, item := range rawFields {
				obj, ok := item.(map[string]any)
				if !ok {
					continue
				}
				if val, ok := obj["value"].(string); ok {
					next, sub, resErr := resolveString(val, extractTargetRefFromMap(obj), extractElementLabelFromMap(obj))
					if resErr != nil {
						clearAll()
						return nil, noop, false, resErr
					}
					if sub {
						obj["value"] = next
						rawFields[i] = obj
						changed = true
					}
				}
			}
			payload["fields"] = rawFields
		}
	}

	if !changed {
		clearAll()
		return args, noop, false, nil
	}

	encoded, encErr := json.Marshal(payload)
	if encErr != nil {
		clearAll()
		return nil, noop, false, encErr
	}
	return encoded, func() {
		credentialvault.ZeroBytes(encoded)
		clearAll()
	}, true, nil
}

// secureFormBrowserClient abstracts a live Playwright MCP session for direct
// DOM verification and injection (allowing clean unit tests without launching Chrome).
type secureFormBrowserClient interface {
	request(ctx context.Context, method string, params any) (json.RawMessage, error)
}

type secureFormTarget struct {
	secureFormBrowserClient
	op      *operation
	agentID string
}

// ExecuteSecureFormFill performs direct, zero-plaintext local DOM injection for
// an Inline Secure Form card submitted from LingerX Desktop over the owner-only
// control socket. Submitted secret values are zeroed from memory in defer and
// NEVER leave the local machine or enter any Agent transcript.
func (m *Manager) ExecuteSecureFormFill(req credentialvault.SecureFormFillRequest) (credentialvault.SecureFormFillResult, error) {
	// Always copy submitted field values into mutable SecureBytes buffers and
	// zero them before returning on every path.
	ephemeral := make([]*credentialvault.SecureBytes, len(req.Fields))
	for i := range req.Fields {
		ephemeral[i] = credentialvault.NewSecureBytesFromString(req.Fields[i].Value)
		req.Fields[i].Value = ""
	}
	defer func() {
		for _, sec := range ephemeral {
			sec.Clear()
		}
	}()

	targetDomain, err := credentialvault.NormalizeDomainPattern(req.TargetDomain)
	if err != nil {
		return credentialvault.SecureFormFillResult{Status: "page_changed_retry", Reason: "invalid_target_domain"}, nil
	}
	expectedPageURL := strings.TrimSpace(req.ExpectedPageURL)
	if expectedPageURL != "" && !credentialvault.MatchDomain(expectedPageURL, targetDomain) {
		return credentialvault.SecureFormFillResult{Status: "page_changed_retry", Reason: "expected_page_url_mismatch"}, nil
	}

	svc := m.getCredentialVault()
	scrubber := m.activeSecretScrubber()
	for _, sec := range ephemeral {
		if scrubber != nil {
			scrubber.Register(sec.Bytes())
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	client, release, err := m.acquireSecureFormBrowserClient(ctx, strings.TrimSpace(req.AgentID), strings.TrimSpace(req.OperationID))
	if err != nil || client == nil {
		return credentialvault.SecureFormFillResult{Status: "page_changed_retry", Reason: "no_active_browser_session"}, nil
	}
	defer release()

	m.vaultInjectionInFlight.Add(1)
	if m.cuaPip != nil {
		m.cuaPip.SetDaemonVaultFillActive(true)
	}
	defer func() {
		m.vaultInjectionInFlight.Add(-1)
		if m.cuaPip != nil {
			m.cuaPip.SetDaemonVaultFillActive(false)
		}
	}()

	// Step 1: Query LIVE page URL directly from the browser right now.
	htOpID := strings.TrimSpace(req.OperationID)
	var htLeaseToken uint64
	if m.humanTakeover != nil && client.op != nil {
		htOpID = client.op.ensureHumanTakeoverActive()
		htLeaseToken = client.op.humanTakeoverLeaseToken()
	}
	preSnapHTRev := uint64(0)
	if m.humanTakeover != nil {
		preSnapHTRev = m.humanTakeover.LeaseRevision(htLeaseToken, htOpID)
	}
	snapRaw, snapErr := client.request(ctx, "tools/call", map[string]any{
		"name":      "browser_snapshot",
		"arguments": map[string]any{},
	})
	if snapErr != nil {
		return credentialvault.SecureFormFillResult{Status: "page_changed_retry", Reason: "snapshot_failed"}, nil
	}
	liveURL := extractPageURLFromToolResult(snapRaw)
	if liveURL == "" {
		return credentialvault.SecureFormFillResult{Status: "page_changed_retry", Reason: "page_url_unavailable"}, nil
	}
	if !credentialvault.MatchDomain(liveURL, targetDomain) {
		return credentialvault.SecureFormFillResult{Status: "page_changed_retry", Reason: "domain_mismatch"}, nil
	}
	if expectedPageURL != "" {
		if err := credentialvault.MatchExpectedPageURL(liveURL, expectedPageURL); err != nil {
			return credentialvault.SecureFormFillResult{Status: "page_changed_retry", Reason: "expected_page_url_mismatch"}, nil
		}
	}

	// Step 1b: Independently verify every target origin before resolving values.
	clientCaller := func(callCtx context.Context, toolName string, toolArgs json.RawMessage) (json.RawMessage, error) {
		return client.request(callCtx, "tools/call", map[string]any{
			"name":      toolName,
			"arguments": toolArgs,
		})
	}
	for _, field := range req.Fields {
		requirePassword := requiresPasswordInputDOM(field.FieldType) || requiresPasswordInputDOM(field.VaultField)
		ref := strings.TrimSpace(field.BrowserRef)
		if ref == "" {
			ref = strings.TrimSpace(field.ID)
		}
		evalURL, verifyErr := verifyPasswordInputViaCaller(ctx, clientCaller, ref, field.Label, requirePassword)
		if verifyErr != nil {
			reason := "page_url_unavailable"
			if requirePassword {
				reason = "non_password_input"
			}
			return credentialvault.SecureFormFillResult{Status: "page_changed_retry", Reason: reason}, nil
		}
		if !sameVaultOrigin(liveURL, evalURL) || !credentialvault.MatchDomain(evalURL, targetDomain) {
			return credentialvault.SecureFormFillResult{Status: "page_changed_retry", Reason: "domain_mismatch"}, nil
		}
		if expectedPageURL != "" {
			if err := credentialvault.MatchExpectedPageURL(evalURL, expectedPageURL); err != nil {
				return credentialvault.SecureFormFillResult{Status: "page_changed_retry", Reason: "expected_page_url_mismatch"}, nil
			}
		}
	}

	// Step 2: Prepare resolved injection values (supporting existing vault_ref
	// quick-pick OR direct ephemeral form inputs, including instant TOTP calc).
	var vaultResolved *credentialvault.ResolvedFill
	defer func() {
		if vaultResolved != nil {
			vaultResolved.Clear()
		}
	}()

	if strings.TrimSpace(req.ExistingVaultRef) != "" {
		if svc == nil {
			return credentialvault.SecureFormFillResult{Status: "page_changed_retry", Reason: "vault_unavailable"}, nil
		}
		wantFields := make([]string, 0, len(req.Fields))
		for _, f := range req.Fields {
			key := strings.TrimSpace(f.VaultField)
			if key == "" {
				key = strings.TrimSpace(f.FieldType)
			}
			if key == "totp" {
				key = "totp_code"
			}
			if key != "" {
				wantFields = append(wantFields, key)
			}
		}
		var resErr error
		vaultResolved, resErr = svc.ResolveForFill(req.ExistingVaultRef, liveURL, wantFields)
		if resErr != nil {
			return credentialvault.SecureFormFillResult{Status: "page_changed_retry", Reason: "vault_resolve_failed"}, nil
		}
		for _, sec := range vaultResolved.Fields {
			if scrubber != nil {
				scrubber.Register(sec.Bytes())
			}
		}
	}

	var totpBuffers []*credentialvault.SecureBytes
	defer func() {
		for _, b := range totpBuffers {
			b.Clear()
		}
	}()

	pwFields := make([]map[string]any, 0, len(req.Fields))
	for i, field := range req.Fields {
		var valBytes []byte
		if vaultResolved != nil {
			key := strings.ToLower(strings.TrimSpace(field.VaultField))
			if key == "" {
				key = strings.ToLower(strings.TrimSpace(field.FieldType))
			}
			if key == "totp" {
				key = "totp_code"
			}
			if sec := vaultResolved.Fields[key]; sec != nil {
				valBytes = sec.Bytes()
			}
		} else {
			valBytes = ephemeral[i].Bytes()
			// If user pasted an otpauth:// URI or Base32 secret into a TOTP field,
			// compute the live 6/8-digit code at injection time. Fail closed on
			// invalid non-numeric TOTP input so raw TOTP secrets or otpauth://
			// URIs are NEVER typed into the page DOM.
			if isTOTPField(field.FieldType, field.VaultField) && len(bytes.TrimSpace(valBytes)) > 0 {
				trimmedVal := bytes.TrimSpace(valBytes)
				if isNumericOTPCode(trimmedVal) {
					valBytes = trimmedVal
				} else {
					parsed, pErr := credentialvault.ParseTOTPInput(string(trimmedVal), 0, 0, "")
					if pErr != nil {
						return credentialvault.SecureFormFillResult{}, &credentialvault.VaultError{
							HTTPStatus: http.StatusBadRequest,
							Code:       "VAULT_INVALID_TOTP",
							Message:    "Invalid TOTP code or secret; provide a 6-8 digit code or a valid Base32/otpauth:// TOTP secret",
						}
					}
					codeBuf, _, gErr := credentialvault.GenerateTOTPFromBase32(
						parsed.SecretBase32.Bytes(), time.Now(), parsed.Digits, parsed.Period, parsed.Algorithm,
					)
					parsed.Clear()
					if gErr != nil {
						return credentialvault.SecureFormFillResult{}, &credentialvault.VaultError{
							HTTPStatus: http.StatusBadRequest,
							Code:       "VAULT_INVALID_TOTP",
							Message:    "Failed to generate TOTP code from provided secret",
						}
					}
					totpBuffers = append(totpBuffers, codeBuf)
					if scrubber != nil {
						scrubber.Register(codeBuf.Bytes())
					}
					valBytes = codeBuf.Bytes()
				}
			}
		}

		if len(valBytes) == 0 {
			continue
		}
		ref := strings.TrimSpace(field.BrowserRef)
		if ref == "" {
			ref = strings.TrimSpace(field.ID)
		}
		label := strings.TrimSpace(field.Label)
		if label == "" {
			label = field.ID
		}
		pwFields = append(pwFields, map[string]any{
			"name":  label,
			"type":  "textbox",
			"ref":   ref,
			"value": string(valBytes),
		})
	}
	if len(pwFields) == 0 {
		return credentialvault.SecureFormFillResult{Status: "page_changed_retry", Reason: "no_fillable_fields"}, nil
	}

	// Leaf guard immediately BEFORE arming vault fill state or writing into DOM:
	// if human input paused, stopped, or advanced this lease's takeover revision
	// (including initial 0 -> 1) during browser_snapshot / browser_evaluate /
	// vault resolution, abort cleanly without dispatching browser_type or
	// browser_fill_form.
	checkSecureFormTakeover := func() error {
		if m.humanTakeover == nil {
			return nil
		}
		ht := m.humanTakeover
		if client.op != nil && client.op.openKitchenStopped.Load() {
			return ErrOpenKitchenStopped
		}
		if ht.IsStoppedForLease(htLeaseToken, htOpID) {
			return fmt.Errorf("%w: %w", uiruntime.ErrHumanKeptControl, errNotSent)
		}
		if ht.IsMonitorPendingStart() || ht.IsPausedForLease(htLeaseToken, htOpID) || ht.LeaseRevision(htLeaseToken, htOpID) != preSnapHTRev {
			return codedErrorf("COMPUTER_STALE_SNAPSHOT", "paused for human input before secure form fill: %w", errNotSent)
		}
		return nil
	}
	if err := checkSecureFormTakeover(); err != nil {
		return credentialvault.SecureFormFillResult{Status: "page_changed_retry", Reason: "paused_for_human_input"}, nil
	}

	// Secure form values are private by default, including visible OTPs and
	// arbitrary text fields. Arm before dispatch because a fill can partially
	// succeed even when the browser reports an error.
	if op := client.op; op != nil {
		op.recordVaultSecretFilled(liveURL)
	} else {
		m.guardPooledVaultFill(client.agentID)
	}

	// Step 3: Inject directly into DOM via Playwright, re-checking human
	// takeover right before stdin.Write inside writeSlot as well.
	fillCtx := withMCPPreWriteCheck(ctx, func(method string, _ any) error {
		if method != "tools/call" {
			return nil
		}
		return checkSecureFormTakeover()
	})
	var fillRes json.RawMessage
	var fillErr error
	if len(pwFields) == 1 {
		one := pwFields[0]
		argsBytes, _ := json.Marshal(map[string]any{
			"element": one["name"],
			"ref":     one["ref"],
			"text":    one["value"],
		})
		fillRes, fillErr = client.request(fillCtx, "tools/call", map[string]any{
			"name":      "browser_type",
			"arguments": json.RawMessage(argsBytes),
		})
		credentialvault.ZeroBytes(argsBytes)
	} else {
		argsBytes, _ := json.Marshal(map[string]any{"fields": pwFields})
		fillRes, fillErr = client.request(fillCtx, "tools/call", map[string]any{
			"name":      "browser_fill_form",
			"arguments": json.RawMessage(argsBytes),
		})
		credentialvault.ZeroBytes(argsBytes)
	}
	if fillErr != nil || toolResultError(fillRes) != nil {
		reason := "dom_changed"
		if errors.Is(fillErr, errNotSent) || errors.Is(fillErr, uiruntime.ErrHumanKeptControl) || errors.Is(fillErr, ErrOpenKitchenStopped) {
			reason = "paused_for_human_input"
		}
		return credentialvault.SecureFormFillResult{Status: "page_changed_retry", Reason: reason}, nil
	}

	// Step 4: Optionally save to encrypted Local Vault ONLY if user explicitly
	// checked "Save securely to Local Vault".
	savedRef := strings.TrimSpace(req.ExistingVaultRef)
	if req.SaveToVault && savedRef == "" && svc != nil {
		if saveReq, ok := buildSaveEntryFromSecureForm(req, ephemeral, targetDomain); ok {
			if meta, saveErr := svc.SaveEntry(saveReq); saveErr == nil {
				savedRef = meta.VaultRef
			}
		}
	}

	return credentialvault.SecureFormFillResult{
		Status:        "filled",
		SavedVaultRef: savedRef,
	}, nil
}

func (m *Manager) acquireSecureFormBrowserClient(ctx context.Context, agentID, operationID string) (*secureFormTarget, func(), error) {
	if m == nil {
		return nil, nil, errors.New("manager unavailable")
	}

	// 1. Check active in-flight operations matching operationID and/or agentID.
	// Never match an operation belonging to a different Agent when agentID is set.
	m.mu.Lock()
	var matchedOp *operation
	for op := range m.operations {
		if op.ended() || (m.secureFormClientFn == nil && op.browser == nil) {
			continue
		}
		if agentID != "" && op.spec.AgentID != agentID {
			continue
		}
		if operationID != "" && op.identity.OperationID == operationID {
			matchedOp = op
			break
		}
		if agentID != "" && op.spec.AgentID == agentID && matchedOp == nil {
			matchedOp = op
		}
	}
	m.mu.Unlock()
	if m.secureFormClientFn != nil {
		client, release, err := m.secureFormClientFn(ctx, agentID, operationID)
		if err != nil || client == nil {
			return nil, release, err
		}
		return &secureFormTarget{client, matchedOp, agentID}, release, nil
	}
	if matchedOp != nil {
		releaseCalls, err := matchedOp.holdBrowserCalls(ctx)
		if err == nil && matchedOp.browser != nil {
			if matchedOp.nativeProxy != nil && matchedOp.userChromeSession == nil {
				matchedOp.nativeProxy.resume()
				return &secureFormTarget{matchedOp.browser, matchedOp, agentID}, func() {
					_ = matchedOp.nativeProxy.pause()
					releaseCalls()
				}, nil
			}
			return &secureFormTarget{matchedOp.browser, matchedOp, agentID}, releaseCalls, nil
		}
	}
	if agentID == "" && operationID != "" {
		return nil, nil, errors.New("no matching active browser session")
	}

	// 2. Check idle pooled userChromeSessions (survive across Agent turns while
	// waiting for the human to fill the Secure Form card). When agentID is set,
	// strictly require s.agentID == agentID so one Agent can never hijack
	// another Agent's browser session. Evict non-reusable idle sessions under
	// m.mu and close them outside m.mu.
	var staleUser []*userChromeSession
	var staleAgent []*agentBrowserSession
	closeStale := func() {
		for _, s := range staleUser {
			m.closeStrayUserChrome(s)
		}
		for _, s := range staleAgent {
			m.closeStrayAgentBrowser(s)
		}
	}

	m.mu.Lock()
	var userSess *userChromeSession
	eligibleUserCount := 0
	for key, s := range m.userChromeSessions {
		if s == nil || s.inUse {
			continue
		}
		if !s.client.reusable() || s.client.isRelayClosed() {
			if s.idle != nil {
				s.idle.Stop()
				s.idle = nil
			}
			delete(m.userChromeSessions, key)
			staleUser = append(staleUser, s)
			continue
		}
		if agentID != "" {
			if s.agentID == agentID {
				userSess = s
				break
			}
			continue
		}
		eligibleUserCount++
		if eligibleUserCount == 1 {
			userSess = s
		} else {
			userSess = nil
		}
	}
	if userSess != nil {
		userSess.inUse = true
		userSess.idleGen++
		if userSess.idle != nil {
			userSess.idle.Stop()
		}
		m.mu.Unlock()
		closeStale()
		return &secureFormTarget{userSess.client, nil, userSess.agentID}, func() {
			_ = m.releaseUserChrome(userSess, true)
		}, nil
	}
	if agentID == "" && eligibleUserCount > 1 {
		m.mu.Unlock()
		closeStale()
		return nil, nil, errors.New("ambiguous active browser sessions without agent_id")
	}

	// 3. Check idle pooled agentBrowserSessions strictly matching agentID
	// (or a single unambiguous idle session when agentID is empty).
	var agentSess *agentBrowserSession
	eligibleAgentCount := 0
	for key, s := range m.agentBrowserSessions {
		if s == nil || s.inUse {
			continue
		}
		if !s.client.reusable() || s.proxy == nil || s.proxy.isUnknown() {
			if s.idle != nil {
				s.idle.Stop()
				s.idle = nil
			}
			delete(m.agentBrowserSessions, key)
			staleAgent = append(staleAgent, s)
			continue
		}
		if agentID != "" {
			if s.agentID == agentID {
				agentSess = s
				break
			}
			continue
		}
		eligibleAgentCount++
		if eligibleAgentCount == 1 {
			agentSess = s
		} else {
			agentSess = nil
		}
	}
	if agentSess != nil {
		agentSess.inUse = true
		agentSess.idleGen++
		if agentSess.idle != nil {
			agentSess.idle.Stop()
		}
		m.mu.Unlock()
		closeStale()
		agentSess.proxy.resume()
		return &secureFormTarget{agentSess.client, nil, agentSess.agentID}, func() {
			_ = agentSess.proxy.pause()
			_ = m.releaseAgentBrowser(agentSess, true)
		}, nil
	}
	m.mu.Unlock()
	closeStale()
	return nil, nil, errors.New("no active browser session")
}

func extractPageURLFromToolResult(result json.RawMessage) string {
	section := extractStructuredPageSection(browserResultText(result))
	if match := pageURL.FindStringSubmatch(section); match != nil {
		return strings.TrimSpace(match[1])
	}
	return ""
}

func isTOTPField(fieldType, vaultField string) bool {
	ft := strings.ToLower(strings.TrimSpace(fieldType))
	vf := strings.ToLower(strings.TrimSpace(vaultField))
	return ft == "totp" || vf == "totp" || vf == "totp_code" || vf == "totp_secret"
}

func isNumericOTPCode(buf []byte) bool {
	if len(buf) != 6 && len(buf) != 8 {
		return false
	}
	for _, b := range buf {
		if b < '0' || b > '9' {
			return false
		}
	}
	return true
}

func buildSaveEntryFromSecureForm(
	req credentialvault.SecureFormFillRequest,
	values []*credentialvault.SecureBytes,
	domain string,
) (credentialvault.SaveEntryRequest, bool) {
	title := strings.TrimSpace(req.VaultTitle)
	if title == "" {
		title = domain
	}
	kind := req.VaultKind
	if kind == "" {
		kind = inferVaultKindFromFields(req.Fields)
	}
	saveReq := credentialvault.SaveEntryRequest{
		Kind:    kind,
		Title:   title,
		Domains: []string{domain},
		Tags:    req.VaultTags,
	}
	switch kind {
	case credentialvault.KindLogin:
		for i, f := range req.Fields {
			val := string(values[i].Bytes())
			if val == "" {
				continue
			}
			key := strings.ToLower(strings.TrimSpace(f.VaultField))
			if key == "" {
				key = strings.ToLower(strings.TrimSpace(f.FieldType))
			}
			switch key {
			case "username", "email", "user":
				if saveReq.Username == "" {
					saveReq.Username = val
				}
			case "password", "secret":
				if saveReq.Password == "" {
					saveReq.Password = val
				}
			}
		}
		return saveReq, saveReq.Username != "" || saveReq.Password != ""

	case credentialvault.KindTOTP:
		for i, f := range req.Fields {
			if strings.EqualFold(f.FieldType, "totp") || strings.EqualFold(f.VaultField, "totp_secret") {
				val := string(values[i].Bytes())
				if val != "" && !isNumericOTPCode(values[i].Bytes()) {
					saveReq.TOTPInput = val
					return saveReq, true
				}
			}
		}
		return saveReq, false

	case credentialvault.KindContact:
		contact := map[string]string{}
		for i, f := range req.Fields {
			val := string(values[i].Bytes())
			if val == "" {
				continue
			}
			key := strings.ToLower(strings.TrimSpace(f.VaultField))
			if key == "" {
				key = strings.ToLower(strings.TrimSpace(f.ID))
			}
			if key != "" {
				contact[key] = val
			}
		}
		saveReq.ContactFields = contact
		saveReq.AllowAgentRead = false
		return saveReq, len(contact) > 0
	default:
		return saveReq, false
	}
}

func inferVaultKindFromFields(fields []credentialvault.SecureFormFieldInput) credentialvault.EntryKind {
	hasPassword := false
	hasTOTP := false
	for _, f := range fields {
		switch strings.ToLower(strings.TrimSpace(f.FieldType)) {
		case "password", "secret":
			hasPassword = true
		case "totp":
			hasTOTP = true
		}
	}
	if hasPassword {
		return credentialvault.KindLogin
	}
	if hasTOTP {
		return credentialvault.KindTOTP
	}
	return credentialvault.KindContact
}

func mcpTextAndStructuredResult(text string, structured map[string]any) json.RawMessage {
	data, _ := json.Marshal(map[string]any{
		"content":           []any{map[string]string{"type": "text", "text": text}},
		"structuredContent": structured,
	})
	return data
}
