package native

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// antigravityConfigOptionWait bounds how long a cold-start session with an
// empty model catalog waits for an asynchronous config_option_update after
// session/set_config_option returns invalid-params (-32602). Normal sessions
// that already received model options never wait. Tests lower it.
var antigravityConfigOptionWait = 500 * time.Millisecond

func (t *antigravityTurn) takeConfigOptions(sessionID string) ([]acpConfigOption, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.configOptions) == 0 {
		return nil, false
	}
	if sessionID != "" && t.configOptionsSessionID != "" && t.configOptionsSessionID != sessionID {
		return nil, false
	}
	return slices.Clone(t.configOptions), true
}

func (t *antigravityTurn) waitConfigOptions(sessionID string, wait time.Duration) ([]acpConfigOption, bool) {
	if opts, ok := t.takeConfigOptions(sessionID); ok {
		return opts, true
	}
	if wait <= 0 {
		return nil, false
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	for {
		select {
		case <-t.configOptionsCh:
			if opts, ok := t.takeConfigOptions(sessionID); ok {
				return opts, true
			}
		case <-timer.C:
			return t.takeConfigOptions(sessionID)
		case <-t.runCtx.Done():
			return t.takeConfigOptions(sessionID)
		case <-t.proc.conn.closed:
			return t.takeConfigOptions(sessionID)
		}
	}
}

// Keep the wire ID, immutable choices and applied value together across turns.
// Older sessions without a selector accept the conventional thought_level ID.
type antigravityEffortSelector struct {
	id      string
	values  []string
	current string
}

func (s antigravityEffortSelector) refreshed(options []acpConfigOption) antigravityEffortSelector {
	// A model switch or resume with no echoed value invalidates only the
	// applied value. The session can still use its advertised selector.
	s.current = ""
	if s.id == "" {
		s.id = "thought_level"
	}
	if opt := antigravityConfigOption(options, "thought_level"); opt != nil {
		if strings.TrimSpace(opt.ID) != "" && opt.ID != s.id {
			s.id, s.values = opt.ID, nil
		}
		if values := opt.offeredValues(); len(values) > 0 {
			s.values = values
		}
		s.current = opt.CurrentValue
	}
	return s
}

func (t *antigravityTurn) initialSessionOptions(session acpSession) (models, pairs []string, defaultModel string, effort antigravityEffortSelector) {
	models, pairs = antigravitySessionModels(session)
	defaultModel = acpConfigValue(session.ConfigOptions, "model")
	effort = effort.refreshed(session.ConfigOptions)
	if len(models) > 0 && len(effort.values) > 0 {
		return models, pairs, defaultModel, effort
	}
	updated, ok := t.takeConfigOptions(session.SessionID)
	if !ok {
		return models, pairs, defaultModel, effort
	}
	if len(models) == 0 {
		models = antigravityConfigOptionValues(updated, "model")
		if defaultModel == "" {
			defaultModel = acpConfigValue(updated, "model")
		}
	}
	if len(effort.values) == 0 {
		if next := effort.refreshed(updated); len(next.values) > 0 || next.id != effort.id {
			effort = next
		}
	}
	return models, pairs, defaultModel, effort
}

func (t *antigravityTurn) configureEffort(started time.Time, sessionID string, effort antigravityEffortSelector, target string, explicit bool) *Outcome {
	if explicit && len(effort.values) > 0 && !slices.Contains(effort.values, target) {
		out := t.thinkingLevelNotOfferedOutcome(started, target, effort.values, "session_config", nil)
		return &out
	}
	if _, err := t.configure(sessionID, effort.id, target); err != nil {
		out := t.optionFailedOutcome(started, "thought_level", target, effort.values, nil, "", err)
		return &out
	}
	t.proc.mu.Lock()
	t.proc.effort.current = target
	t.proc.explicitEffortSet = explicit
	t.proc.mu.Unlock()
	return nil
}

func (t *antigravityTurn) modelNotOfferedOutcome(
	started time.Time,
	requested string,
	offered []string,
	defaultModel, source string,
	rawErr error,
) Outcome {
	offeredCount := len(offered)
	msg := FormatAntigravityModelNotOffered(requested, offered)
	attrs := []any{
		"provider", "antigravity",
		"requested_model", requested,
		"offered_models_count", offeredCount,
		"failure_code", "model_not_offered",
		"source", source,
	}
	if defaultModel != "" {
		attrs = append(attrs, "default_model", defaultModel)
	}
	if len(offered) > 0 {
		attrs = append(attrs, "offered_models", offered)
	}
	if rawErr != nil {
		attrs = append(attrs, "raw_error", rawErr.Error())
	}
	t.logSessionEvent(slog.LevelWarn, "antigravity.model.not_offered", attrs...)
	return Outcome{
		Status:             statusFailed,
		FailureCode:        "model_not_offered",
		Error:              msg,
		PublicDetail:       msg,
		ModelRejected:      true,
		OfferedModelsCount: &offeredCount,
		ElapsedMs:          time.Since(started).Milliseconds(),
	}
}

func (t *antigravityTurn) modelSelectionTransientOutcome(
	started time.Time,
	requested string,
	offered []string,
	defaultModel string,
	rawErr error,
) Outcome {
	reason := "empty_session_catalog"
	msg := FormatAntigravityModelCatalogUnavailable(requested)
	if len(offered) > 0 {
		reason = "advertised_model_rejected"
		msg = FormatAntigravityModelSelectionUnavailable(requested)
	}
	attrs := []any{
		"provider", "antigravity",
		"requested_model", requested,
		"live_offered_models_count", len(offered),
		"failure_code", "model_service_error",
		"reason", reason,
	}
	if defaultModel != "" {
		attrs = append(attrs, "default_model", defaultModel)
	}
	if rawErr != nil {
		attrs = append(attrs, "raw_error", rawErr.Error())
	}
	t.logSessionEvent(slog.LevelWarn, "antigravity.model.selection_transient_failure", attrs...)
	return Outcome{
		Status:       statusFailed,
		FailureCode:  "model_service_error",
		Error:        msg,
		PublicDetail: msg,
		ElapsedMs:    time.Since(started).Milliseconds(),
	}
}

func (t *antigravityTurn) thinkingLevelNotOfferedOutcome(
	started time.Time,
	requested string,
	offered []string,
	source string,
	rawErr error,
) Outcome {
	msg := formatAntigravityThinkingLevelNotOffered(requested, offered)
	attrs := []any{
		"provider", "antigravity",
		"requested_effort", requested,
		"offered_efforts_count", len(offered),
		"failure_code", "model_not_offered",
		"source", source,
	}
	if rawErr != nil {
		attrs = append(attrs, "raw_error", rawErr.Error())
	}
	t.logSessionEvent(slog.LevelWarn, "antigravity.thinking_level.not_offered", attrs...)
	return Outcome{
		Status:       statusFailed,
		FailureCode:  "model_not_offered",
		Error:        msg,
		PublicDetail: msg,
		ElapsedMs:    time.Since(started).Milliseconds(),
	}
}

func (t *antigravityTurn) thinkingLevelTransientOutcome(
	started time.Time,
	requested string,
	offered []string,
	rawErr error,
) Outcome {
	msg := formatAntigravityThinkingLevelSelectionUnavailable(requested)
	attrs := []any{
		"provider", "antigravity",
		"requested_effort", requested,
		"offered_efforts_count", len(offered),
		"failure_code", "model_service_error",
		"reason", "advertised_effort_rejected",
	}
	if rawErr != nil {
		attrs = append(attrs, "raw_error", rawErr.Error())
	}
	t.logSessionEvent(slog.LevelWarn, "antigravity.thinking_level.selection_transient_failure", attrs...)
	return Outcome{
		Status:       statusFailed,
		FailureCode:  "model_service_error",
		Error:        msg,
		PublicDetail: msg,
		ElapsedMs:    time.Since(started).Milliseconds(),
	}
}

func (t *antigravityTurn) optionFailedOutcome(
	started time.Time,
	kind, value string,
	offered, pairs []string,
	defaultModel string,
	err error,
) Outcome {
	if kind == "model" {
		code, modelRejected, diag := acpModelOptionFailure(err, value, offered, pairs)
		if code == "model_not_offered" && modelRejected {
			return t.modelNotOfferedOutcome(started, value, offered, defaultModel, "acp_reject", err)
		}
		if code == "model_service_error" && acpIsInvalidParams(err) && diag.empty() {
			return t.modelSelectionTransientOutcome(started, value, offered, defaultModel, err)
		}
		return Outcome{
			Status:       statusFailed,
			FailureCode:  code,
			Error:        "Antigravity model " + value + " could not be selected: " + err.Error(),
			PublicDetail: acpPublicErrorMessage("Antigravity could not apply the selected model", err),
			Diagnostics:  diag,
			ElapsedMs:    time.Since(started).Milliseconds(),
		}
	}
	code, diag := acpOptionFailureDiagnostics(err)
	if code == "model_not_offered" {
		if len(offered) > 0 && slices.Contains(offered, value) {
			return t.thinkingLevelTransientOutcome(started, value, offered, err)
		}
		return t.thinkingLevelNotOfferedOutcome(started, value, offered, "acp_reject", err)
	}
	return Outcome{
		Status:       statusFailed,
		FailureCode:  code,
		Error:        "Antigravity thinking level " + value + " could not be selected: " + err.Error(),
		PublicDetail: acpPublicErrorMessage("Antigravity could not apply the selected thinking level", err),
		Diagnostics:  diag,
		ElapsedMs:    time.Since(started).Milliseconds(),
	}
}

func (t *antigravityTurn) configureModelOption(
	started time.Time,
	sessionID, targetModel string,
	modelRequested bool,
	offeredModels, offeredPairs []string,
	defaultModel string,
) ([]acpConfigOption, string, *Outcome) {
	if modelRequested && !antigravitySessionOffersModel(offeredModels, offeredPairs, targetModel) {
		out := t.modelNotOfferedOutcome(started, targetModel, offeredModels, defaultModel, "session_config", nil)
		return nil, defaultModel, &out
	}
	options, err := t.configure(sessionID, "model", targetModel)
	if err == nil {
		return options, defaultModel, nil
	}
	if acpIsInvalidParams(err) && len(offeredModels) == 0 {
		if updated, ok := t.waitConfigOptions(sessionID, antigravityConfigOptionWait); ok {
			if updatedModels := antigravityConfigOptionValues(updated, "model"); len(updatedModels) > 0 {
				offeredModels = updatedModels
				if dm := acpConfigValue(updated, "model"); dm != "" {
					defaultModel = dm
				}
				t.proc.mu.Lock()
				t.proc.offeredModels = slices.Clone(offeredModels)
				if defaultModel != "" && t.proc.defaultModel == "" {
					t.proc.defaultModel = defaultModel
				}
				t.proc.mu.Unlock()
				if modelRequested && !antigravitySessionOffersModel(updatedModels, offeredPairs, targetModel) {
					out := t.modelNotOfferedOutcome(started, targetModel, offeredModels, defaultModel, "session_config", nil)
					return nil, defaultModel, &out
				}
				options, err = t.configure(sessionID, "model", targetModel)
				if err == nil {
					return options, defaultModel, nil
				}
			}
		}
	}
	out := t.optionFailedOutcome(started, "model", targetModel, offeredModels, offeredPairs, defaultModel, err)
	return nil, defaultModel, &out
}

const (
	maxAntigravityModelIDRunes       = 160
	maxAntigravityPublicOfferedNames = 6
)

// antigravityAPIKeyEnv are the variables Antigravity reads a Gemini API key
// from when the Google sign-in is absent.
var antigravityAPIKeyEnv = []string{"GEMINI_API_KEY", "GOOGLE_API_KEY"}

// acpOpenSession runs open; when Antigravity reports that it needs
// authentication and the environment carries a Gemini API key, it selects
// the API-key method once and runs open again. deferKey can retain the
// original challenge for a file probe or a cooling key.
func acpOpenSession(ctx context.Context, conn *acpConn, env map[string]string, deferKey func() bool, open func() (json.RawMessage, error)) (json.RawMessage, error) {
	raw, err := open()
	if acpNeedsAuth(err) && (deferKey == nil || !deferKey()) && !conn.antigravityAPIKeySelected() && conn.selectAntigravityAPIKey(ctx, env) {
		return open()
	}
	return raw, err
}

func (c *acpConn) antigravityAPIKeySelected() bool {
	return c != nil && c.apiKeySelected.Load()
}

func (c *acpConn) selectAntigravityAPIKey(ctx context.Context, env map[string]string) bool {
	if !antigravityHasAPIKey(env) {
		return false
	}
	if _, err := c.call(ctx, "authenticate", map[string]any{"methodId": "gemini-api-key"}); err != nil {
		return false
	}
	c.apiKeySelected.Store(true)
	return true
}

func antigravityHasAPIKey(env map[string]string) bool {
	return antigravityAPIKey(env) != ""
}

func antigravityAPIKey(env map[string]string) string {
	for _, key := range antigravityAPIKeyEnv {
		if value := localworkspace.EnvLookup(env, key); value != "" {
			return value
		}
	}
	return ""
}

// AntigravityAPIKeyScope is an opaque in-memory cooldown key. Never publish
// it as a Google account identifier or include it in diagnostics.
func AntigravityAPIKeyScope(env map[string]string) string {
	key := antigravityAPIKey(env)
	if key == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

// ValidAntigravityModelID performs syntactic pre-flight validation on a
// requested Antigravity model ID.
func ValidAntigravityModelID(model string) bool {
	if model == "" || model == antigravityDefaultModel {
		return true
	}
	if utf8.RuneCountInString(model) > maxAntigravityModelIDRunes {
		return false
	}
	if strings.HasPrefix(model, "-") {
		return false
	}
	for _, r := range model {
		if unicode.IsSpace(r) || unicode.IsControl(r) || r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

// FormatAntigravityModelNotOffered builds a user-facing failure detail for a
// rejected or unavailable Antigravity model without leaking raw JSON-RPC codes.
func FormatAntigravityModelNotOffered(requested string, offered []string) string {
	cleanRequested := sanitizeAntigravityOptionLabel(requested)
	prefix := "The selected Antigravity model is not available for this account."
	if cleanRequested != "" {
		prefix = fmt.Sprintf("Antigravity model %q is not available for this account.", cleanRequested)
	}
	if list := formatAntigravityOfferedListExcluding(offered, requested); list != "" {
		return prefix + " Available models: " + list + " (or use Antigravity default)."
	}
	return prefix + " Choose an available model in Agent settings or use Antigravity default."
}

// FormatAntigravityModelCatalogUnavailable builds a user-facing detail when
// Antigravity could not load a live model catalog before applying a requested
// model (for example after a transient upstream EOF).
func FormatAntigravityModelCatalogUnavailable(requested string) string {
	cleanRequested := sanitizeAntigravityOptionLabel(requested)
	if cleanRequested != "" {
		return fmt.Sprintf("Antigravity could not load its available models to select %q. Try again shortly.", cleanRequested)
	}
	return "Antigravity could not load its available models. Try again shortly."
}

// FormatAntigravityModelSelectionUnavailable builds a user-facing detail when
// Antigravity advertised a model in its catalog yet temporarily failed to
// select it in the active session.
func FormatAntigravityModelSelectionUnavailable(requested string) string {
	cleanRequested := sanitizeAntigravityOptionLabel(requested)
	if cleanRequested != "" {
		return fmt.Sprintf("Antigravity temporarily could not select model %q for this session. Try again shortly.", cleanRequested)
	}
	return "Antigravity temporarily could not select the requested model for this session. Try again shortly."
}

func formatAntigravityThinkingLevelNotOffered(requested string, offered []string) string {
	cleanRequested := sanitizeAntigravityOptionLabel(requested)
	prefix := "The selected Antigravity thinking level is not available for this model."
	if cleanRequested != "" {
		prefix = fmt.Sprintf("Antigravity thinking level %q is not available for this model.", cleanRequested)
	}
	if list := formatAntigravityOfferedListExcluding(offered, requested); list != "" {
		return prefix + " Available levels: " + list + "."
	}
	return prefix + " Choose a supported reasoning effort in Agent settings."
}

func formatAntigravityThinkingLevelSelectionUnavailable(requested string) string {
	cleanRequested := sanitizeAntigravityOptionLabel(requested)
	if cleanRequested != "" {
		return fmt.Sprintf("Antigravity temporarily could not select thinking level %q for this session. Try again shortly.", cleanRequested)
	}
	return "Antigravity temporarily could not select the requested thinking level for this session. Try again shortly."
}

func sanitizeAntigravityOptionLabel(value string) string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return ""
	}
	var out strings.Builder
	for _, r := range trimmed {
		if unicode.IsControl(r) || r < 0x20 || r == 0x7f {
			continue
		}
		if unicode.IsSpace(r) {
			out.WriteByte(' ')
			continue
		}
		out.WriteRune(r)
	}
	cleaned := strings.TrimSpace(out.String())
	runes := []rune(cleaned)
	if len(runes) > 80 {
		return string(runes[:77]) + "..."
	}
	return cleaned
}

func formatAntigravityOfferedListExcluding(items []string, exclude string) string {
	trimmedExclude := strings.TrimSpace(exclude)
	if trimmedExclude == "" {
		return formatAntigravityOfferedList(items)
	}
	filtered := make([]string, 0, len(items))
	for _, item := range items {
		if strings.TrimSpace(item) == trimmedExclude {
			continue
		}
		filtered = append(filtered, item)
	}
	return formatAntigravityOfferedList(filtered)
}

func formatAntigravityOfferedList(items []string) string {
	var unique []string
	for _, item := range items {
		trimmed := strings.TrimSpace(item)
		if trimmed == "" || slices.Contains(unique, trimmed) {
			continue
		}
		unique = append(unique, trimmed)
	}
	if len(unique) == 0 {
		return ""
	}
	if len(unique) > maxAntigravityPublicOfferedNames {
		return strings.Join(unique[:maxAntigravityPublicOfferedNames], ", ") + ", ..."
	}
	return strings.Join(unique, ", ")
}

func antigravityConfigOption(options []acpConfigOption, id string) *acpConfigOption {
	for i := range options {
		if options[i].Category == id {
			return &options[i]
		}
	}
	for i := range options {
		if options[i].ID == id {
			return &options[i]
		}
	}
	return nil
}

func antigravityConfigOptionValues(options []acpConfigOption, id string) []string {
	return antigravityConfigOption(options, id).offeredValues()
}

func (o *acpConfigOption) offeredValues() []string {
	if o == nil || len(o.Options) == 0 {
		return nil
	}
	choices := o.flattenedChoices()
	values := make([]string, 0, len(choices)+1)
	for _, entry := range choices {
		val := strings.TrimSpace(entry.Value)
		if val != "" && !slices.Contains(values, val) {
			values = append(values, val)
		}
	}
	if cur := strings.TrimSpace(o.CurrentValue); cur != "" && !slices.Contains(values, cur) {
		values = append(values, cur)
	}
	return values
}

// antigravitySessionModels extracts the live model families and family-effort
// pairs. Empty lists mean the server did not enumerate options.
func antigravitySessionModels(session acpSession) (models, pairs []string) {
	models = antigravityConfigOptionValues(session.ConfigOptions, "model")
	if session.Models != nil && len(session.Models.AvailableModels) > 0 {
		pairs = make([]string, 0, len(session.Models.AvailableModels)+1)
		for _, m := range session.Models.AvailableModels {
			id := strings.TrimSpace(m.ModelID)
			if id != "" && !slices.Contains(pairs, id) {
				pairs = append(pairs, id)
			}
		}
		if cur := strings.TrimSpace(session.Models.CurrentModelID); cur != "" && !slices.Contains(pairs, cur) {
			pairs = append(pairs, cur)
		}
	}
	return models, pairs
}

// antigravitySessionOffersModel reports whether model is permitted against the
// live ACP session's advertised model list.
func antigravitySessionOffersModel(offered, pairs []string, model string) bool {
	if len(offered) == 0 {
		return true
	}
	return slices.Contains(offered, model) || slices.Contains(pairs, model)
}
