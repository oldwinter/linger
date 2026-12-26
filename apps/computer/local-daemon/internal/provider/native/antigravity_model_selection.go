package native

import (
	"log/slog"
	"slices"
	"strings"
	"time"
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
