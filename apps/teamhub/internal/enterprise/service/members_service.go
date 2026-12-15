package service

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

const (
	defaultMemberListLimit     = 50
	maxMemberListLimit         = 200
	defaultInvitationTTLHours  = 72
	maxInvitationTTLHours      = 720
	invitationTokenRandomBytes = 32
)

// MemberListResult returns a page of organization memberships and seat usage.
type MemberListResult struct {
	Members       []Member
	OccupiedSeats int
	SeatCap       int
}

// ListMembers lists memberships in tenantID with optional status/role filters.
func (s *Service) ListMembers(ctx context.Context, tenantID, statusFilter, roleFilter string, limit, offset int) (MemberListResult, error) {
	if err := validateEnterpriseStrings(statusFilter, roleFilter); err != nil {
		return MemberListResult{}, err
	}
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return MemberListResult{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return MemberListResult{}, err
	}
	if limit <= 0 {
		limit = defaultMemberListLimit
	}
	if limit > maxMemberListLimit {
		limit = maxMemberListLimit
	}
	if offset < 0 {
		offset = 0
	}
	if statusFilter != "" && !IsValidMemberStatus(statusFilter) {
		return MemberListResult{}, fmt.Errorf("%w: invalid status filter %q", ErrInvalidInput, statusFilter)
	}
	if roleFilter != "" && !IsValidRole(roleFilter) {
		return MemberListResult{}, fmt.Errorf("%w: invalid role filter %q", ErrInvalidInput, roleFilter)
	}
	members, err := s.repo.ListMemberships(ctx, org.ID, statusFilter, roleFilter, limit, offset)
	if err != nil {
		return MemberListResult{}, err
	}
	occupied, err := s.repo.CountOccupiedSeats(ctx, org.ID)
	if err != nil {
		return MemberListResult{}, err
	}
	return MemberListResult{
		Members:       members,
		OccupiedSeats: occupied,
		SeatCap:       decision.EffectiveSeatCap,
	}, nil
}

// UpdateMemberInput holds partial updates to an enterprise membership.
type UpdateMemberInput struct {
	Role         *string
	Status       *string
	SeatOccupied *bool
	Department   *string
}

// UpdateMember modifies a member's RBAC role, status, seat occupancy, or
// department with license check, role hierarchy guard, last-owner protection,
// seat-cap enforcement, and tamper-evident audit logging.
func (s *Service) UpdateMember(ctx context.Context, tenantID, memberID string, in UpdateMemberInput, actor AuditActor) (Member, error) {
	if !isValidEnterpriseText(memberID) {
		return Member{}, fmt.Errorf("%w: member_id contains invalid characters", ErrInvalidInput)
	}
	if in.Department != nil && !isValidEnterpriseText(*in.Department) {
		return Member{}, fmt.Errorf("%w: department contains invalid UTF-8 or NUL byte", ErrInvalidInput)
	}
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return Member{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return Member{}, err
	}
	if err := decision.CheckAction(license.ActionAdminWrite); err != nil {
		return Member{}, mapLicenseActionError(err)
	}

	current, err := s.repo.GetMembershipByID(ctx, org.ID, memberID)
	if err != nil {
		return Member{}, err
	}

	// Enforce role hierarchy: non-owner admins cannot modify owners or grant owner.
	if !CanManageRole(actor.Role, current.Role) {
		s.RecordEventBestEffort(ctx, AppendAuditInput{
			OrgID:      org.ID,
			TenantID:   tenantID,
			Category:   "rbac",
			Action:     "member.update_denied",
			Outcome:    "denied",
			Severity:   "warning",
			Actor:      actor,
			TargetType: "enterprise_membership",
			TargetID:   memberID,
			Metadata: map[string]any{
				"reason_code": "insufficient_role_hierarchy",
			},
		})
		return Member{}, ErrForbidden
	}

	nextRole := current.Role
	if in.Role != nil {
		candidate := strings.TrimSpace(*in.Role)
		if !IsValidRole(candidate) {
			return Member{}, fmt.Errorf("%w: invalid role %q", ErrInvalidInput, candidate)
		}
		if !CanManageRole(actor.Role, candidate) {
			s.RecordEventBestEffort(ctx, AppendAuditInput{
				OrgID:      org.ID,
				TenantID:   tenantID,
				Category:   "rbac",
				Action:     "member.role_escalation_denied",
				Outcome:    "denied",
				Severity:   "warning",
				Actor:      actor,
				TargetType: "enterprise_membership",
				TargetID:   memberID,
				Metadata: map[string]any{
					"attempted_role": candidate,
				},
			})
			return Member{}, ErrForbidden
		}
		nextRole = candidate
	}

	nextStatus := current.Status
	if in.Status != nil {
		candidate := strings.TrimSpace(*in.Status)
		if !IsValidMemberStatus(candidate) {
			return Member{}, fmt.Errorf("%w: invalid status %q", ErrInvalidInput, candidate)
		}
		if candidate == MemberStatusOffboarded {
			return Member{}, fmt.Errorf("%w: use the offboard endpoint to offboard a member", ErrInvalidInput)
		}
		nextStatus = candidate
	}

	nextSeat := current.SeatOccupied
	if in.SeatOccupied != nil {
		nextSeat = *in.SeatOccupied
	} else if nextStatus == MemberStatusActive {
		nextSeat = true
	}

	nextDept := current.Department
	if in.Department != nil {
		dept := strings.TrimSpace(*in.Department)
		if len([]rune(dept)) > 120 {
			return Member{}, fmt.Errorf("%w: department exceeds 120 characters", ErrInvalidInput)
		}
		nextDept = dept
	}

	var revokedSessionTokenHashes [][]byte
	updated, err := s.repo.UpdateMembershipTx(ctx, UpdateMembershipTxParams{
		OrgID:                     org.ID,
		TenantID:                  tenantID,
		MemberID:                  memberID,
		Role:                      nextRole,
		Status:                    nextStatus,
		SeatOccupied:              nextSeat,
		Department:                nextDept,
		SeatCap:                   decision.EffectiveSeatCap,
		RevokedSessionTokenHashes: &revokedSessionTokenHashes,
		Audit: &AppendAuditInput{
			OrgID:      org.ID,
			TenantID:   tenantID,
			Category:   "rbac",
			Action:     "member.updated",
			Outcome:    "success",
			Severity:   "info",
			Actor:      actor,
			TargetType: "enterprise_membership",
			TargetID:   memberID,
			Metadata: map[string]any{
				"previous_role":   current.Role,
				"new_role":        nextRole,
				"previous_status": current.Status,
				"new_status":      nextStatus,
			},
		},
	})
	if err != nil {
		return Member{}, err
	}
	if nextStatus == MemberStatusSuspended && s.revoker != nil {
		for _, digest := range revokedSessionTokenHashes {
			s.revoker.NotifySessionTokenRevoked(digest)
		}
		s.revoker.NotifyAccountSessionsRevoked(updated.AccountID)
	}
	return updated, nil
}

// OffboardMember atomically offboards memberID in one transaction (guarding the
// last active owner, releasing the occupied seat, revoking auth_sessions with
// reason='offboarded', revoking paired_phones and enterprise_inference_tokens,
// incrementing local_computers.credential_generation, and recording
// member.offboarded in the hash-chained audit log), then notifies the SSE
// broker to immediately sever active event streams.
func (s *Service) OffboardMember(ctx context.Context, tenantID, memberID, reason string, actor AuditActor) (OffboardResult, error) {
	if err := validateEnterpriseStrings(memberID, reason); err != nil {
		return OffboardResult{}, err
	}
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return OffboardResult{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return OffboardResult{}, err
	}
	if err := decision.CheckAction(license.ActionAdminWrite); err != nil {
		return OffboardResult{}, mapLicenseActionError(err)
	}

	target, err := s.repo.GetMembershipByID(ctx, org.ID, memberID)
	if err != nil {
		return OffboardResult{}, err
	}
	if !CanManageRole(actor.Role, target.Role) {
		s.RecordEventBestEffort(ctx, AppendAuditInput{
			OrgID:      org.ID,
			TenantID:   tenantID,
			Category:   "rbac",
			Action:     "member.offboard_denied",
			Outcome:    "denied",
			Severity:   "warning",
			Actor:      actor,
			TargetType: "enterprise_membership",
			TargetID:   memberID,
		})
		return OffboardResult{}, ErrForbidden
	}

	cleanReason := strings.TrimSpace(reason)
	if len([]rune(cleanReason)) > 500 {
		return OffboardResult{}, fmt.Errorf("%w: offboard reason exceeds 500 characters", ErrInvalidInput)
	}

	res, err := s.repo.OffboardMemberTx(ctx, OffboardMemberTxParams{
		OrgID:          org.ID,
		TenantID:       tenantID,
		MemberID:       memberID,
		ActorAccountID: actor.AccountID,
		Reason:         cleanReason,
		Audit: AppendAuditInput{
			OrgID:      org.ID,
			TenantID:   tenantID,
			Category:   "rbac",
			Action:     "member.offboarded",
			Outcome:    "success",
			Severity:   "high",
			Actor:      actor,
			TargetType: "enterprise_membership",
			TargetID:   memberID,
			Metadata: map[string]any{
				"offboarded_account_id": target.AccountID,
				"offboarded_role":       target.Role,
			},
		},
	})
	if err != nil {
		return OffboardResult{}, err
	}

	// Post-commit instant SSE revocation for every revoked session token and account topic.
	if s.revoker != nil {
		for _, digest := range res.RevokedSessionTokenHashes {
			s.revoker.NotifySessionTokenRevoked(digest)
		}
		s.revoker.NotifyAccountSessionsRevoked(res.Member.AccountID)
	}
	return res, nil
}

// ListInvitations lists member invitations in tenantID.
func (s *Service) ListInvitations(ctx context.Context, tenantID, statusFilter string, limit int) ([]Invitation, error) {
	if err := validateEnterpriseStrings(statusFilter); err != nil {
		return nil, err
	}
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = defaultMemberListLimit
	}
	if limit > maxMemberListLimit {
		limit = maxMemberListLimit
	}
	return s.repo.ListInvitations(ctx, org.ID, strings.TrimSpace(statusFilter), limit)
}

// CreateInvitationInput holds parameters for inviting a new enterprise member.
type CreateInvitationInput struct {
	Email    string
	Role     string
	TTLHours int
}

// CreateInvitation creates a pending member invitation subject to license write
// status, RBAC role hierarchy, and occupied seat cap.
func (s *Service) CreateInvitation(ctx context.Context, tenantID string, in CreateInvitationInput, actor AuditActor) (CreatedInvitation, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return CreatedInvitation{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return CreatedInvitation{}, err
	}
	if err := decision.CheckAction(license.ActionAdminWrite); err != nil {
		return CreatedInvitation{}, mapLicenseActionError(err)
	}

	email := normalizeEmail(in.Email)
	if email == "" || !strings.Contains(email, "@") || len(email) > 320 || !isValidEnterpriseText(email) {
		return CreatedInvitation{}, fmt.Errorf("%w: valid email is required", ErrInvalidInput)
	}
	role := strings.TrimSpace(in.Role)
	if !IsValidRole(role) {
		return CreatedInvitation{}, fmt.Errorf("%w: invalid role %q", ErrInvalidInput, role)
	}
	if !CanManageRole(actor.Role, role) {
		return CreatedInvitation{}, ErrForbidden
	}

	occupied, err := s.repo.CountOccupiedSeats(ctx, org.ID)
	if err != nil {
		return CreatedInvitation{}, err
	}
	if err := decision.CanAllocateSeats(occupied, 1); err != nil {
		return CreatedInvitation{}, mapLicenseActionError(err)
	}

	ttlHours := in.TTLHours
	if ttlHours <= 0 {
		ttlHours = defaultInvitationTTLHours
	}
	if ttlHours > maxInvitationTTLHours {
		return CreatedInvitation{}, fmt.Errorf("%w: ttl_hours must be between 1 and %d", ErrInvalidInput, maxInvitationTTLHours)
	}

	rawToken, tokenHash, err := generateRandomToken(InvitationTokenPrefix, invitationTokenRandomBytes)
	if err != nil {
		return CreatedInvitation{}, err
	}

	inv, err := s.repo.CreateInvitation(ctx, CreateInvitationParams{
		ID:                 idgen.New("invite"),
		OrgID:              org.ID,
		TenantID:           tenantID,
		Email:              email,
		Role:               role,
		TokenHash:          tokenHash,
		InvitedByAccountID: actor.AccountID,
		ExpiresAt:          s.now().UTC().Add(time.Duration(ttlHours) * time.Hour),
	})
	if err != nil {
		return CreatedInvitation{}, err
	}

	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "rbac",
		Action:     "member.invited",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_member_invitation",
		TargetID:   inv.ID,
		Metadata: map[string]any{
			"invited_role": role,
		},
	})
	return CreatedInvitation{Invitation: inv, InviteToken: rawToken}, nil
}

// RevokeInvitation revokes a pending organization invitation.
func (s *Service) RevokeInvitation(ctx context.Context, tenantID, invitationID string, actor AuditActor) error {
	if !isValidEnterpriseText(invitationID) {
		return fmt.Errorf("%w: invitation_id contains invalid characters", ErrInvalidInput)
	}
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return err
	}
	if err := decision.CheckAction(license.ActionAdminWrite); err != nil {
		return mapLicenseActionError(err)
	}
	inv, err := s.repo.RevokeInvitation(ctx, org.ID, invitationID)
	if err != nil {
		return err
	}
	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "rbac",
		Action:     "member.invitation_revoked",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_member_invitation",
		TargetID:   inv.ID,
	})
	return nil
}

// AcceptInvitationInput carries the one-time invite token and initial password/name.
type AcceptInvitationInput struct {
	InviteToken string
	DisplayName string
	Password    string
}

// AcceptInvitation redeems a pending invitation token, enforcing license seat
// cap and provisioning the member into the organization's shared Tenant Space.
func (s *Service) AcceptInvitation(ctx context.Context, in AcceptInvitationInput, actor AuditActor) (AcceptInvitationTxResult, error) {
	if err := validateEnterpriseStrings(in.InviteToken, in.DisplayName, in.Password); err != nil {
		return AcceptInvitationTxResult{}, err
	}
	displayName := strings.TrimSpace(in.DisplayName)
	if len([]rune(displayName)) > 120 {
		return AcceptInvitationTxResult{}, fmt.Errorf("%w: display_name exceeds 120 characters", ErrInvalidInput)
	}
	rawToken := strings.TrimSpace(in.InviteToken)
	if rawToken == "" {
		return AcceptInvitationTxResult{}, ErrInvalidInviteToken
	}
	tokenHash := sha256Bytes(rawToken)
	inv, err := s.repo.GetInvitationByTokenHash(ctx, tokenHash)
	if err != nil {
		return AcceptInvitationTxResult{}, ErrInvalidInviteToken
	}
	org, err := s.repo.GetOrganizationByID(ctx, inv.OrgID)
	if err != nil {
		return AcceptInvitationTxResult{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return AcceptInvitationTxResult{}, err
	}
	if err := decision.CheckAction(license.ActionAdminWrite); err != nil {
		return AcceptInvitationTxResult{}, mapLicenseActionError(err)
	}

	password := in.Password
	if password == "" {
		var genErr error
		password, _, genErr = generateRandomToken("Lx!", 24)
		if genErr != nil {
			return AcceptInvitationTxResult{}, genErr
		}
	} else if !account.ValidNewPassword(password) {
		return AcceptInvitationTxResult{}, fmt.Errorf("%w: password does not meet complexity requirements", ErrInvalidInput)
	}
	passwordHash, err := account.HashPassword(password)
	if err != nil {
		return AcceptInvitationTxResult{}, err
	}

	return s.repo.AcceptInvitationTx(ctx, AcceptInvitationTxParams{
		TokenHash:    tokenHash,
		DisplayName:  displayName,
		PasswordHash: passwordHash,
		SeatCap:      decision.EffectiveSeatCap,
		Audit: AppendAuditInput{
			Category: "rbac",
			Action:   "member.invitation_accepted",
			Outcome:  "success",
			Severity: "info",
			Actor:    actor,
		},
	})
}
