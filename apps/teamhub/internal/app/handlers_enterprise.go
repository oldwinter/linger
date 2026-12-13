package app

import (
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) requireEnterpriseMode(c *gin.Context) bool {
	if a.cfg.Enterprise.Mode {
		return true
	}
	a.writeError(c, http.StatusNotFound, "ENTERPRISE_MODE_DISABLED", "enterprise mode is not enabled on this deployment")
	return false
}

func (a *App) writeEnterpriseNotImplemented(c *gin.Context, feature string) {
	if !a.requireEnterpriseMode(c) {
		return
	}
	a.writeError(c, http.StatusNotImplemented, "ENTERPRISE_NOT_IMPLEMENTED", feature+" is not yet enabled on this server")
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

func (a *App) listPublicEnterpriseSSOProviders(c *gin.Context) {
	if !a.cfg.Enterprise.Mode {
		c.JSON(http.StatusOK, httpapi.PublicEnterpriseSSOProviderListResponse{
			EnterpriseMode: false,
			Providers:      []httpapi.PublicEnterpriseSSOProvider{},
		})
		return
	}
	a.writeEnterpriseNotImplemented(c, "enterprise SSO provider discovery")
}

func (a *App) startEnterpriseSSOLogin(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise SSO login")
}

func (a *App) completeEnterpriseSSOCallback(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise SSO callback")
}

func (a *App) getEnterpriseStatus(c *gin.Context) {
	if !a.requireEnterpriseMode(c) {
		return
	}
	decision, err := a.evaluateConfiguredEnterpriseLicense()
	if err != nil {
		a.writeError(c, http.StatusBadRequest, "ENTERPRISE_LICENSE_INVALID", err.Error())
		return
	}
	c.JSON(http.StatusOK, httpapi.EnterpriseStatusResponse{
		EnterpriseMode: true,
		StrictAirgap:   a.cfg.Enterprise.StrictAirgap,
		OccupiedSeats:  0,
		License:        toAPILicenseDecision(decision),
	})
}

func (a *App) updateEnterpriseOrganization(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise organization management")
}

func (a *App) getEnterpriseLicense(c *gin.Context) {
	if !a.requireEnterpriseMode(c) {
		return
	}
	decision, err := a.evaluateConfiguredEnterpriseLicense()
	if err != nil {
		a.writeError(c, http.StatusBadRequest, "ENTERPRISE_LICENSE_INVALID", err.Error())
		return
	}
	c.JSON(http.StatusOK, httpapi.EnterpriseLicenseResponse{
		OccupiedSeats: 0,
		Decision:      toAPILicenseDecision(decision),
	})
}

func (a *App) installEnterpriseLicense(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise license installation")
}

func (a *App) listEnterpriseMembers(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise RBAC memberships")
}

func (a *App) updateEnterpriseMember(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise RBAC membership update")
}

func (a *App) offboardEnterpriseMember(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise member offboarding")
}

func (a *App) listEnterpriseMemberInvitations(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise member invitations")
}

func (a *App) createEnterpriseMemberInvitation(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise member invitation creation")
}

func (a *App) revokeEnterpriseMemberInvitation(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise member invitation revocation")
}

func (a *App) listEnterpriseSSOProviders(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise SSO provider listing")
}

func (a *App) createEnterpriseSSOProvider(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise SSO provider creation")
}

func (a *App) updateEnterpriseSSOProvider(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise SSO provider update")
}

func (a *App) deleteEnterpriseSSOProvider(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise SSO provider deletion")
}

func (a *App) getEnterpriseSecurityPolicy(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise security policy")
}

func (a *App) updateEnterpriseSecurityPolicy(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise security policy update")
}

func (a *App) listEnterpriseAuditEvents(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise audit log")
}

func (a *App) exportEnterpriseAuditReport(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise compliance audit export")
}

func (a *App) listEnterpriseInferenceNodes(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise shared inference nodes")
}

func (a *App) createEnterpriseInferenceNode(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise shared inference node creation")
}

func (a *App) updateEnterpriseInferenceNode(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise shared inference node update")
}

func (a *App) deleteEnterpriseInferenceNode(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise shared inference node deletion")
}

func (a *App) listEnterpriseInferenceQuotas(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise shared inference quotas")
}

func (a *App) upsertEnterpriseInferenceQuota(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise shared inference quota update")
}

func (a *App) deleteEnterpriseInferenceQuota(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise shared inference quota deletion")
}

func (a *App) listEnterpriseInferenceTokens(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise shared inference tokens")
}

func (a *App) createEnterpriseInferenceToken(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise shared inference token creation")
}

func (a *App) revokeEnterpriseInferenceToken(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise shared inference token revocation")
}

func (a *App) listEnterpriseInferenceUsage(c *gin.Context) {
	a.writeEnterpriseNotImplemented(c, "enterprise shared inference usage")
}
