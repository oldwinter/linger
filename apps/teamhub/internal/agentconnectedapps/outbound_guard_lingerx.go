package agentconnectedapps

import (
	"errors"
	"net/http"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
)

func (s *Service) recordConnectorOutboundStatus(tenantID, target string, err error) {
	if s == nil || s.outboundGuard == nil {
		return
	}
	if err == nil {
		s.outboundGuard.RecordOutcome(tenantID, target, http.StatusOK, 0)
		return
	}
	var rateErr *composio.RateLimitError
	if errors.As(err, &rateErr) {
		s.outboundGuard.RecordOutcome(tenantID, target, http.StatusTooManyRequests, rateErr.RetryAfter)
		return
	}
	lower := strings.ToLower(err.Error())
	switch {
	case strings.Contains(lower, "429") || strings.Contains(lower, "rate limit") || strings.Contains(lower, "too many requests"):
		s.outboundGuard.RecordOutcome(tenantID, target, http.StatusTooManyRequests, 0)
	case strings.Contains(lower, "403") || strings.Contains(lower, "forbidden"):
		s.outboundGuard.RecordOutcome(tenantID, target, http.StatusForbidden, 0)
	}
}
