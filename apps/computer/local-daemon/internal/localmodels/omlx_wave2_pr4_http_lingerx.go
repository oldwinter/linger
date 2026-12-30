package localmodels

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

func writeBufferedOMLXWave2ControlOK(w http.ResponseWriter, data any) {
	var buf bytes.Buffer
	if err := json.NewEncoder(&buf).Encode(map[string]any{"ok": true, "data": data}); err != nil {
		writeLocalModelsControlError(w, http.StatusInternalServerError, "response_encode_failed", "Failed to encode local oMLX control response.")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(buf.Bytes())
}

func handleOMLXWave2PR4Routes(w http.ResponseWriter, r *http.Request, opts OMLXWave2HTTPOptions) bool {
	switch r.URL.Path {
	case "/v1/local-models/omlx/bench/start":
		if r.Method != http.MethodPost {
			writeLocalModelsControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only POST is allowed for oMLX bench start.")
			return true
		}
		handleOMLXBenchStart(w, r, opts)
		return true
	case "/v1/local-models/omlx/bench/cancel":
		if r.Method != http.MethodPost {
			writeLocalModelsControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only POST is allowed for oMLX bench cancel.")
			return true
		}
		handleOMLXBenchCancel(w, r, opts)
		return true
	case "/v1/local-models/omlx/usage":
		if r.Method != http.MethodGet {
			writeLocalModelsControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only GET is allowed for oMLX usage.")
			return true
		}
		handleOMLXUsage(w, r, opts)
		return true
	case "/v1/local-models/omlx/models/load":
		if r.Method != http.MethodPost {
			writeLocalModelsControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only POST is allowed for oMLX model load.")
			return true
		}
		handleOMLXAliasModelAction(w, r, opts, "load")
		return true
	case "/v1/local-models/omlx/models/unload":
		if r.Method != http.MethodPost {
			writeLocalModelsControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only POST is allowed for oMLX model unload.")
			return true
		}
		handleOMLXAliasModelAction(w, r, opts, "unload")
		return true
	case "/v1/local-models/omlx/embedding-capabilities":
		if r.Method != http.MethodGet {
			writeLocalModelsControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only GET is allowed for oMLX embedding capabilities.")
			return true
		}
		handleOMLXEmbeddingCapabilities(w, r, opts)
		return true
	default:
		return false
	}
}

func decodeSingleJSONObject(body io.Reader, maxBytes int64, dst any, allowEmpty bool) (int, string, string) {
	if body == nil {
		if allowEmpty {
			return 0, "", ""
		}
		return http.StatusBadRequest, "invalid_request", "Request body is required."
	}
	raw, err := io.ReadAll(io.LimitReader(body, maxBytes+1))
	if err != nil {
		return http.StatusBadRequest, "invalid_request", "Could not read request body."
	}
	if int64(len(raw)) > maxBytes {
		return http.StatusRequestEntityTooLarge, "payload_too_large", "Request body exceeds maximum allowed size."
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		if allowEmpty {
			return 0, "", ""
		}
		return http.StatusBadRequest, "invalid_request", "Request body is required."
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	if err := dec.Decode(dst); err != nil {
		return http.StatusBadRequest, "invalid_json", "Request body must be a valid JSON object."
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return http.StatusBadRequest, "invalid_json", "Request body must contain a single JSON object."
	}
	return 0, "", ""
}

func parseStrictOMLXUsageQueryParams(rawQuery string) (OMLXUsageQuery, error) {
	values, err := url.ParseQuery(rawQuery)
	if err != nil {
		return OMLXUsageQuery{}, ErrInvalidOMLXUsageQuery
	}
	for key, vals := range values {
		switch key {
		case "window", "limit", "model_id":
			if len(vals) > 1 {
				return OMLXUsageQuery{}, ErrInvalidOMLXUsageQuery
			}
		default:
			return OMLXUsageQuery{}, ErrInvalidOMLXUsageQuery
		}
	}
	var limit int
	if rawLimit := strings.TrimSpace(values.Get("limit")); rawLimit != "" {
		parsed, parseErr := strconv.Atoi(rawLimit)
		if parseErr != nil || parsed < MinOMLXUsageLimit || parsed > MaxOMLXUsageLimit {
			return OMLXUsageQuery{}, ErrInvalidOMLXUsageQuery
		}
		limit = parsed
	}
	return ValidateOMLXUsageQuery(OMLXUsageQuery{
		Window:  values.Get("window"),
		Limit:   limit,
		ModelID: values.Get("model_id"),
	})
}

func handleOMLXBenchStart(w http.ResponseWriter, r *http.Request, opts OMLXWave2HTTPOptions) {
	var req OMLXBenchStartRequest
	if st, code, msg := decodeSingleJSONObject(r.Body, maxOMLXBenchHTTPBodyBytes, &req, false); st != 0 {
		writeLocalModelsControlError(w, st, code, msg)
		return
	}
	normReq, _, valErr := ValidateAndClampOMLXBenchRequest(req)
	if valErr != nil {
		code := "invalid_bench_params"
		if errors.Is(valErr, ErrInvalidOMLXModelPathSegment) {
			code = "invalid_model_id"
		}
		writeLocalModelsControlError(w, http.StatusBadRequest, code, valErr.Error())
		return
	}
	if !isAppleSiliconPlatform(opts.HostPlatform, opts.HostArch) {
		writeBufferedOMLXWave2ControlOK(w, OMLXBenchResult{
			Supported: false,
			Reason:    OMLXDegradeReasonUnsupportedPlatform,
			ModelID:   normReq.ModelID,
		})
		return
	}
	backend, unavailableReason := resolveOMLXWave2ModelOwner(opts, normReq.ModelID)
	if backend == nil {
		if unavailableReason == "" {
			unavailableReason = OMLXDegradeReasonNotRunning
		}
		writeBufferedOMLXWave2ControlOK(w, OMLXBenchResult{
			Supported: false,
			Reason:    unavailableReason,
			ModelID:   normReq.ModelID,
		})
		return
	}
	if !backend.CanAdminWrite() {
		writeLocalModelsControlError(
			w,
			http.StatusForbidden,
			OMLXDegradeReasonReadOnlyExternalEngine,
			"External read-only attached oMLX instances cannot run local benchmarks through LingerX.",
		)
		return
	}

	wantsSSE := strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/event-stream")
	sseOpened := false
	flusher, canFlush := w.(http.Flusher)

	writeSSEFrame := func(eventName string, payload any) error {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", eventName, encoded); err != nil {
			return err
		}
		if canFlush {
			flusher.Flush()
		}
		return nil
	}

	runOpts := OMLXBenchRunOptions{
		Library:     opts.Library,
		MaxDuration: opts.BenchMaxDuration,
	}
	if wantsSSE {
		runOpts.OnStreamOpen = func(_ string) {
			sseOpened = true
			w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
			w.Header().Set("Cache-Control", "no-cache")
			w.Header().Set("X-Accel-Buffering", "no")
			w.WriteHeader(http.StatusOK)
			if canFlush {
				flusher.Flush()
			}
		}
		runOpts.OnEvent = func(ev OMLXBenchEvent) error {
			eventName := "progress"
			switch ev.Status {
			case "completed":
				eventName = "done"
			case "cancelled", "failed":
				eventName = "error"
			}
			return writeSSEFrame(eventName, ev)
		}
	}

	res, err := backend.StartBench(r.Context(), normReq, runOpts)
	if sseOpened {
		if err != nil {
			finalEv := OMLXBenchEvent{
				BenchID:      res.BenchID,
				ModelID:      normReq.ModelID,
				Phase:        res.Status,
				Status:       res.Status,
				ErrorCode:    res.ErrorCode,
				PromptTokens: normReq.PromptTokens,
				OutputTokens: normReq.OutputTokens,
				TotalRuns:    normReq.Runs,
				ObservedAt:   res.ObservedAt,
			}
			if finalEv.Status == "" {
				finalEv.Status = "failed"
				finalEv.Phase = "failed"
			}
			_ = writeSSEFrame("error", finalEv)
		}
		return
	}

	if err != nil {
		switch {
		case errors.Is(err, ErrReadOnlyExternalEngine):
			writeLocalModelsControlError(w, http.StatusForbidden, OMLXDegradeReasonReadOnlyExternalEngine, "External read-only attached oMLX instances cannot run local benchmarks through LingerX.")
		case errors.Is(err, ErrOMLXBusyActiveChat):
			writeLocalModelsControlError(w, http.StatusConflict, OMLXDegradeReasonBusyActiveChat, "Cannot start local benchmark while foreground chat or inference is active.")
		case errors.Is(err, ErrOMLXBenchAlreadyRunning):
			writeLocalModelsControlError(w, http.StatusConflict, OMLXDegradeReasonBenchAlreadyRunning, "A local benchmark is already running on this oMLX instance.")
		case errors.Is(err, ErrInvalidOMLXModelPathSegment):
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_model_id", "Invalid oMLX model identifier.")
		case errors.Is(err, ErrInvalidOMLXBenchParams):
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_bench_params", "Invalid benchmark parameters.")
		case errors.Is(err, ErrOMLXRedirectBlocked):
			writeLocalModelsControlError(w, http.StatusBadGateway, "upstream_redirect_blocked", "Refused upstream redirect from oMLX endpoint.")
		case errors.Is(err, ErrOMLXBenchStreamOverflow):
			writeLocalModelsControlError(w, http.StatusBadGateway, "bench_stream_overflow", "Upstream oMLX benchmark stream exceeded safety limits.")
		case errors.Is(err, errOMLXGenerationChanged), errors.Is(err, errOMLXProcessExited), errors.Is(err, errOMLXDeliberateStop):
			writeLocalModelsControlError(w, http.StatusConflict, "omlx_generation_changed", "Local oMLX restarted or stopped while benchmark was in flight.")
		default:
			writeLocalModelsControlError(w, http.StatusBadGateway, "bench_failed", "Local oMLX benchmark failed.")
		}
		return
	}

	slog.Info("local_models.omlx_bench_completed",
		"supported", res.Supported,
		"model_id", res.ModelID,
		"status", res.Status,
		"prefill_tok_s", res.PrefillTokS,
		"decode_tok_s", res.DecodeTokS,
	)
	writeBufferedOMLXWave2ControlOK(w, res)
}

func handleOMLXBenchCancel(w http.ResponseWriter, r *http.Request, opts OMLXWave2HTTPOptions) {
	var req OMLXBenchCancelRequest
	if st, code, msg := decodeSingleJSONObject(r.Body, 4096, &req, true); st != 0 {
		writeLocalModelsControlError(w, st, code, msg)
		return
	}
	if !validateOMLXBenchID(strings.TrimSpace(req.BenchID)) {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_bench_params", "Invalid bench_id parameter.")
		return
	}
	if !isAppleSiliconPlatform(opts.HostPlatform, opts.HostArch) {
		writeBufferedOMLXWave2ControlOK(w, OMLXBenchCancelResult{
			Supported: false,
			Reason:    OMLXDegradeReasonUnsupportedPlatform,
			Status:    "idle",
		})
		return
	}
	backend := resolveOMLXWave2HostBackend(opts)
	if backend == nil || strings.TrimSpace(backend.BaseURL()) == "" {
		writeBufferedOMLXWave2ControlOK(w, OMLXBenchCancelResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			Status:    "idle",
		})
		return
	}
	if !backend.CanAdminWrite() {
		writeLocalModelsControlError(
			w,
			http.StatusForbidden,
			OMLXDegradeReasonReadOnlyExternalEngine,
			"External read-only attached oMLX instances cannot cancel benchmarks through LingerX.",
		)
		return
	}
	res, err := backend.CancelBench(r.Context(), req.BenchID)
	if err != nil {
		switch {
		case errors.Is(err, ErrReadOnlyExternalEngine):
			writeLocalModelsControlError(w, http.StatusForbidden, OMLXDegradeReasonReadOnlyExternalEngine, "External read-only attached oMLX instances cannot cancel benchmarks through LingerX.")
		case errors.Is(err, ErrInvalidOMLXBenchParams):
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_bench_params", "Invalid bench_id parameter.")
		default:
			writeLocalModelsControlError(w, http.StatusBadGateway, "bench_cancel_failed", "Failed to cancel local oMLX benchmark.")
		}
		return
	}
	writeBufferedOMLXWave2ControlOK(w, res)
}

func handleOMLXUsage(w http.ResponseWriter, r *http.Request, opts OMLXWave2HTTPOptions) {
	query, valErr := parseStrictOMLXUsageQueryParams(r.URL.RawQuery)
	if valErr != nil {
		if errors.Is(valErr, ErrInvalidOMLXModelPathSegment) {
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_model_id", "Invalid oMLX model identifier.")
			return
		}
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_usage_query", "Unsupported or malformed usage query parameters; only single window, limit, and model_id parameters are allowed.")
		return
	}
	if !isAppleSiliconPlatform(opts.HostPlatform, opts.HostArch) {
		writeBufferedOMLXWave2ControlOK(w, OMLXUsageResult{
			Supported: false,
			Reason:    OMLXDegradeReasonUnsupportedPlatform,
			Window:    query.Window,
			Models:    []OMLXUsageModelSummary{},
			Buckets:   []OMLXUsageBucket{},
		})
		return
	}
	var (
		backend           *OMLXBackend
		unavailableReason string
	)
	if query.ModelID != "" {
		backend, unavailableReason = resolveOMLXWave2ModelOwner(opts, query.ModelID)
	} else {
		backend = resolveOMLXWave2HostBackend(opts)
		if backend == nil || backend.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(backend.BaseURL()) == "" {
			backend = nil
			unavailableReason = OMLXDegradeReasonNotRunning
		}
	}
	if backend == nil {
		if unavailableReason == "" {
			unavailableReason = OMLXDegradeReasonNotRunning
		}
		writeBufferedOMLXWave2ControlOK(w, OMLXUsageResult{
			Supported: false,
			Reason:    unavailableReason,
			Window:    query.Window,
			Models:    []OMLXUsageModelSummary{},
			Buckets:   []OMLXUsageBucket{},
		})
		return
	}
	res, err := backend.FetchUsage(r.Context(), query)
	if err != nil {
		if errors.Is(err, ErrOMLXRedirectBlocked) {
			writeLocalModelsControlError(w, http.StatusBadGateway, "upstream_redirect_blocked", "Refused upstream redirect from oMLX endpoint.")
			return
		}
		writeBufferedOMLXWave2ControlOK(w, OMLXUsageResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			Window:    query.Window,
			Models:    []OMLXUsageModelSummary{},
			Buckets:   []OMLXUsageBucket{},
		})
		return
	}
	// Privacy hard invariant: log only aggregate counters, never prompt/completion text.
	slog.Info("local_models.omlx_usage_fetched",
		"supported", res.Supported,
		"window", res.Window,
		"total_requests", res.TotalRequests,
		"buckets", len(res.Buckets),
	)
	writeBufferedOMLXWave2ControlOK(w, res)
}

func handleOMLXAliasModelAction(w http.ResponseWriter, r *http.Request, opts OMLXWave2HTTPOptions, action string) {
	var req OMLXAliasModelActionRequest
	if st, code, msg := decodeSingleJSONObject(r.Body, 4096, &req, false); st != 0 {
		writeLocalModelsControlError(w, st, code, msg)
		return
	}
	target := strings.TrimSpace(req.Alias)
	if target == "" {
		target = strings.TrimSpace(req.ModelID)
	}
	if !ValidOMLXAliasOrModelTarget(target) {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_model_id", "Invalid oMLX model identifier or semantic alias.")
		return
	}
	if !isAppleSiliconPlatform(opts.HostPlatform, opts.HostArch) {
		writeBufferedOMLXWave2ControlOK(w, OMLXAliasModelActionResult{
			Supported: false,
			Reason:    OMLXDegradeReasonUnsupportedPlatform,
			Action:    action,
			Target:    target,
		})
		return
	}
	backend := resolveOMLXWave2HostBackend(opts)
	if backend == nil || strings.TrimSpace(backend.BaseURL()) == "" {
		writeBufferedOMLXWave2ControlOK(w, OMLXAliasModelActionResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			Action:    action,
			Target:    target,
		})
		return
	}
	if !backend.CanAdminWrite() {
		writeLocalModelsControlError(
			w,
			http.StatusForbidden,
			OMLXDegradeReasonReadOnlyExternalEngine,
			"External read-only attached oMLX instances cannot load or unload models by alias through LingerX.",
		)
		return
	}
	var (
		res OMLXAliasModelActionResult
		err error
	)
	if action == "load" {
		res, err = backend.LoadModelByAlias(r.Context(), target)
	} else {
		res, err = backend.UnloadModelByAlias(r.Context(), target)
	}
	if err != nil {
		switch {
		case errors.Is(err, ErrReadOnlyExternalEngine):
			writeLocalModelsControlError(w, http.StatusForbidden, OMLXDegradeReasonReadOnlyExternalEngine, "External read-only attached oMLX instances cannot load or unload models by alias through LingerX.")
		case errors.Is(err, ErrInvalidOMLXModelPathSegment):
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_model_id", "Invalid oMLX model identifier or semantic alias.")
		case errors.Is(err, ErrOMLXRedirectBlocked):
			writeLocalModelsControlError(w, http.StatusBadGateway, "upstream_redirect_blocked", "Refused upstream redirect from oMLX endpoint.")
		case errors.Is(err, errOMLXGenerationChanged), errors.Is(err, errOMLXProcessExited), errors.Is(err, errOMLXDeliberateStop):
			writeLocalModelsControlError(w, http.StatusConflict, "omlx_generation_changed", "Local oMLX restarted or stopped while alias action was in flight.")
		default:
			writeLocalModelsControlError(w, http.StatusBadGateway, "omlx_alias_action_failed", "Local oMLX alias "+action+" request failed.")
		}
		return
	}
	writeBufferedOMLXWave2ControlOK(w, res)
}

func handleOMLXEmbeddingCapabilities(w http.ResponseWriter, r *http.Request, opts OMLXWave2HTTPOptions) {
	modelID := strings.TrimSpace(r.URL.Query().Get("model_id"))
	if modelID != "" && !ValidOMLXServedModelPathSegment(modelID) {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_model_id", "Invalid oMLX model identifier.")
		return
	}
	if !isAppleSiliconPlatform(opts.HostPlatform, opts.HostArch) {
		writeBufferedOMLXWave2ControlOK(w, OMLXEmbeddingCapabilitiesResult{
			Supported: false,
			Reason:    OMLXDegradeReasonUnsupportedPlatform,
			Models:    []OMLXEmbeddingCapability{},
		})
		return
	}
	var (
		backend           *OMLXBackend
		unavailableReason string
	)
	if modelID != "" {
		backend, unavailableReason = resolveOMLXWave2ModelOwner(opts, modelID)
	} else {
		backend = resolveOMLXWave2HostBackend(opts)
		if backend == nil || backend.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(backend.BaseURL()) == "" {
			backend = nil
			unavailableReason = OMLXDegradeReasonNotRunning
		}
	}
	if backend == nil {
		if unavailableReason == "" {
			unavailableReason = OMLXDegradeReasonNotRunning
		}
		writeBufferedOMLXWave2ControlOK(w, OMLXEmbeddingCapabilitiesResult{
			Supported: false,
			Reason:    unavailableReason,
			Models:    []OMLXEmbeddingCapability{},
		})
		return
	}
	res, err := backend.FetchEmbeddingCapabilities(r.Context(), modelID)
	if err != nil {
		if errors.Is(err, ErrOMLXRedirectBlocked) {
			writeLocalModelsControlError(w, http.StatusBadGateway, "upstream_redirect_blocked", "Refused upstream redirect from oMLX endpoint.")
			return
		}
		writeBufferedOMLXWave2ControlOK(w, OMLXEmbeddingCapabilitiesResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			Models:    []OMLXEmbeddingCapability{},
		})
		return
	}
	writeBufferedOMLXWave2ControlOK(w, res)
}
