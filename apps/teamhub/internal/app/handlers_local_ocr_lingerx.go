package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localmedia"
	agentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	// Control-plane JSON cap: 2.5 MiB raw image (~3.33 MiB base64) plus JSON envelope.
	localOcrControlPlaneMaxJSONBytes = 4 << 20
	// Agent API caps: up to 12 MiB image via multipart or ~16 MiB base64 JSON.
	localOcrAgentMaxMultipartBytes = 14 << 20
	localOcrAgentMaxMultipartParts = 16
	localOcrAgentMaxJSONBytes      = 17 << 20
)

// runLocalComputerOcr handles Web UI owner live OCR testing:
// POST /v0/tenants/:tenantId/local-computers/:computerId/local-models/ocr
func (a *App) runLocalComputerOcr(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "local_computer_offline", "This computer is offline.")
		return
	}
	if c.Request.Body == nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Local OCR request payload is required.")
		return
	}

	var req httpapi.LocalOcrRequest
	limited := http.MaxBytesReader(c.Writer, c.Request.Body, localOcrControlPlaneMaxJSONBytes)
	if err := decodeStrictJSON(limited, &req, "Invalid local OCR request payload."); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Image payload exceeds the 2.5 MiB live-test limit.")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid local OCR request payload.")
		return
	}

	rawBytes, tooLarge, err := decodeBase64OCRPayload(req.ImageBase64, localmedia.MaxOCRControlPlaneImageBytes)
	if tooLarge {
		a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Image exceeds the 2.5 MiB live-test limit.")
		return
	}
	if err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	model := ""
	if req.Model != nil {
		model = *req.Model
	}
	validated, err := localmedia.ValidateOCRRequest(localmedia.OCRRequest{
		ImageBytes: rawBytes,
		Model:      model,
	}, localmedia.MaxOCRControlPlaneImageBytes)
	if err != nil {
		if errors.Is(err, localmedia.ErrPayloadTooLarge) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Image exceeds the 2.5 MiB live-test limit.")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}

	payload := map[string]any{
		"image_base64": base64.StdEncoding.EncodeToString(validated.ImageBytes),
		"mime_type":    validated.MimeType,
		"model":        validated.Model,
	}
	raw, err := a.dispatchLocalGatewayControlWithTimeout(
		c.Request.Context(),
		computer,
		"local_ocr",
		payload,
		localmedia.DefaultOCRTimeout,
	)
	if err != nil {
		var upErr *localGatewayUpstreamError
		if errors.As(err, &upErr) && isUnsupportedLocalGatewayDaemonError(upErr) {
			a.writeError(c, http.StatusConflict, "local_ocr_unsupported", "Update LingerX on this computer to run local OCR.")
			return
		}
		a.writeLocalGatewayError(c, err)
		return
	}

	resp := projectLocalOcrResponse(raw, validated.Model)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) authorizeLocalOcrAgent(c *gin.Context) (agentauth.Authorization, localmedia.OwnerScope, string, bool) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return agentauth.Authorization{}, localmedia.OwnerScope{}, "", false
	}
	ctx := c.Request.Context()
	if a.agentAuth == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, agentapi.AgentApiErrorCodeDependencyUnavailable, "Local OCR authorization is unavailable")
		return agentauth.Authorization{}, localmedia.OwnerScope{}, "", false
	}
	auth, err := a.agentAuth.Authorize(ctx, token, "run_local_ocr")
	if a.writeAgentAuthError(c, "run local ocr", err) {
		return agentauth.Authorization{}, localmedia.OwnerScope{}, "", false
	}
	if auth.Principal == nil {
		a.writeAgentAPIError(c, http.StatusForbidden, agentapi.AgentApiErrorCodeForbidden, "Local OCR requires an Agent identity")
		return agentauth.Authorization{}, localmedia.OwnerScope{}, "", false
	}
	computerID, ownerID, placeErr := a.resolveLocalMediaPlacement(ctx, auth.TenantID, auth.AgentActorID)
	if errors.Is(placeErr, pgx.ErrNoRows) ||
		(placeErr == nil && (strings.TrimSpace(computerID) == "" || (auth.UserArtifactOwnerActorID != "" && ownerID != auth.UserArtifactOwnerActorID))) {
		a.writeAgentAPIError(c, http.StatusForbidden, agentapi.AgentApiErrorCodeOperationForbidden, "Agent is not placed on an authorized owner Local Computer")
		return agentauth.Authorization{}, localmedia.OwnerScope{}, "", false
	}
	if placeErr != nil {
		a.logger.Error("read local ocr agent placement", "error", placeErr)
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, agentapi.AgentApiErrorCodeDependencyUnavailable, "Local OCR is temporarily unavailable")
		return agentauth.Authorization{}, localmedia.OwnerScope{}, "", false
	}
	scope := localmedia.OwnerScope{
		TenantID:   auth.TenantID,
		AgentID:    auth.AgentID,
		ComputerID: computerID,
	}
	return auth, scope, ownerID, true
}

type agentLocalOcrJSONRequest struct {
	ImageBase64 string `json:"image_base64"`
	MimeType    string `json:"mime_type,omitempty"`
	Model       string `json:"model,omitempty"`
}

// runAgentLocalOcr handles Agent API local OCR calls:
// POST /api/agent/v1/computer/local-ocr
func (a *App) runAgentLocalOcr(c *gin.Context) {
	auth, scope, ownerID, ok := a.authorizeLocalOcrAgent(c)
	if !ok {
		return
	}
	req, parseOK := a.decodeAgentLocalOcrRequest(c)
	if !parseOK {
		return
	}
	validated, err := localmedia.ValidateOCRRequest(req, localmedia.MaxOCRImageBytes)
	if err != nil {
		if errors.Is(err, localmedia.ErrPayloadTooLarge) {
			a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, agentapi.AgentApiErrorCodeInvalidInput, err.Error())
			return
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, err.Error())
		return
	}

	result, err := a.localMediaService().RunOCR(c.Request.Context(), scope, validated)
	if err != nil {
		// Route over the Runner Gateway targeting scope.ComputerID whenever:
		//  - the co-located local media gateway belongs to a different computer
		//    (ErrComputerMismatch — never misroute computer B onto local computer A), OR
		//  - the co-located loopback gateway is not configured / unreachable (ErrUnavailable).
		if errors.Is(err, localmedia.ErrComputerMismatch) || errors.Is(err, localmedia.ErrUnavailable) {
			if len(validated.ImageBytes) > localmedia.MaxOCRControlPlaneImageBytes {
				a.writeAgentAPIError(
					c,
					http.StatusRequestEntityTooLarge,
					agentapi.AgentApiErrorCodeInvalidInput,
					"Image exceeds the 2.5 MiB remote Local Computer OCR transfer limit; resize or run directly on the target computer.",
				)
				return
			}
			if strings.TrimSpace(a.cfg.NodeServicesURL) != "" &&
				strings.TrimSpace(a.cfg.NodeServicesInternalToken) != "" &&
				strings.TrimSpace(ownerID) != "" {
				computer := agentruntimestate.LocalComputer{
					ComputerID: scope.ComputerID,
					Owner: agentruntimestate.LocalComputerOwner{
						TenantID:     auth.TenantID,
						OwnerActorID: ownerID,
					},
				}
				raw, ctrlErr := a.dispatchLocalGatewayControlWithTimeout(
					c.Request.Context(),
					computer,
					"local_ocr",
					map[string]any{
						"image_base64": base64.StdEncoding.EncodeToString(validated.ImageBytes),
						"mime_type":    validated.MimeType,
						"model":        validated.Model,
					},
					localmedia.DefaultOCRTimeout,
				)
				if ctrlErr == nil {
					projected := projectLocalOcrResponse(raw, validated.Model)
					c.Header("Cache-Control", "no-store")
					c.JSON(http.StatusOK, projected)
					return
				}
				a.writeAgentLocalOcrGatewayError(c, ctrlErr)
				return
			}
			if errors.Is(err, localmedia.ErrComputerMismatch) {
				a.writeAgentAPIError(
					c,
					http.StatusServiceUnavailable,
					agentapi.AgentApiErrorCodeDependencyUnavailable,
					"Target Local Computer requires Runner Gateway routing, which is unavailable.",
				)
				return
			}
		}
		a.writeAgentLocalOcrMediaError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}

func (a *App) decodeAgentLocalOcrRequest(c *gin.Context) (localmedia.OCRRequest, bool) {
	if strings.EqualFold(c.ContentType(), "multipart/form-data") {
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, localOcrAgentMaxMultipartBytes)
		mr, err := c.Request.MultipartReader()
		if err != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "Multipart local OCR request is invalid or exceeds the 12 MiB limit")
			return localmedia.OCRRequest{}, false
		}
		var req localmedia.OCRRequest
		partCount := 0
		for {
			part, nextErr := mr.NextPart()
			if errors.Is(nextErr, io.EOF) {
				break
			}
			if nextErr != nil {
				a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "Multipart local OCR request is invalid or exceeds the 12 MiB limit")
				return localmedia.OCRRequest{}, false
			}
			partCount++
			if partCount > localOcrAgentMaxMultipartParts {
				_ = part.Close()
				a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "Multipart local OCR request contains too many parts")
				return localmedia.OCRRequest{}, false
			}
			name := part.FormName()
			if name == "image" {
				raw, readErr := io.ReadAll(io.LimitReader(part, localmedia.MaxOCRImageBytes+1))
				_ = part.Close()
				if readErr != nil || len(raw) > localmedia.MaxOCRImageBytes {
					a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, agentapi.AgentApiErrorCodeInvalidInput, "OCR image exceeds the 12 MiB limit")
					return localmedia.OCRRequest{}, false
				}
				req.ImageBytes = raw
				continue
			}
			rawVal, readErr := io.ReadAll(io.LimitReader(part, 512))
			_ = part.Close()
			if readErr != nil {
				a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "Multipart form field is invalid")
				return localmedia.OCRRequest{}, false
			}
			switch name {
			case "model":
				req.Model = strings.TrimSpace(string(rawVal))
			case "mime_type":
				req.MimeType = strings.TrimSpace(string(rawVal))
			}
		}
		return req, true
	}

	if c.Request.Body == nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidRequest, "Agent request body is required")
		return localmedia.OCRRequest{}, false
	}
	var body agentLocalOcrJSONRequest
	limited := http.MaxBytesReader(c.Writer, c.Request.Body, localOcrAgentMaxJSONBytes)
	if err := decodeStrictJSON(limited, &body, "request body must contain one JSON object"); err != nil {
		if a.writeAgentExecutionClaimError(c, err) {
			return localmedia.OCRRequest{}, false
		}
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, agentapi.AgentApiErrorCodeInvalidInput, "OCR image exceeds the 12 MiB limit")
			return localmedia.OCRRequest{}, false
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidRequest, "Agent request is invalid")
		return localmedia.OCRRequest{}, false
	}
	rawBytes, tooLarge, err := decodeBase64OCRPayload(body.ImageBase64, localmedia.MaxOCRImageBytes)
	if tooLarge {
		a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, agentapi.AgentApiErrorCodeInvalidInput, "OCR image exceeds the 12 MiB limit")
		return localmedia.OCRRequest{}, false
	}
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, err.Error())
		return localmedia.OCRRequest{}, false
	}
	return localmedia.OCRRequest{
		ImageBytes: rawBytes,
		MimeType:   body.MimeType,
		Model:      body.Model,
	}, true
}

func (a *App) writeAgentLocalOcrMediaError(c *gin.Context, err error) {
	var upstream *localmedia.UpstreamError
	msg := err.Error()
	if errors.As(err, &upstream) && strings.TrimSpace(upstream.Message) != "" {
		msg = upstream.Message
	}
	switch {
	case errors.Is(err, localmedia.ErrAirgapBlocked):
		reason := agentapi.AgentApiErrorDetailsReasonAirgapBlocked
		a.writeAgentAPIErrorWithDetails(
			c,
			http.StatusConflict,
			agentapi.AgentApiErrorCodeOperationForbidden,
			msg,
			&agentapi.AgentApiErrorDetails{Reason: &reason},
		)
	case errors.Is(err, localmedia.ErrPayloadTooLarge):
		a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, agentapi.AgentApiErrorCodeInvalidInput, msg)
	case errors.Is(err, localmedia.ErrTimeout), errors.Is(err, context.DeadlineExceeded):
		a.writeAgentAPIError(c, http.StatusGatewayTimeout, agentapi.AgentApiErrorCodeDependencyUnavailable, msg)
	default:
		a.writeLocalMediaError(c, err)
	}
}

func (a *App) writeAgentLocalOcrGatewayError(c *gin.Context, err error) {
	var upErr *localGatewayUpstreamError
	if errors.As(err, &upErr) {
		switch upErr.Status {
		case http.StatusBadRequest:
			a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, upErr.Message)
		case http.StatusRequestEntityTooLarge:
			a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, agentapi.AgentApiErrorCodeInvalidInput, upErr.Message)
		case http.StatusConflict:
			if upErr.Code == "AIRGAP_BLOCKED" {
				reason := agentapi.AgentApiErrorDetailsReasonAirgapBlocked
				a.writeAgentAPIErrorWithDetails(
					c,
					http.StatusConflict,
					agentapi.AgentApiErrorCodeOperationForbidden,
					upErr.Message,
					&agentapi.AgentApiErrorDetails{Reason: &reason},
				)
				return
			}
			a.writeAgentAPIError(c, http.StatusConflict, agentapi.AgentApiErrorCodeDependencyUnavailable, upErr.Message)
		case http.StatusServiceUnavailable:
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, agentapi.AgentApiErrorCodeDependencyUnavailable, upErr.Message)
		case http.StatusGatewayTimeout:
			a.writeAgentAPIError(c, http.StatusGatewayTimeout, agentapi.AgentApiErrorCodeDependencyUnavailable, upErr.Message)
		default:
			a.writeAgentAPIError(c, http.StatusBadGateway, agentapi.AgentApiErrorCodeDependencyUnavailable, upErr.Message)
		}
		return
	}
	if errors.Is(err, context.DeadlineExceeded) {
		a.writeAgentAPIError(c, http.StatusGatewayTimeout, agentapi.AgentApiErrorCodeDependencyUnavailable, "Local OCR request timed out")
		return
	}
	a.writeAgentAPIError(c, http.StatusBadGateway, agentapi.AgentApiErrorCodeDependencyUnavailable, "Local OCR execution failed")
}

func decodeBase64OCRPayload(raw string, maxBytes int) ([]byte, bool, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, false, errors.New("image_base64 is required")
	}
	if strings.HasPrefix(trimmed, "data:") {
		idx := strings.Index(trimmed, ",")
		if idx < 0 || !strings.Contains(strings.ToLower(trimmed[:idx]), ";base64") {
			return nil, false, errors.New("image_base64 data URI must use base64 encoding")
		}
		trimmed = strings.TrimSpace(trimmed[idx+1:])
	}
	if base64.StdEncoding.DecodedLen(len(trimmed)) > maxBytes+4 {
		return nil, true, errors.New("image payload exceeds size limit")
	}
	decoded, err := base64.StdEncoding.DecodeString(trimmed)
	if err != nil {
		decoded, err = base64.RawStdEncoding.DecodeString(trimmed)
		if err != nil {
			return nil, false, errors.New("image_base64 must be valid base64")
		}
	}
	if len(decoded) > maxBytes {
		return nil, true, errors.New("image payload exceeds size limit")
	}
	return decoded, false, nil
}

func projectLocalOcrResponse(raw map[string]any, fallbackModel string) httpapi.LocalOcrResponse {
	text := localAiTrimmedString(raw, "text", 200000)
	provider := localAiTrimmedString(raw, "provider", 64)
	if provider == "" {
		provider = "CPUExecutionProvider"
	}
	model := localAiTrimmedString(raw, "model", 128)
	if model == "" {
		model = fallbackModel
	}
	latency := localOcrFloat64(raw, "latency_ms")
	if latency < 0 {
		latency = 0
	}
	lines := make([]httpapi.LocalOcrLine, 0)
	if rawLines, ok := raw["lines"].([]any); ok {
		for _, item := range rawLines {
			if len(lines) >= 2000 {
				break
			}
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			conf := float32(localOcrFloat64(m, "confidence"))
			if conf < 0 {
				conf = 0
			} else if conf > 1 {
				conf = 1
			}
			box := make([][]float32, 0, 4)
			if rawBox, ok := m["box"].([]any); ok {
				for _, ptRaw := range rawBox {
					if len(box) >= 8 {
						break
					}
					pt, ok := ptRaw.([]any)
					if !ok || len(pt) != 2 {
						continue
					}
					x, okX := jsonNumberToFloat64(pt[0])
					y, okY := jsonNumberToFloat64(pt[1])
					if !okX || !okY {
						continue
					}
					box = append(box, []float32{float32(x), float32(y)})
				}
			}
			lines = append(lines, httpapi.LocalOcrLine{
				Text:       localAiTrimmedString(m, "text", 4000),
				Confidence: conf,
				Box:        box,
			})
		}
	}
	return httpapi.LocalOcrResponse{
		Text:      text,
		Lines:     lines,
		LatencyMs: float32(latency),
		Provider:  provider,
		Model:     model,
	}
}

func localOcrFloat64(m map[string]any, key string) float64 {
	v, ok := jsonNumberToFloat64(m[key])
	if !ok {
		return 0
	}
	return v
}

func jsonNumberToFloat64(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case float32:
		return float64(n), true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	default:
		return 0, false
	}
}
