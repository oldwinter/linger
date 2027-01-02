package service

import (
	"bytes"
	"context"
	"strings"
)

func (m *MemoryRepository) actorTenantsForAccount(accountID string) []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	suffix := "|" + accountID
	var tenants []string
	for key := range m.accountActors {
		if tid, ok := strings.CutSuffix(key, suffix); ok && tid != "" {
			tenants = append(tenants, tid)
		}
	}
	return tenants
}

// UpsertSecurityPolicyAndClampSessions atomically persists pol and clamps
// active in-memory sessions for accounts belonging to pol.TenantID.
func (m *MemoryRepository) UpsertSecurityPolicyAndClampSessions(_ context.Context, pol SecurityPolicy) (UpsertSecurityPolicyResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now().UTC()
	if cur, ok := m.policies[pol.OrgID]; ok {
		pol.PolicyVersion = cur.PolicyVersion + 1
		pol.CreatedAt = cur.CreatedAt
	} else {
		pol.PolicyVersion = 1
		pol.CreatedAt = now
	}
	pol.UpdatedAt = now
	m.policies[pol.OrgID] = cloneSecurityPolicy(pol)

	var clamped []ClampedSession
	if maxLife := sessionTTLHoursDuration(pol.MaxSessionTTLHours); maxLife > 0 {
		targetAccounts := make(map[string]struct{})
		inactiveAccounts := make(map[string]struct{})
		for _, mem := range m.members {
			if mem.TenantID != pol.TenantID {
				continue
			}
			if mem.Status == MemberStatusActive {
				targetAccounts[mem.AccountID] = struct{}{}
			} else {
				inactiveAccounts[mem.AccountID] = struct{}{}
			}
		}
		prefix := pol.TenantID + "|"
		for key := range m.accountActors {
			if acctID, ok := strings.CutPrefix(key, prefix); ok && acctID != "" {
				if _, inactive := inactiveAccounts[acctID]; !inactive {
					targetAccounts[acctID] = struct{}{}
				}
			}
		}
		for _, sess := range m.sessions {
			if sess.RevokedAt != nil || !sess.ExpiresAt.After(now) {
				continue
			}
			_, inTenant := targetAccounts[sess.AccountID]
			if !inTenant && sess.HumanTenantID == pol.TenantID {
				if _, inactive := inactiveAccounts[sess.AccountID]; !inactive {
					inTenant = true
				}
			}
			if !inTenant {
				continue
			}
			createdUTC := sess.CreatedAt.UTC()
			capAt := createdUTC.Add(maxLife)
			if nowCap := now.Add(maxLife); nowCap.Before(capAt) && nowCap.After(createdUTC) {
				capAt = nowCap
			}
			if sess.ExpiresAt.After(capAt) {
				sess.ExpiresAt = capAt
				clamped = append(clamped, ClampedSession{
					SessionID:  sess.ID,
					AccountID:  sess.AccountID,
					TokenHash:  bytes.Clone(sess.TokenHash),
					ExpiresAt:  capAt,
					ExpiredNow: !capAt.After(now),
				})
			}
		}
	}
	return UpsertSecurityPolicyResult{
		Policy:          cloneSecurityPolicy(pol),
		ClampedSessions: clamped,
	}, nil
}
