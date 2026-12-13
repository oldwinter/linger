package app

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) getEnterpriseLicense(c *gin.Context) {
	if !a.requireEnterpriseMode(c) {
		return
	}
	if a.enterprise == nil {
		decision, err := a.evaluateConfiguredEnterpriseLicense()
		if err != nil {
			a.writeEnterpriseLicenseInvalid(c, err)
			return
		}
		c.JSON(http.StatusOK, httpapi.EnterpriseLicenseResponse{
			OccupiedSeats: 0,
			Decision:      toAPILicenseDecision(decision),
		})
		return
	}
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	status, err := a.enterprise.GetLicenseStatus(c.Request.Context(), tenantID)
	if err != nil {
		a.writeEnterpriseError(c, "get enterprise license", err)
		return
	}
	c.JSON(http.StatusOK, httpapi.EnterpriseLicenseResponse{
		OccupiedSeats: status.OccupiedSeats,
		Decision:      toAPILicenseDecision(status.Decision),
	})
}

func (a *App) installEnterpriseLicense(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	var req httpapi.InstallEnterpriseLicenseRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must contain a valid license envelope")
		return
	}
	env := license.Envelope{
		EnvelopeVersion: string(req.Envelope.EnvelopeVersion),
		KeyID:           req.Envelope.KeyId,
		PayloadB64:      req.Envelope.PayloadB64,
		SignatureB64:    req.Envelope.SignatureB64,
	}
	status, err := a.enterprise.InstallLicense(c.Request.Context(), tenantID, env, enterpriseActorFromContext(c))
	if err != nil {
		a.writeEnterpriseError(c, "install enterprise license", err)
		return
	}
	c.JSON(http.StatusOK, httpapi.EnterpriseLicenseResponse{
		OccupiedSeats: status.OccupiedSeats,
		Decision:      toAPILicenseDecision(status.Decision),
	})
}
