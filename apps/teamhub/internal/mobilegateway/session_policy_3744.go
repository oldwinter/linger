package mobilegateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"time"
)

// SessionStatus describes the live authorization state of a Paired Phone's
// backing auth_sessions row and paired_phones record.
type SessionStatus struct {
	AccountID string
	SessionID string
	ExpiresAt time.Time
}

// SessionValidator synchronously validates a live Paired Phone's device
// Session against durable auth_sessions, paired_phones, and active enterprise
// security and membership policies. Returning any non-nil error fails closed.
type SessionValidator func(ctx context.Context, phone Phone) (SessionStatus, error)

// ApproveSession lets a pending phone's live sessions work with its new device
// Session and installs the session's account, ID, and expiration deadline.
func (g *Gateway) ApproveSession(phoneID string, digest []byte, accountID, sessionID string, expiresAt time.Time) {
	g.mu.Lock()
	var matched []*session
	for s := range g.sessions {
		if s.currentPhone().ID == phoneID {
			matched = append(matched, s)
		}
	}
	g.mu.Unlock()
	for _, s := range matched {
		s.approveWithSession(digest, accountID, sessionID, expiresAt)
	}
}

// RevalidateSessionToken rechecks live phone sessions matching digest after a
// session revocation or security policy clamp. Expired or revoked sessions are
// disconnected immediately along with their active tunnels and socket bridges;
// still-valid sessions pull their live expiry timer in to the clamped deadline.
func (g *Gateway) RevalidateSessionToken(ctx context.Context, digest []byte) {
	if g == nil || len(digest) == 0 {
		return
	}
	g.mu.Lock()
	var matched []*session
	for s := range g.sessions {
		if s.isClosing() {
			continue
		}
		if bytes.Equal(s.currentPhone().SessionDigest, digest) {
			matched = append(matched, s)
		}
	}
	g.mu.Unlock()
	for _, s := range matched {
		g.revalidateSession(ctx, s)
	}
}

// RevalidateAccountSessions rechecks live phone sessions owned by accountID
// after a security policy clamp, password change, suspension, or offboarding.
func (g *Gateway) RevalidateAccountSessions(ctx context.Context, accountID string) {
	if g == nil || accountID == "" {
		return
	}
	g.mu.Lock()
	var matched []*session
	for s := range g.sessions {
		if s.isClosing() {
			continue
		}
		p := s.currentPhone()
		if p.AccountID == accountID || (p.AccountID == "" && g.sessionValidator != nil) {
			matched = append(matched, s)
		}
	}
	g.mu.Unlock()
	for _, s := range matched {
		g.revalidateSession(ctx, s)
	}
}

func (g *Gateway) revalidateSession(ctx context.Context, s *session) {
	if s == nil || s.isClosing() {
		return
	}
	phone := s.currentPhone()
	if phone.Pending {
		if g.phones != nil && len(s.phoneKey) > 0 {
			checkCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			latest, err := g.phones.Resume(checkCtx, s.phoneKey)
			cancel()
			switch {
			case errors.Is(err, ErrPhoneRevoked) || errors.Is(err, ErrUnknownPhone):
				s.expireNow(ErrPhoneRevoked, "PHONE_REMOVED")
			case errors.Is(err, ErrSessionExpired) || errors.Is(err, ErrPairingExpired):
				s.expireNow(err, "SESSION_EXPIRED")
			case err == nil && !latest.Pending:
				s.approveWithSession(latest.SessionDigest, latest.AccountID, latest.SessionID, latest.SessionExpiresAt)
			}
		}
		return
	}
	if g.sessionValidator == nil {
		// Fail closed when no live validator is configured to prove the
		// session survived revocation or policy tightening.
		s.expireNow(ErrSessionExpired, "SESSION_EXPIRED")
		return
	}
	checkCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	status, err := g.sessionValidator(checkCtx, phone)
	cancel()
	if err != nil {
		if errors.Is(err, ErrPhoneRevoked) {
			s.expireNow(ErrPhoneRevoked, "PHONE_REMOVED")
			return
		}
		s.expireNow(ErrSessionExpired, "SESSION_EXPIRED")
		return
	}
	if s.updateSessionMetadata(status.AccountID, status.SessionID, status.ExpiresAt) {
		s.expireNow(ErrSessionExpired, "SESSION_EXPIRED")
	}
}

func (s *session) isClosing() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closing
}

func (s *session) sessionRemaining() time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.expiresAt.IsZero() {
		return 0
	}
	return time.Until(s.expiresAt)
}

func (s *session) expireNow(cause error, closeReason string) {
	phoneID := s.currentPhone().ID
	if s.gateway != nil && s.gateway.tunnels != nil && phoneID != "" {
		s.gateway.tunnels.stop(phoneID)
	}
	s.shutdown(cause)
	s.wire.Close(closeRefused, closeReason)
}

func (s *session) onSessionExpired() {
	s.mu.Lock()
	if s.closing || s.phone.Pending || s.expiresAt.IsZero() {
		s.mu.Unlock()
		return
	}
	remaining := time.Until(s.expiresAt)
	if remaining > 0 {
		s.expiryTimer = time.AfterFunc(remaining, s.onSessionExpired)
		s.mu.Unlock()
		return
	}
	s.expiryTimer = nil
	s.mu.Unlock()
	s.expireNow(ErrSessionExpired, "SESSION_EXPIRED")
}

func (s *session) updateSessionMetadata(accountID, sessionID string, expiresAt time.Time) bool {
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return false
	}
	if accountID != "" {
		s.phone.AccountID = accountID
	}
	if sessionID != "" {
		s.phone.SessionID = sessionID
	}
	if !s.phone.Pending && !expiresAt.IsZero() {
		expiresAt = expiresAt.UTC()
		s.phone.SessionExpiresAt = expiresAt
		s.expiresAt = expiresAt
		if s.expiryTimer != nil {
			s.expiryTimer.Stop()
			s.expiryTimer = nil
		}
		remaining := time.Until(expiresAt)
		if remaining <= 0 {
			s.mu.Unlock()
			return true
		}
		s.expiryTimer = time.AfterFunc(remaining, s.onSessionExpired)
	}
	s.mu.Unlock()
	return false
}

func (s *session) approveWithSession(digest []byte, accountID, sessionID string, expiresAt time.Time) {
	encoded, err := json.Marshal(controlMessage{Type: "approved"})
	if err != nil {
		return
	}
	s.mu.Lock()
	if !s.phone.Pending || s.closing {
		s.mu.Unlock()
		return
	}
	if !s.tryControl(encoded) {
		s.mu.Unlock()
		if s.logger != nil {
			s.logger.Warn("mobile.approve_queue_full")
		}
		s.shutdown(errControlQueueFull)
		return
	}
	s.phone.Pending = false
	s.phone.ConfirmationCode = ""
	s.phone.SessionDigest = append([]byte(nil), digest...)
	if accountID != "" {
		s.phone.AccountID = accountID
	}
	if sessionID != "" {
		s.phone.SessionID = sessionID
	}
	timer := s.pendingTimer
	s.pendingTimer = nil
	expiredNow := false
	if !expiresAt.IsZero() {
		expiresAt = expiresAt.UTC()
		s.phone.SessionExpiresAt = expiresAt
		s.expiresAt = expiresAt
		if s.expiryTimer != nil {
			s.expiryTimer.Stop()
			s.expiryTimer = nil
		}
		remaining := time.Until(expiresAt)
		if remaining <= 0 {
			expiredNow = true
		} else {
			s.expiryTimer = time.AfterFunc(remaining, s.onSessionExpired)
		}
	}
	s.mu.Unlock()
	if timer != nil {
		timer.Stop()
	}
	if expiredNow {
		s.expireNow(ErrSessionExpired, "SESSION_EXPIRED")
	}
}
