package app

import (
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) requireEnterpriseMode(c *gin.Context) bool {
	if a.cfg.Enterprise.Mode {
		return true
	}
	a.writeError(c, http.StatusNotFound, "ENTERPRISE_MODE_DISABLED", "enterprise mode is not enabled on this deployment")
	return false
}

func (a *App) evaluateConfiguredEnterpriseLicense() (license.Decision, error) {
	cfg := a.cfg.Enterprise
	opts := license.EvaluateOptions{
		Now:                    time.Now().UTC(),
		CommunitySeatCap:       cfg.CommunitySeatCap,
		ClockRollbackThreshold: cfg.ClockRollbackThreshold,
	}
	if strings.TrimSpace(cfg.LicenseFile) == "" {
		return license.Evaluate(nil, opts)
	}
	ring, err := license.NewKeyRing(cfg.LicensePublicKey)
	if err != nil {
		return license.Decision{}, err
	}
	verified, err := license.VerifyEnvelopeFile(cfg.LicenseFile, ring, cfg.DeploymentFingerprint)
	if err != nil {
		return license.Decision{}, err
	}
	return license.Evaluate(&verified, opts)
}

func toAPILicenseDecision(d license.Decision) httpapi.EnterpriseLicenseDecision {
	warnings := d.Warnings
	if warnings == nil {
		warnings = []string{}
	}
	out := httpapi.EnterpriseLicenseDecision{
		State:                      httpapi.EnterpriseLicenseState(d.State),
		Edition:                    httpapi.EnterpriseEdition(d.Edition),
		EffectiveSeatCap:           d.EffectiveSeatCap,
		EffectiveMaxInferenceNodes: d.EffectiveMaxNodes,
		EffectiveModules: httpapi.EnterpriseLicenseModules{
			Sso:                 d.EffectiveModules.SSO,
			Rbac:                d.EffectiveModules.RBAC,
			PolicyLock:          d.EffectiveModules.PolicyLock,
			AuditExport:         d.EffectiveModules.AuditExport,
			SharedInferencePool: d.EffectiveModules.SharedInferencePool,
			Ldap:                d.EffectiveModules.LDAP,
		},
		GraceDaysRemaining:        d.GraceDaysRemaining,
		AllowHistoricalRead:       d.AllowHistoricalRead,
		AllowAdminWrite:           d.AllowAdminWrite,
		AllowSharedInference:      d.AllowSharedInference,
		AllowAuditExport:          d.AllowAuditExport,
		EnforceSecurityPolicyLock: d.EnforceSecurityPolicyLock,
		AllowLicenseInstall:       d.AllowLicenseInstall,
		ObservedAt:                d.ObservedAt,
		NextHighWaterMark:         d.NextHighWaterMark,
		ClockRollbackDetected:     d.ClockRollbackDetected,
		ClockRollbackSeconds:      d.ClockRollbackSeconds,
		Warnings:                  warnings,
	}
	if d.LicenseID != "" {
		v := d.LicenseID
		out.LicenseId = &v
	}
	if d.CustomerName != "" {
		v := d.CustomerName
		out.CustomerName = &v
	}
	if d.CustomerOrgID != "" {
		v := d.CustomerOrgID
		out.CustomerOrgId = &v
	}
	if d.KeyID != "" {
		v := d.KeyID
		out.KeyId = &v
	}
	if d.NotBefore != nil {
		v := *d.NotBefore
		out.NotBefore = &v
	}
	if d.ExpiresAt != nil {
		v := *d.ExpiresAt
		out.ExpiresAt = &v
	}
	if d.GraceEndsAt != nil {
		v := *d.GraceEndsAt
		out.GraceEndsAt = &v
	}
	return out
}

func toAPIOrganization(org ent.Organization) httpapi.EnterpriseOrganization {
	return httpapi.EnterpriseOrganization{
		Id:                    org.ID,
		TenantId:              org.TenantID,
		Slug:                  org.Slug,
		DisplayName:           org.DisplayName,
		DeploymentFingerprint: org.DeploymentFingerprint,
		Status:                httpapi.EnterpriseOrganizationStatus(org.Status),
		CreatedAt:             org.CreatedAt,
		UpdatedAt:             org.UpdatedAt,
	}
}

func (a *App) getEnterpriseStatus(c *gin.Context) {
	if !a.requireEnterpriseMode(c) {
		return
	}
	if a.enterprise == nil {
		decision, err := a.evaluateConfiguredEnterpriseLicense()
		if err != nil {
			a.writeEnterpriseLicenseInvalid(c, err)
			return
		}
		c.JSON(http.StatusOK, httpapi.EnterpriseStatusResponse{
			EnterpriseMode: true,
			StrictAirgap:   a.cfg.Enterprise.StrictAirgap,
			OccupiedSeats:  0,
			License:        toAPILicenseDecision(decision),
		})
		return
	}
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	p := currentPrincipal(c)
	statusView, err := a.enterprise.GetStatus(c.Request.Context(), tenantID, p.OrgRole)
	if err != nil {
		a.writeEnterpriseError(c, "get enterprise status", err)
		return
	}
	orgModel := toAPIOrganization(statusView.Organization)
	resp := httpapi.EnterpriseStatusResponse{
		EnterpriseMode: statusView.EnterpriseMode,
		StrictAirgap:   statusView.StrictAirgap,
		Organization:   &orgModel,
		OccupiedSeats:  statusView.OccupiedSeats,
		License:        toAPILicenseDecision(statusView.License),
	}
	if statusView.CallerRole != "" {
		role := httpapi.EnterpriseRole(statusView.CallerRole)
		resp.CallerRole = &role
	}
	c.JSON(http.StatusOK, resp)
}

func (a *App) updateEnterpriseOrganization(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	var req httpapi.UpdateEnterpriseOrganizationRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must contain a valid organization update")
		return
	}
	updated, err := a.enterprise.UpdateOrganization(c.Request.Context(), tenantID, ent.UpdateOrganizationInput{
		Slug:                  req.Slug,
		DisplayName:           req.DisplayName,
		DeploymentFingerprint: req.DeploymentFingerprint,
	}, enterpriseActorFromContext(c))
	if err != nil {
		a.writeEnterpriseError(c, "update enterprise organization", err)
		return
	}
	c.JSON(http.StatusOK, toAPIOrganization(updated))
}
