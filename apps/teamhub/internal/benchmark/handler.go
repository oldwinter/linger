package benchmark

import (
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	// RouteSubmissions is the POST endpoint for opt-in anonymized benchmark submissions.
	RouteSubmissions = "/v0/local-benchmarks/submissions"
	// RouteLeaderboard is the GET endpoint for ranked Silicon Leaderboard views.
	RouteLeaderboard = "/v0/local-benchmarks/leaderboard"
	// RouteRecommendations is the GET endpoint for "Copy My Config" peer recommendations.
	RouteRecommendations = "/v0/local-benchmarks/recommendations"

	maxSubmissionBodyBytes = 64 << 10
)

// Handler exposes the Silicon Leaderboard & Peer Recommendation HTTP routes on Gin.
type Handler struct {
	service *Service
}

// NewHandler builds an HTTP Handler backed by service.
func NewHandler(service *Service) *Handler {
	if service == nil {
		service = NewService(nil)
	}
	return &Handler{service: service}
}

// RegisterRoutes mounts all local benchmark endpoints onto r so standalone
// callers or tests can attach the feature in a single call.
func (h *Handler) RegisterRoutes(r gin.IRouter) {
	r.POST(RouteSubmissions, h.HandleSubmit)
	r.GET(RouteLeaderboard, h.HandleLeaderboard)
	r.GET(RouteRecommendations, h.HandleRecommendations)
}

// HandleSubmit handles POST /v0/local-benchmarks/submissions.
func (h *Handler) HandleSubmit(c *gin.Context) {
	h.handleSubmit(c)
}

// HandleLeaderboard handles GET /v0/local-benchmarks/leaderboard.
func (h *Handler) HandleLeaderboard(c *gin.Context) {
	h.handleLeaderboard(c)
}

// HandleRecommendations handles GET /v0/local-benchmarks/recommendations.
func (h *Handler) HandleRecommendations(c *gin.Context) {
	h.handleRecommendations(c)
}

func (h *Handler) handleSubmit(c *gin.Context) {
	if c.Request.Body == nil {
		writeError(c, http.StatusBadRequest, string(ErrorCodeInvalidRequest), "request body is required")
		return
	}
	limited := io.LimitReader(c.Request.Body, maxSubmissionBodyBytes+1)
	raw, err := io.ReadAll(limited)
	if err != nil {
		writeError(c, http.StatusBadRequest, string(ErrorCodeInvalidRequest), "failed to read request body")
		return
	}
	if len(raw) > maxSubmissionBodyBytes {
		writeError(c, http.StatusRequestEntityTooLarge, string(ErrorCodeInvalidRequest), "submission payload exceeds size limit")
		return
	}

	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	// Strict decoding prevents unapproved fields such as prompts, completions, or hostnames.
	decoder.DisallowUnknownFields()

	var input SubmissionInput
	if err := decoder.Decode(&input); err != nil {
		writeError(c, http.StatusBadRequest, string(ErrorCodeInvalidRequest), "submission JSON is invalid or contains unsupported fields")
		return
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		writeError(c, http.StatusBadRequest, string(ErrorCodeInvalidRequest), "submission JSON must contain a single object")
		return
	}

	resp, err := h.service.Submit(c.Request.Context(), input)
	if err != nil {
		h.writeServiceError(c, err)
		return
	}
	c.JSON(http.StatusCreated, resp)
}

func (h *Handler) handleLeaderboard(c *gin.Context) {
	limit, ok := parseOptionalInt(c.Query("limit"))
	if !ok || limit < 0 {
		writeError(c, http.StatusBadRequest, string(ErrorCodeInvalidRequest), "limit must be a non-negative integer")
		return
	}
	offset, ok := parseOptionalInt(c.Query("offset"))
	if !ok || offset < 0 {
		writeError(c, http.StatusBadRequest, string(ErrorCodeInvalidRequest), "offset must be a non-negative integer")
		return
	}

	filter := LeaderboardFilter{
		Axis:          Axis(strings.ToLower(strings.TrimSpace(c.Query("axis")))),
		HardwareClass: HardwareClass(strings.ToLower(strings.TrimSpace(c.Query("hardware_class")))),
		ModelID:       strings.TrimSpace(c.Query("model_id")),
		Quant:         strings.TrimSpace(c.Query("quant")),
		Limit:         limit,
		Offset:        offset,
	}

	resp, err := h.service.Leaderboard(c.Request.Context(), filter)
	if err != nil {
		h.writeServiceError(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

func (h *Handler) handleRecommendations(c *gin.Context) {
	memGB, ok := parseOptionalUint64(c.Query("memory_gb"))
	if !ok {
		writeError(c, http.StatusBadRequest, string(ErrorCodeInvalidRequest), "memory_gb must be a non-negative integer")
		return
	}

	userDecode, ok := parseOptionalFloatPtr(c.Query("decode_tok_s"))
	if !ok {
		writeError(c, http.StatusBadRequest, string(ErrorCodeInvalidRequest), "decode_tok_s must be a valid number")
		return
	}
	userTPW, ok := parseOptionalFloatPtr(c.Query("tok_s_per_watt"))
	if !ok {
		writeError(c, http.StatusBadRequest, string(ErrorCodeInvalidRequest), "tok_s_per_watt must be a valid number")
		return
	}
	userBWEff, ok := parseOptionalFloatPtr(c.Query("bandwidth_efficiency_pct"))
	if !ok {
		writeError(c, http.StatusBadRequest, string(ErrorCodeInvalidRequest), "bandwidth_efficiency_pct must be a valid number")
		return
	}
	userStability, ok := parseOptionalFloatPtr(c.Query("stability_score"))
	if !ok {
		writeError(c, http.StatusBadRequest, string(ErrorCodeInvalidRequest), "stability_score must be a valid number")
		return
	}
	userJSON, ok := parseOptionalFloatPtr(c.Query("json_schema_compliance_pct"))
	if !ok {
		writeError(c, http.StatusBadRequest, string(ErrorCodeInvalidRequest), "json_schema_compliance_pct must be a valid number")
		return
	}
	userTool, ok := parseOptionalFloatPtr(c.Query("tool_call_fidelity_pct"))
	if !ok {
		writeError(c, http.StatusBadRequest, string(ErrorCodeInvalidRequest), "tool_call_fidelity_pct must be a valid number")
		return
	}
	userAgent, ok := parseOptionalFloatPtr(c.Query("agent_composite_score"))
	if !ok {
		writeError(c, http.StatusBadRequest, string(ErrorCodeInvalidRequest), "agent_composite_score must be a valid number")
		return
	}
	throttled := strings.EqualFold(strings.TrimSpace(c.Query("thermal_throttled")), "true")

	query := RecommendationQuery{
		GPUModel:                strings.TrimSpace(c.Query("gpu_model")),
		MemoryGB:                memGB,
		HardwareClass:           HardwareClass(strings.ToLower(strings.TrimSpace(c.Query("hardware_class")))),
		ModelID:                 strings.TrimSpace(c.Query("model_id")),
		UserDecodeTokS:          userDecode,
		UserToksPerWatt:         userTPW,
		UserBandwidthEffPct:     userBWEff,
		UserStabilityScore:      userStability,
		UserThermalThrottled:    throttled,
		UserJSONSchemaPct:       userJSON,
		UserToolFidelityPct:     userTool,
		UserAgentCompositeScore: userAgent,
	}

	resp, err := h.service.Recommendations(c.Request.Context(), query)
	if err != nil {
		h.writeServiceError(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

func (h *Handler) writeServiceError(c *gin.Context, err error) {
	var valErr *ValidationError
	if errors.As(err, &valErr) {
		var details []httpapi.ErrorDetail
		if valErr.Field != "" {
			details = []httpapi.ErrorDetail{
				{
					Field:  valErr.Field,
					Reason: valErr.Message,
				},
			}
		}
		writeErrorWithDetails(c, http.StatusBadRequest, string(valErr.Code), valErr.Message, details)
		return
	}
	writeError(c, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to process local benchmark request")
}

func writeError(c *gin.Context, status int, code, message string) {
	writeErrorWithDetails(c, status, code, message, nil)
}

func writeErrorWithDetails(c *gin.Context, status int, code, message string, details []httpapi.ErrorDetail) {
	requestID := ""
	if raw, ok := c.Get("request_id"); ok {
		if str, ok := raw.(string); ok {
			requestID = str
		}
	}
	if requestID == "" {
		requestID = idgen.New("req")
	}
	var detailsPtr *[]httpapi.ErrorDetail
	if len(details) > 0 {
		detailsPtr = &details
	}
	c.JSON(status, httpapi.ErrorResponse{
		Error: httpapi.Error{
			Code:      code,
			Message:   message,
			RequestId: requestID,
			Details:   detailsPtr,
		},
	})
}

func parseOptionalInt(raw string) (int, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, true
	}
	val, err := strconv.Atoi(trimmed)
	if err != nil {
		return 0, false
	}
	return val, true
}

func parseOptionalUint64(raw string) (uint64, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, true
	}
	val, err := strconv.ParseUint(trimmed, 10, 64)
	if err != nil {
		return 0, false
	}
	return val, true
}

func parseOptionalFloatPtr(raw string) (*float64, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, true
	}
	val, err := strconv.ParseFloat(trimmed, 64)
	if err != nil || math.IsNaN(val) || math.IsInf(val, 0) {
		return nil, false
	}
	return &val, true
}
