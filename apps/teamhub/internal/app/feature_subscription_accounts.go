package app

import (
	"context"
	"fmt"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/subscriptionpool"
)

// registerSubscriptionAccounts initializes the multi-subscription account pool
// service and wires account recovery hooks to wake quota-waiting Tasks early.
func (a *App) registerSubscriptionAccounts() {
	svc := subscriptionpool.New(a.pool)
	svc.SetOnAccountReady(func(ctx context.Context, tenantID, runtime string) {
		if a.reminders == nil {
			return
		}
		reason := fmt.Sprintf("Subscription account for %s became ready; resuming waiting task.", runtime)
		if _, err := a.reminders.TriggerQuotaResetResume(ctx, tenantID, "", reason); err != nil {
			a.logger.Warn("trigger early quota-reset resume", "tenant_id", tenantID, "runtime", runtime, "error", err)
		}
	})
	a.subscriptionAccounts = svc
}
