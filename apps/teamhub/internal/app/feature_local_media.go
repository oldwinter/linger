package app

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"math"
	"net/http"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localmedia"
	agentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const (
	localMediaMaxMultipartBytes = 20 << 20
	localMediaMaxMultipartParts = 32
	// 16 MiB base64 (~21.33 MiB) plus prompt and JSON envelope overhead.
	localMediaMaxJSONBytes = 24 << 20
)

// registerLocalMedia initializes the local multimodal media relay service.
func (a *App) registerLocalMedia(cfg config.Config, deps Deps) {
	if deps.LocalMedia != nil {
		a.localMedia = deps.LocalMedia
		return
	}
	a.localMedia = localmedia.NewService(localmedia.Config{
		GatewayURL:            cfg.LocalMedia.GatewayURL,
		GatewayToken:          cfg.LocalMedia.GatewayToken,
		GatewayComputerID:     cfg.LocalMedia.GatewayComputerID,
		GatewayDescriptorFile: cfg.LocalMedia.GatewayDescriptorFile,
	})
}

func (a *App) localMediaAgentRoutes() []contractRoute {
	return []contractRoute{
		route(http.MethodPost, "/api/agent/v1/computer/local-media/models", nil, a.listAgentLocalMediaModels),
		route(http.MethodPost, "/api/agent/v1/computer/local-media/images/generations", nil, a.generateAgentLocalMediaImage),
		route(http.MethodPost, "/api/agent/v1/computer/local-media/videos/generations", nil, a.generateAgentLocalMediaVideo),
		route(http.MethodPost, "/api/agent/v1/computer/local-media/jobs/:jobId", nil, a.getAgentLocalMediaJob),
		route(http.MethodGet, "/api/agent/v1/computer/local-media/artifacts/:artifactId", nil, a.downloadAgentLocalMediaArtifact),
	}
}

// registerLocalMediaRoutes mounts the authenticated Agent API routes for zero-cost
// local image and video generation backed by the co-located Local Computer Daemon.
func (a *App) registerLocalMediaRoutes(engine *gin.Engine) {
	for _, r := range a.localMediaAgentRoutes() {
		handlers := make([]gin.HandlerFunc, 0, 1+len(r.handlers))
		handlers = append(handlers, a.agentAPITarget)
		handlers = append(handlers, r.handlers...)
		engine.Handle(r.method, r.path, handlers...)
	}
}

func (a *App) localMediaService() *localmedia.Service {
	if a.localMedia != nil {
		return a.localMedia
	}
	return localmedia.NewService(localmedia.Config{})
}

func (a *App) authorizeLocalMediaAgent(c *gin.Context) (agentauth.Authorization, localmedia.OwnerScope, bool) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return agentauth.Authorization{}, localmedia.OwnerScope{}, false
	}
	ctx := c.Request.Context()
	if a.agentAuth == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, agentapi.AgentApiErrorCodeDependencyUnavailable, "Local media authorization is unavailable")
		return agentauth.Authorization{}, localmedia.OwnerScope{}, false
	}
	auth, err := a.agentAuth.Authorize(ctx, token, "generate_local_media")
	if a.writeAgentAuthError(c, "generate local media", err) {
		return agentauth.Authorization{}, localmedia.OwnerScope{}, false
	}
	if auth.IsReadOnlySweep() {
		a.writeReadOnlySweepForbidden(c)
		return agentauth.Authorization{}, localmedia.OwnerScope{}, false
	}
	if auth.Principal == nil {
		a.writeAgentAPIError(c, http.StatusForbidden, agentapi.AgentApiErrorCodeForbidden, "Local media generation requires an Agent identity")
		return agentauth.Authorization{}, localmedia.OwnerScope{}, false
	}
	computerID, ownerID, placeErr := a.resolveLocalMediaPlacement(ctx, auth.TenantID, auth.AgentActorID)
	if errors.Is(placeErr, pgx.ErrNoRows) ||
		(placeErr == nil && (strings.TrimSpace(computerID) == "" || (auth.UserArtifactOwnerActorID != "" && ownerID != auth.UserArtifactOwnerActorID))) {
		a.writeAgentAPIError(c, http.StatusForbidden, agentapi.AgentApiErrorCodeOperationForbidden, "Agent is not placed on an authorized owner Local Computer")
		return agentauth.Authorization{}, localmedia.OwnerScope{}, false
	}
	if placeErr != nil {
		a.logger.Error("read local media agent placement", "error", placeErr)
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, agentapi.AgentApiErrorCodeDependencyUnavailable, "Local media generation is temporarily unavailable")
		return agentauth.Authorization{}, localmedia.OwnerScope{}, false
	}
	scope := localmedia.OwnerScope{
		TenantID:   auth.TenantID,
		AgentID:    auth.AgentID,
		ComputerID: computerID,
	}
	return auth, scope, true
}

func (a *App) resolveLocalMediaPlacement(ctx context.Context, tenantID, agentActorID string) (computerID, ownerID string, err error) {
	if a.localMediaPlacement != nil {
		return a.localMediaPlacement(ctx, tenantID, agentActorID)
	}
	if a.agents == nil {
		return "", "", pgx.ErrNoRows
	}
	return a.agents.LocalComputerPlacement(ctx, tenantID, agentActorID)
}

type agentLocalMediaModelsRequest struct {
	Model      string `json:"model,omitempty"`
	OutputType string `json:"output_type,omitempty"`
}

func (a *App) listAgentLocalMediaModels(c *gin.Context) {
	_, scope, ok := a.authorizeLocalMediaAgent(c)
	if !ok {
		return
	}
	var req agentLocalMediaModelsRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if !a.decodeAgentRequest(c, &req) {
			return
		}
	}
	var (
		result localmedia.ModelsResponse
		err    error
	)
	if strings.TrimSpace(req.OutputType) != "" {
		result, err = a.localMediaService().ListModelsByType(c.Request.Context(), scope, req.OutputType, req.Model)
	} else {
		result, err = a.localMediaService().ListModels(c.Request.Context(), scope, req.Model)
	}
	if err != nil {
		a.writeLocalMediaError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}

type agentLocalMediaGenerateRequest struct {
	Model                string   `json:"model,omitempty"`
	Prompt               string   `json:"prompt"`
	NegativePrompt       string   `json:"negative_prompt,omitempty"`
	Width                int      `json:"width,omitempty"`
	Height               int      `json:"height,omitempty"`
	Steps                int      `json:"steps,omitempty"`
	Guidance             *float64 `json:"guidance,omitempty"`
	Seed                 *int64   `json:"seed,omitempty"`
	ReferenceImageBase64 string   `json:"reference_image_base64,omitempty"`
	DisallowSoftYield    bool     `json:"disallow_soft_yield,omitempty"`
}

func (a *App) generateAgentLocalMediaImage(c *gin.Context) {
	_, scope, ok := a.authorizeLocalMediaAgent(c)
	if !ok {
		return
	}
	req, parseOK := a.decodeLocalMediaGenerateRequest(c)
	if !parseOK {
		return
	}
	job, err := a.localMediaService().GenerateImage(c.Request.Context(), scope, req)
	if err != nil {
		a.writeLocalMediaError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, job)
}

type agentLocalMediaVideoGenerateRequest struct {
	Model             string   `json:"model,omitempty"`
	Prompt            string   `json:"prompt"`
	NegativePrompt    string   `json:"negative_prompt,omitempty"`
	Width             int      `json:"width,omitempty"`
	Height            int      `json:"height,omitempty"`
	FPS               int      `json:"fps,omitempty"`
	DurationSeconds   int      `json:"duration_seconds,omitempty"`
	NumFrames         int      `json:"num_frames,omitempty"`
	Steps             int      `json:"steps,omitempty"`
	Guidance          *float64 `json:"guidance,omitempty"`
	Seed              *int64   `json:"seed,omitempty"`
	DisallowSoftYield bool     `json:"disallow_soft_yield,omitempty"`
}

func (a *App) generateAgentLocalMediaVideo(c *gin.Context) {
	_, scope, ok := a.authorizeLocalMediaAgent(c)
	if !ok {
		return
	}
	var body agentLocalMediaVideoGenerateRequest
	if !a.decodeAgentRequest(c, &body) {
		return
	}
	job, err := a.localMediaService().GenerateVideo(c.Request.Context(), scope, localmedia.GenerateVideoRequest{
		Model:             body.Model,
		Prompt:            body.Prompt,
		NegativePrompt:    body.NegativePrompt,
		Width:             body.Width,
		Height:            body.Height,
		FPS:               body.FPS,
		DurationSeconds:   body.DurationSeconds,
		NumFrames:         body.NumFrames,
		Steps:             body.Steps,
		Guidance:          body.Guidance,
		Seed:              body.Seed,
		DisallowSoftYield: body.DisallowSoftYield,
	})
	// A missing video engine cannot start a job. Keep this distinct from
	// a lost daemon response, where the submission may already have run.
	if errors.Is(err, localmedia.ErrNotInstalled) {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, agentapi.AgentApiErrorCodeProviderUnavailable, "Local video generation is not installed")
		return
	}
	if err != nil {
		a.writeLocalMediaError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	statusCode := http.StatusAccepted
	if job.Status == "completed" {
		statusCode = http.StatusOK
	}
	c.JSON(statusCode, job)
}

func (a *App) getAgentLocalMediaJob(c *gin.Context) {
	_, scope, ok := a.authorizeLocalMediaAgent(c)
	if !ok {
		return
	}
	if !a.rejectEmptyAgentBodyExecutionClaims(c) {
		return
	}
	jobID := strings.TrimSpace(c.Param("jobId"))
	job, err := a.localMediaService().GetJob(c.Request.Context(), scope, jobID)
	if err != nil {
		a.writeLocalMediaError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, job)
}

func (a *App) downloadAgentLocalMediaArtifact(c *gin.Context) {
	_, scope, ok := a.authorizeLocalMediaAgent(c)
	if !ok {
		return
	}
	artifactID := strings.TrimSpace(c.Param("artifactId"))
	payload, err := a.localMediaService().DownloadArtifact(c.Request.Context(), scope, artifactID)
	if err != nil {
		a.writeLocalMediaError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("Content-Length", strconv.Itoa(len(payload.Data)))
	c.Data(http.StatusOK, payload.ContentType, payload.Data)
}

func (a *App) decodeLocalMediaGenerateRequest(c *gin.Context) (localmedia.GenerateImageRequest, bool) {
	if strings.EqualFold(c.ContentType(), "multipart/form-data") {
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, localMediaMaxMultipartBytes)
		mr, err := c.Request.MultipartReader()
		if err != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "Multipart local image generation request is invalid or exceeds the 20 MiB limit")
			return localmedia.GenerateImageRequest{}, false
		}
		var req localmedia.GenerateImageRequest
		partCount := 0
		for {
			part, nextErr := mr.NextPart()
			if errors.Is(nextErr, io.EOF) {
				break
			}
			if nextErr != nil {
				a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "Multipart local image generation request is invalid or exceeds the 20 MiB limit")
				return localmedia.GenerateImageRequest{}, false
			}
			partCount++
			if partCount > localMediaMaxMultipartParts {
				_ = part.Close()
				a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "Multipart local image generation request contains too many parts")
				return localmedia.GenerateImageRequest{}, false
			}
			name := part.FormName()
			if name == "image" {
				raw, readErr := io.ReadAll(io.LimitReader(part, localmedia.MaxReferenceImageBytes+1))
				_ = part.Close()
				if readErr != nil || len(raw) > localmedia.MaxReferenceImageBytes {
					a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "Reference image exceeds the 16 MiB limit")
					return localmedia.GenerateImageRequest{}, false
				}
				req.ReferenceImageBytes = raw
				continue
			}
			rawVal, readErr := io.ReadAll(io.LimitReader(part, localmedia.MaxPromptLength+1))
			_ = part.Close()
			if readErr != nil || len(rawVal) > localmedia.MaxPromptLength {
				a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "Multipart form field exceeds the allowed size limit")
				return localmedia.GenerateImageRequest{}, false
			}
			val := strings.TrimSpace(string(rawVal))
			switch name {
			case "model":
				req.Model = val
			case "prompt":
				req.Prompt = string(rawVal)
			case "negative_prompt":
				req.NegativePrompt = string(rawVal)
			case "width":
				if val != "" {
					v, convErr := strconv.Atoi(val)
					if convErr != nil {
						a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "width must be an integer")
						return localmedia.GenerateImageRequest{}, false
					}
					req.Width = v
				}
			case "height":
				if val != "" {
					v, convErr := strconv.Atoi(val)
					if convErr != nil {
						a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "height must be an integer")
						return localmedia.GenerateImageRequest{}, false
					}
					req.Height = v
				}
			case "steps":
				if val != "" {
					v, convErr := strconv.Atoi(val)
					if convErr != nil {
						a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "steps must be an integer")
						return localmedia.GenerateImageRequest{}, false
					}
					req.Steps = v
				}
			case "guidance":
				if val != "" {
					v, convErr := strconv.ParseFloat(val, 64)
					if convErr != nil || math.IsNaN(v) || math.IsInf(v, 0) {
						a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "guidance must be a finite number")
						return localmedia.GenerateImageRequest{}, false
					}
					req.Guidance = &v
				}
			case "seed":
				if val != "" {
					v, convErr := strconv.ParseInt(val, 10, 64)
					if convErr != nil {
						a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "seed must be an integer")
						return localmedia.GenerateImageRequest{}, false
					}
					req.Seed = &v
				}
			}
		}
		return req, true
	}

	var body agentLocalMediaGenerateRequest
	limited := http.MaxBytesReader(c.Writer, c.Request.Body, localMediaMaxJSONBytes)
	if err := decodeStrictJSON(limited, &body, "request body must contain one JSON object"); err != nil {
		if a.writeAgentExecutionClaimError(c, err) {
			return localmedia.GenerateImageRequest{}, false
		}
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "Reference image exceeds the 16 MiB limit")
			return localmedia.GenerateImageRequest{}, false
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidRequest, "Agent request is invalid")
		return localmedia.GenerateImageRequest{}, false
	}
	var refBytes []byte
	if b64 := strings.TrimSpace(body.ReferenceImageBase64); b64 != "" {
		if base64.StdEncoding.DecodedLen(len(b64)) > localmedia.MaxReferenceImageBytes+4 {
			a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "Reference image exceeds the 16 MiB limit")
			return localmedia.GenerateImageRequest{}, false
		}
		decoded, err := base64.StdEncoding.DecodeString(b64)
		if err != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "reference_image_base64 must be valid base64")
			return localmedia.GenerateImageRequest{}, false
		}
		if len(decoded) > localmedia.MaxReferenceImageBytes {
			a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, "Reference image exceeds the 16 MiB limit")
			return localmedia.GenerateImageRequest{}, false
		}
		refBytes = decoded
	}
	return localmedia.GenerateImageRequest{
		Model:               body.Model,
		Prompt:              body.Prompt,
		NegativePrompt:      body.NegativePrompt,
		Width:               body.Width,
		Height:              body.Height,
		Steps:               body.Steps,
		Guidance:            body.Guidance,
		Seed:                body.Seed,
		ReferenceImageBytes: refBytes,
		DisallowSoftYield:   body.DisallowSoftYield,
	}, true
}

func (a *App) writeLocalMediaError(c *gin.Context, err error) {
	var upstream *localmedia.UpstreamError
	msg := err.Error()
	if errors.As(err, &upstream) && strings.TrimSpace(upstream.Message) != "" {
		msg = upstream.Message
	}
	switch {
	case errors.Is(err, localmedia.ErrInvalidInput):
		a.writeAgentAPIError(c, http.StatusBadRequest, agentapi.AgentApiErrorCodeInvalidInput, msg)
	case errors.Is(err, localmedia.ErrNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, agentapi.AgentApiErrorCodeNotFound, "Local media resource was not found")
	case errors.Is(err, localmedia.ErrBudgetExceeded):
		a.writeAgentAPIError(c, http.StatusConflict, agentapi.AgentApiErrorCodeOperationForbidden, msg)
	case errors.Is(err, localmedia.ErrTooManyRequests):
		a.writeAgentAPIError(c, http.StatusTooManyRequests, agentapi.AgentApiErrorCodeProviderRateLimited, msg)
	case errors.Is(err, localmedia.ErrNotInstalled), errors.Is(err, localmedia.ErrUnavailable), errors.Is(err, localmedia.ErrComputerMismatch):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, agentapi.AgentApiErrorCodeDependencyUnavailable, msg)
	default:
		a.logger.Warn("local media relay failed", "error", err)
		a.writeAgentAPIError(c, http.StatusBadGateway, agentapi.AgentApiErrorCodeDependencyUnavailable, msg)
	}
}
