package app

import (
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/inferencepool"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const maxInferenceGatewayBodyBytes = 8 << 20

func toAPIInferenceNode(n ent.InferenceNode) httpapi.EnterpriseInferenceNode {
	models := n.Models
	if models == nil {
		models = []string{}
	}
	hw := n.HardwareInfo
	if hw == nil {
		hw = map[string]any{}
	}
	return httpapi.EnterpriseInferenceNode{
		Id:                n.ID,
		OrgId:             n.OrgID,
		TenantId:          n.TenantID,
		Name:              n.Name,
		EndpointUrl:       n.EndpointURL,
		ProviderKind:      httpapi.EnterpriseInferenceProviderKind(n.ProviderKind),
		HasApiKey:         n.HasAPIKey,
		Models:            models,
		Weight:            n.Weight,
		MaxConcurrency:    n.MaxConcurrency,
		Status:            httpapi.EnterpriseInferenceNodeStatus(n.Status),
		HealthStatus:      httpapi.EnterpriseInferenceHealthStatus(n.HealthStatus),
		LastHealthCheckAt: n.LastHealthCheckAt,
		LastLatencyMs:     n.LastLatencyMs,
		LastError:         n.LastError,
		HardwareInfo:      hw,
		CreatedAt:         n.CreatedAt,
		UpdatedAt:         n.UpdatedAt,
	}
}

func toAPIInferenceQuota(q ent.InferenceQuota) httpapi.EnterpriseInferenceQuota {
	models := q.AllowedModels
	if models == nil {
		models = []string{}
	}
	return httpapi.EnterpriseInferenceQuota{
		Id:                    q.ID,
		OrgId:                 q.OrgID,
		TenantId:              q.TenantID,
		ScopeType:             httpapi.EnterpriseInferenceQuotaScope(q.ScopeType),
		ScopeId:               q.ScopeID,
		DailyTokenLimit:       q.DailyTokenLimit,
		MonthlyTokenLimit:     q.MonthlyTokenLimit,
		DailyRequestLimit:     q.DailyRequestLimit,
		MaxConcurrentRequests: q.MaxConcurrentRequests,
		AllowedModels:         models,
		Enabled:               q.Enabled,
		CreatedAt:             q.CreatedAt,
		UpdatedAt:             q.UpdatedAt,
	}
}

func toAPIInferenceToken(t ent.InferenceToken) httpapi.EnterpriseInferenceToken {
	models := t.AllowedModels
	if models == nil {
		models = []string{}
	}
	out := httpapi.EnterpriseInferenceToken{
		Id:            t.ID,
		OrgId:         t.OrgID,
		TenantId:      t.TenantID,
		AccountId:     t.AccountID,
		Label:         t.Label,
		TokenPrefix:   t.TokenPrefix,
		AllowedModels: models,
		ExpiresAt:     t.ExpiresAt,
		LastUsedAt:    t.LastUsedAt,
		RevokedAt:     t.RevokedAt,
		CreatedAt:     t.CreatedAt,
	}
	if t.RevokedReason != "" {
		v := t.RevokedReason
		out.RevokedReason = &v
	}
	return out
}

func toAPIInferenceUsageRecord(r ent.InferenceUsageDaily) httpapi.EnterpriseInferenceUsageDailyRecord {
	return httpapi.EnterpriseInferenceUsageDailyRecord{
		OrgId:            r.OrgID,
		TenantId:         r.TenantID,
		UsageDate:        r.UsageDate.UTC().Format("2006-01-02"),
		AccountId:        r.AccountID,
		NodeId:           r.NodeID,
		Model:            r.Model,
		RequestCount:     r.RequestCount,
		ErrorCount:       r.ErrorCount,
		PromptTokens:     r.PromptTokens,
		CompletionTokens: r.CompletionTokens,
		TotalTokens:      r.TotalTokens,
		TotalLatencyMs:   r.TotalLatencyMs,
		UpdatedAt:        r.UpdatedAt,
	}
}

func (a *App) listEnterpriseInferenceNodes(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	res, err := a.enterprise.ListInferenceNodes(c.Request.Context(), tenantID)
	if err != nil {
		a.writeEnterpriseError(c, "list enterprise inference nodes", err)
		return
	}
	nodes := make([]httpapi.EnterpriseInferenceNode, 0, len(res.Nodes))
	for _, n := range res.Nodes {
		nodes = append(nodes, toAPIInferenceNode(n))
	}
	c.JSON(http.StatusOK, httpapi.EnterpriseInferenceNodeListResponse{
		MaxInferenceNodes: res.MaxInferenceNodes,
		Nodes:             nodes,
	})
}

func (a *App) createEnterpriseInferenceNode(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	var req httpapi.CreateEnterpriseInferenceNodeRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must contain a valid inference node")
		return
	}
	in := ent.CreateInferenceNodeInput{
		Name:         req.Name,
		EndpointURL:  req.EndpointUrl,
		ProviderKind: string(req.ProviderKind),
	}
	if req.ApiKey != nil {
		in.APIKey = *req.ApiKey
	}
	if req.Models != nil {
		in.Models = *req.Models
	}
	if req.Weight != nil {
		in.Weight = *req.Weight
	}
	if req.MaxConcurrency != nil {
		in.MaxConcurrency = *req.MaxConcurrency
	}
	if req.Status != nil {
		in.Status = string(*req.Status)
	}
	if req.HardwareInfo != nil {
		in.HardwareInfo = *req.HardwareInfo
	}
	created, err := a.enterprise.CreateInferenceNode(c.Request.Context(), tenantID, in, enterpriseActorFromContext(c))
	if err != nil {
		a.writeEnterpriseError(c, "create enterprise inference node", err)
		return
	}
	c.JSON(http.StatusCreated, toAPIInferenceNode(created))
}

func (a *App) updateEnterpriseInferenceNode(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	var req httpapi.UpdateEnterpriseInferenceNodeRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must contain a valid inference node update")
		return
	}
	in := ent.UpdateInferenceNodeInput{
		Name:           req.Name,
		EndpointURL:    req.EndpointUrl,
		APIKey:         req.ApiKey,
		Models:         req.Models,
		Weight:         req.Weight,
		MaxConcurrency: req.MaxConcurrency,
		HardwareInfo:   req.HardwareInfo,
	}
	if req.ProviderKind != nil {
		v := string(*req.ProviderKind)
		in.ProviderKind = &v
	}
	if req.Status != nil {
		v := string(*req.Status)
		in.Status = &v
	}
	updated, err := a.enterprise.UpdateInferenceNode(c.Request.Context(), tenantID, c.Param("nodeId"), in, enterpriseActorFromContext(c))
	if err != nil {
		a.writeEnterpriseError(c, "update enterprise inference node", err)
		return
	}
	c.JSON(http.StatusOK, toAPIInferenceNode(updated))
}

func (a *App) deleteEnterpriseInferenceNode(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	if err := a.enterprise.DeleteInferenceNode(c.Request.Context(), tenantID, c.Param("nodeId"), enterpriseActorFromContext(c)); err != nil {
		a.writeEnterpriseError(c, "delete enterprise inference node", err)
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) listEnterpriseInferenceQuotas(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	quotas, err := a.enterprise.ListInferenceQuotas(c.Request.Context(), tenantID)
	if err != nil {
		a.writeEnterpriseError(c, "list enterprise inference quotas", err)
		return
	}
	out := make([]httpapi.EnterpriseInferenceQuota, 0, len(quotas))
	for _, q := range quotas {
		out = append(out, toAPIInferenceQuota(q))
	}
	c.JSON(http.StatusOK, httpapi.EnterpriseInferenceQuotaListResponse{Quotas: out})
}

func (a *App) upsertEnterpriseInferenceQuota(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	var req httpapi.UpsertEnterpriseInferenceQuotaRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must contain a valid inference quota")
		return
	}
	in := ent.UpsertInferenceQuotaInput{
		ScopeType: string(req.ScopeType),
		ScopeID:   req.ScopeId,
		Enabled:   true,
	}
	if req.DailyTokenLimit != nil {
		in.DailyTokenLimit = *req.DailyTokenLimit
	}
	if req.MonthlyTokenLimit != nil {
		in.MonthlyTokenLimit = *req.MonthlyTokenLimit
	}
	if req.DailyRequestLimit != nil {
		in.DailyRequestLimit = *req.DailyRequestLimit
	}
	if req.MaxConcurrentRequests != nil {
		in.MaxConcurrentRequests = *req.MaxConcurrentRequests
	}
	if req.AllowedModels != nil {
		in.AllowedModels = *req.AllowedModels
	}
	if req.Enabled != nil {
		in.Enabled = *req.Enabled
	}
	saved, err := a.enterprise.UpsertInferenceQuota(c.Request.Context(), tenantID, in, enterpriseActorFromContext(c))
	if err != nil {
		a.writeEnterpriseError(c, "upsert enterprise inference quota", err)
		return
	}
	c.JSON(http.StatusOK, toAPIInferenceQuota(saved))
}

func (a *App) deleteEnterpriseInferenceQuota(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	if err := a.enterprise.DeleteInferenceQuota(c.Request.Context(), tenantID, c.Param("quotaId"), enterpriseActorFromContext(c)); err != nil {
		a.writeEnterpriseError(c, "delete enterprise inference quota", err)
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) listEnterpriseInferenceTokens(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.ListEnterpriseInferenceTokensParams](c)
	p := currentPrincipal(c)
	var accountFilter string
	if params.AccountId != nil {
		accountFilter = *params.AccountId
	}
	if p.OrgRole == ent.RoleMember {
		accountFilter = p.Session.AccountID
	}
	tokens, err := a.enterprise.ListInferenceTokens(c.Request.Context(), tenantID, accountFilter)
	if err != nil {
		a.writeEnterpriseError(c, "list enterprise inference tokens", err)
		return
	}
	out := make([]httpapi.EnterpriseInferenceToken, 0, len(tokens))
	for _, t := range tokens {
		out = append(out, toAPIInferenceToken(t))
	}
	c.JSON(http.StatusOK, httpapi.EnterpriseInferenceTokenListResponse{Tokens: out})
}

func (a *App) createEnterpriseInferenceToken(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	var req httpapi.CreateEnterpriseInferenceTokenRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must contain a valid inference token request")
		return
	}
	in := ent.CreateInferenceTokenInput{
		Label:         req.Label,
		ExpiresInDays: req.ExpiresInDays,
	}
	if req.AccountId != nil {
		in.TargetAccountID = *req.AccountId
	}
	if req.AllowedModels != nil {
		in.AllowedModels = *req.AllowedModels
	}
	created, err := a.enterprise.CreateInferenceToken(c.Request.Context(), tenantID, in, enterpriseActorFromContext(c))
	if err != nil {
		a.writeEnterpriseError(c, "create enterprise inference token", err)
		return
	}
	c.JSON(http.StatusCreated, httpapi.CreateEnterpriseInferenceTokenResponse{
		Token:    toAPIInferenceToken(created.Token),
		RawToken: created.RawToken,
	})
}

func (a *App) revokeEnterpriseInferenceToken(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	if err := a.enterprise.RevokeInferenceToken(c.Request.Context(), tenantID, c.Param("tokenId"), enterpriseActorFromContext(c)); err != nil {
		a.writeEnterpriseError(c, "revoke enterprise inference token", err)
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) listEnterpriseInferenceUsage(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.ListEnterpriseInferenceUsageParams](c)
	fromDate, err := time.Parse("2006-01-02", strings.TrimSpace(params.FromDate))
	if err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "from_date must use YYYY-MM-DD format")
		return
	}
	toDate, err := time.Parse("2006-01-02", strings.TrimSpace(params.ToDate))
	if err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "to_date must use YYYY-MM-DD format")
		return
	}
	p := currentPrincipal(c)
	var accountID, nodeID, model string
	var limit int
	if params.AccountId != nil {
		accountID = *params.AccountId
	}
	if p.OrgRole == ent.RoleMember {
		accountID = p.Session.AccountID
	}
	if params.NodeId != nil {
		nodeID = *params.NodeId
	}
	if params.Model != nil {
		model = *params.Model
	}
	if params.Limit != nil {
		limit = *params.Limit
	}
	records, err := a.enterprise.ListInferenceUsage(c.Request.Context(), tenantID, fromDate, toDate, accountID, nodeID, model, limit)
	if err != nil {
		a.writeEnterpriseError(c, "list enterprise inference usage", err)
		return
	}
	out := make([]httpapi.EnterpriseInferenceUsageDailyRecord, 0, len(records))
	for _, r := range records {
		out = append(out, toAPIInferenceUsageRecord(r))
	}
	c.JSON(http.StatusOK, httpapi.EnterpriseInferenceUsageResponse{Records: out})
}

func extractInferenceBearerToken(r *http.Request) string {
	authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(authHeader) > len("Bearer ") && strings.EqualFold(authHeader[:len("Bearer ")], "Bearer ") {
		return strings.TrimSpace(authHeader[len("Bearer "):])
	}
	return strings.TrimSpace(r.Header.Get("X-API-Key"))
}

func (a *App) authenticateInferenceGateway(c *gin.Context) (ent.InferenceAuthContext, bool) {
	if !a.requireEnterpriseServiceReady(c) {
		return ent.InferenceAuthContext{}, false
	}
	rawBearer := extractInferenceBearerToken(c.Request)
	authCtx, err := a.enterprise.AuthenticateInferenceToken(c.Request.Context(), rawBearer)
	if err != nil {
		a.writeEnterpriseError(c, "authenticate enterprise inference token", err)
		return ent.InferenceAuthContext{}, false
	}
	return authCtx, true
}

func (a *App) enterpriseInferenceModels(c *gin.Context) {
	authCtx, ok := a.authenticateInferenceGateway(c)
	if !ok {
		return
	}
	models, err := a.enterprise.ListPoolModelsForAuth(c.Request.Context(), authCtx)
	if err != nil {
		a.writeEnterpriseError(c, "list shared inference pool models", err)
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"object": "list",
		"data":   models,
	})
}

func (a *App) enterpriseInferenceChatCompletions(c *gin.Context) {
	authCtx, ok := a.authenticateInferenceGateway(c)
	if !ok {
		return
	}
	body, err := io.ReadAll(io.LimitReader(c.Request.Body, maxInferenceGatewayBodyBytes+1))
	if err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "failed to read inference request body")
		return
	}
	if len(body) > maxInferenceGatewayBodyBytes {
		a.writeError(c, http.StatusRequestEntityTooLarge, "REQUEST_TOO_LARGE", "inference request body exceeds maximum size")
		return
	}
	err = a.enterprise.ProxyChatCompletions(c.Request.Context(), authCtx, body, c.Writer)
	if err == nil {
		return
	}
	if c.Writer.Written() {
		return
	}
	if errors.Is(err, ent.ErrQuotaStoreUnavailable) && a.logger != nil {
		a.logger.Warn("enterprise.inference_quota_store_unavailable",
			"request_id", c.GetString("request_id"),
			"org_id", authCtx.Org.ID,
			"account_id", authCtx.Member.AccountID,
			"error", err,
		)
	}
	if ent.WriteInferencePoolError(c.Writer, err) {
		return
	}
	if errors.Is(err, ent.ErrQuotaStoreUnavailable) {
		a.writeError(c, http.StatusServiceUnavailable, inferencepool.ErrCodeQuotaStoreUnavailable, "inference quota store is temporarily unavailable")
		return
	}
	a.writeEnterpriseError(c, "proxy shared inference chat completions", err)
}
