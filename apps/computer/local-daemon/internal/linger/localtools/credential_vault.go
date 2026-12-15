package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/credentialvault"
)

const (
	vaultListToolName = "vault_list"
	vaultFillToolName = "vault_fill"
)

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
		out = op.secretScrubber.ScrubBytes(out)
	}
	if op != nil {
		if shared := op.manager.activeSecretScrubber(); shared != nil {
			out = shared.ScrubBytes(out)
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

	pageURL, _ := op.pages.current()
	if strings.TrimSpace(pageURL) == "" {
		return nil, errors.New("VAULT_PAGE_UNKNOWN: cannot verify active browser domain; call browser_snapshot or browser_navigate first")
	}

	fieldNames := make([]string, 0, len(params.Fields))
	for _, f := range params.Fields {
		if strings.TrimSpace(f.Field) == "" || strings.TrimSpace(f.Ref) == "" {
			return nil, errors.New("INVALID_REQUEST: each vault_fill field requires non-empty field and ref")
		}
		fieldNames = append(fieldNames, f.Field)
	}

	resolved, err := svc.ResolveForFill(params.VaultRef, pageURL, fieldNames)
	if err != nil {
		return nil, err
	}
	defer resolved.Clear()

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
		result, callErr := op.nativeBrowserCall(ctx, "browser_type", typeArgs)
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
	result, callErr := op.nativeBrowserCall(ctx, "browser_fill_form", fillArgs)
	if callErr != nil {
		return callErr
	}
	if toolErr := toolResultError(result); toolErr != nil {
		return toolErr
	}
	if submit {
		pressArgs := json.RawMessage(`{"key":"Enter"}`)
		_, _ = op.nativeBrowserCall(ctx, "browser_press_key", pressArgs)
	}
	return nil
}

// nativeBrowserCallWithVaultPlaceholders resolves {{vault:<ref>.<field>}}
// placeholders only at the Playwright dispatch boundary so Open Kitchen step
// summaries and airgap checks never see plaintext secret bytes, and wipes the
// resolved secret material immediately after nativeBrowserCall returns.
func (op *operation) nativeBrowserCallWithVaultPlaceholders(ctx context.Context, name string, args json.RawMessage) (json.RawMessage, error) {
	resolvedArgs, cleanup, _, err := op.resolveVaultPlaceholders(name, args)
	if err != nil {
		return nil, err
	}
	defer cleanup()
	return op.nativeBrowserCall(ctx, name, resolvedArgs)
}

// resolveVaultPlaceholders intercepts Hark-Pro-style {{vault:<ref>.<field>}}
// placeholders inside browser_fill_form / browser_type arguments right before
// dispatching to Playwright, verifying domain binding at the drop point and
// registering resolved secrets in the output scrubber.
func (op *operation) resolveVaultPlaceholders(name string, args json.RawMessage) (resolvedArgs json.RawMessage, cleanup func(), substituted bool, err error) {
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
	pageURL, _ := op.pages.current()
	if strings.TrimSpace(pageURL) == "" {
		return nil, noop, false, errors.New("VAULT_PAGE_UNKNOWN: cannot verify active browser domain for vault placeholder resolution")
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

	resolveString := func(s string) (string, bool, error) {
		matches := vaultPlaceholderRE.FindAllStringSubmatch(s, -1)
		if len(matches) == 0 {
			return s, false, nil
		}
		out := s
		for _, m := range matches {
			token, ref, field := m[0], m[1], m[2]
			fill, resErr := svc.ResolveForFill(ref, pageURL, []string{field})
			if resErr != nil {
				return "", false, resErr
			}
			activeFills = append(activeFills, fill)
			sec := fill.Fields[strings.ToLower(field)]
			if sec == nil {
				return "", false, errors.New("VAULT_FIELD_MISSING: referenced vault field is missing")
			}
			op.registerSecretForScrubbing(sec.Bytes())
			out = strings.ReplaceAll(out, token, string(sec.Bytes()))
		}
		return out, true, nil
	}

	changed := false
	switch name {
	case "browser_type":
		if text, ok := payload["text"].(string); ok {
			next, sub, resErr := resolveString(text)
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
					next, sub, resErr := resolveString(val)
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

	// Step 1: Query LIVE page URL directly from the browser right now.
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
			// compute the live 6-digit code at injection time.
			if strings.EqualFold(field.FieldType, "totp") && !isNumericOTPCode(valBytes) {
				if parsed, pErr := credentialvault.ParseTOTPInput(string(valBytes), 0, 0, ""); pErr == nil {
					codeBuf, _, gErr := credentialvault.GenerateTOTPFromBase32(
						parsed.SecretBase32.Bytes(), time.Now(), parsed.Digits, parsed.Period, parsed.Algorithm,
					)
					parsed.Clear()
					if gErr == nil {
						totpBuffers = append(totpBuffers, codeBuf)
						if scrubber != nil {
							scrubber.Register(codeBuf.Bytes())
						}
						valBytes = codeBuf.Bytes()
					}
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

	// Step 3: Inject directly into DOM via Playwright.
	var fillRes json.RawMessage
	var fillErr error
	if len(pwFields) == 1 {
		one := pwFields[0]
		argsBytes, _ := json.Marshal(map[string]any{
			"element": one["name"],
			"ref":     one["ref"],
			"text":    one["value"],
		})
		fillRes, fillErr = client.request(ctx, "tools/call", map[string]any{
			"name":      "browser_type",
			"arguments": json.RawMessage(argsBytes),
		})
		credentialvault.ZeroBytes(argsBytes)
	} else {
		argsBytes, _ := json.Marshal(map[string]any{"fields": pwFields})
		fillRes, fillErr = client.request(ctx, "tools/call", map[string]any{
			"name":      "browser_fill_form",
			"arguments": json.RawMessage(argsBytes),
		})
		credentialvault.ZeroBytes(argsBytes)
	}
	if fillErr != nil || toolResultError(fillRes) != nil {
		return credentialvault.SecureFormFillResult{Status: "page_changed_retry", Reason: "dom_changed"}, nil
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

func (m *Manager) acquireSecureFormBrowserClient(ctx context.Context, agentID, operationID string) (secureFormBrowserClient, func(), error) {
	if m == nil {
		return nil, nil, errors.New("manager unavailable")
	}
	if m.secureFormClientFn != nil {
		return m.secureFormClientFn(ctx, agentID, operationID)
	}

	// 1. Check active in-flight operations matching operationID or agentID.
	m.mu.Lock()
	var matchedOp *operation
	for op := range m.operations {
		if op.ended() {
			continue
		}
		if operationID != "" && op.identity.OperationID == operationID && op.browser != nil {
			matchedOp = op
			break
		}
		if agentID != "" && op.spec.AgentID == agentID && op.browser != nil {
			matchedOp = op
		}
	}
	m.mu.Unlock()
	if matchedOp != nil {
		releaseCalls, err := matchedOp.holdBrowserCalls(ctx)
		if err == nil && matchedOp.browser != nil {
			if matchedOp.nativeProxy != nil && matchedOp.userChromeSession == nil {
				matchedOp.nativeProxy.resume()
				return matchedOp.browser, func() {
					_ = matchedOp.nativeProxy.pause()
					releaseCalls()
				}, nil
			}
			return matchedOp.browser, releaseCalls, nil
		}
	}

	// 2. Check idle pooled userChromeSessions (survive across Agent turns while
	// waiting for the human to fill the Secure Form card).
	m.mu.Lock()
	var userSess *userChromeSession
	for _, s := range m.userChromeSessions {
		if s == nil || s.inUse || s.client == nil || s.client.closed() || s.client.isRelayClosed() {
			continue
		}
		userSess = s
		break
	}
	if userSess != nil {
		userSess.inUse = true
		userSess.idleGen++
		if userSess.idle != nil {
			userSess.idle.Stop()
		}
		m.mu.Unlock()
		return userSess.client, func() {
			_ = m.releaseUserChrome(userSess, true)
		}, nil
	}

	// 3. Check idle pooled agentBrowserSessions matching agentID (or sole active session).
	var agentSess *agentBrowserSession
	for _, s := range m.agentBrowserSessions {
		if s == nil || s.inUse || s.client == nil || s.client.closed() || s.proxy == nil || s.proxy.isUnknown() {
			continue
		}
		if agentID == "" || s.agentID == agentID {
			agentSess = s
			break
		}
		if agentSess == nil {
			agentSess = s
		}
	}
	if agentSess != nil {
		agentSess.inUse = true
		agentSess.idleGen++
		if agentSess.idle != nil {
			agentSess.idle.Stop()
		}
		m.mu.Unlock()
		agentSess.proxy.resume()
		return agentSess.client, func() {
			_ = agentSess.proxy.pause()
			_ = m.releaseAgentBrowser(agentSess, true)
		}, nil
	}
	m.mu.Unlock()
	return nil, nil, errors.New("no active browser session")
}

func extractPageURLFromToolResult(result json.RawMessage) string {
	var reply struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if json.Unmarshal(result, &reply) != nil {
		return ""
	}
	for _, item := range reply.Content {
		if item.Type != "text" {
			continue
		}
		if match := pageURL.FindStringSubmatch(item.Text); match != nil {
			return strings.TrimSpace(match[1])
		}
	}
	return ""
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
