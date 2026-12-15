package trustnet

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
)

// CreateGroupInput configures a strictly isolated ephemeral multi-person group assistant context.
type CreateGroupInput struct {
	Title         string
	Purpose       string
	MemberPeerIDs []string
	TTLHours      int
}

// CreateGroupContext constructs a strictly isolated temporary group assistant context.
// It permanently locks allow_personal_memory=false, allow_local_vault=false,
// allow_personal_connectors=false, and isolation_mode="strict_ephemeral".
func (s *Service) CreateGroupContext(ctx context.Context, tenantID, accountID string, in CreateGroupInput) (GroupContextRecord, error) {
	if err := validateTrustStrings(tenantID, accountID, in.Title, in.Purpose); err != nil {
		return GroupContextRecord{}, err
	}
	if err := validateTrustStringSlice(in.MemberPeerIDs); err != nil {
		return GroupContextRecord{}, err
	}
	title := strings.TrimSpace(in.Title)
	purpose := strings.TrimSpace(in.Purpose)
	if title == "" || len([]rune(title)) > 120 || len([]rune(purpose)) > 500 || len(in.MemberPeerIDs) == 0 || len(in.MemberPeerIDs) > 20 {
		return GroupContextRecord{}, ErrInvalidInput
	}
	uniqueMembers := make([]string, 0, len(in.MemberPeerIDs))
	seen := map[string]bool{}
	for _, pid := range in.MemberPeerIDs {
		pid = strings.TrimSpace(pid)
		if pid == "" || seen[pid] {
			continue
		}
		peer, found, err := s.repo.GetPeer(ctx, tenantID, accountID, pid)
		if err != nil {
			return GroupContextRecord{}, err
		}
		if !found {
			return GroupContextRecord{}, ErrNotFound
		}
		if peer.Status == PeerStatusRevoked {
			return GroupContextRecord{}, ErrPeerRevoked
		}
		if peer.Status != PeerStatusActive {
			return GroupContextRecord{}, ErrPeerNotActive
		}
		seen[pid] = true
		uniqueMembers = append(uniqueMembers, pid)
	}
	if len(uniqueMembers) == 0 {
		return GroupContextRecord{}, ErrInvalidInput
	}
	now := s.now().UTC()
	ttl := DefaultGroupTTL
	if in.TTLHours > 0 {
		ttl = time.Duration(in.TTLHours) * time.Hour
		if ttl > 720*time.Hour {
			ttl = 720 * time.Hour
		}
	}
	exp := now.Add(ttl)
	grp := GroupContextRecord{
		ID:                      newID("tgrp"),
		TenantID:                tenantID,
		AccountID:               accountID,
		Title:                   title,
		Purpose:                 purpose,
		MemberPeerIDs:           uniqueMembers,
		IsolationMode:           IsolationModeStrictEphemeral,
		AllowPersonalMemory:     false,
		AllowLocalVault:         false,
		AllowPersonalConnectors: false,
		Status:                  GroupStatusActive,
		ExpiresAt:               &exp,
		CreatedAt:               now,
		UpdatedAt:               now,
	}
	if err := AssertGroupIsolation(grp, now); err != nil {
		return GroupContextRecord{}, err
	}
	if err := s.repo.CreateGroupContext(ctx, grp); err != nil {
		return GroupContextRecord{}, err
	}
	return grp, nil
}

// AssertGroupIsolation verifies hard privacy isolation invariants for an ephemeral group assistant context.
func AssertGroupIsolation(grp GroupContextRecord, now time.Time) error {
	if grp.IsolationMode != IsolationModeStrictEphemeral ||
		grp.AllowPersonalMemory ||
		grp.AllowLocalVault ||
		grp.AllowPersonalConnectors {
		return ErrGroupIsolationViolation
	}
	if grp.Status != GroupStatusActive {
		return ErrGroupClosed
	}
	if grp.ExpiresAt != nil && !grp.ExpiresAt.After(now) {
		return ErrGroupClosed
	}
	return nil
}

// ListGroupContexts returns the owner's isolated group contexts.
func (s *Service) ListGroupContexts(ctx context.Context, tenantID, accountID string) ([]GroupContextRecord, error) {
	return s.repo.ListGroupContexts(ctx, tenantID, accountID)
}

// ListGroupMessages returns the isolated group record and messages strictly belonging to that group.
func (s *Service) ListGroupMessages(ctx context.Context, tenantID, accountID, groupID string) (GroupContextRecord, []GroupMessageRecord, error) {
	if err := validateTrustStrings(tenantID, accountID, groupID); err != nil {
		return GroupContextRecord{}, nil, err
	}
	grp, found, err := s.repo.GetGroupContext(ctx, tenantID, accountID, groupID)
	if err != nil {
		return GroupContextRecord{}, nil, err
	}
	if !found {
		return GroupContextRecord{}, nil, ErrNotFound
	}
	msgs, err := s.repo.ListGroupMessages(ctx, tenantID, accountID, groupID)
	if err != nil {
		return GroupContextRecord{}, nil, err
	}
	return grp, msgs, nil
}

// PostGroupMessage appends one message strictly inside an active isolated group context.
func (s *Service) PostGroupMessage(ctx context.Context, tenantID, accountID, groupID, senderLabel, body string) (GroupMessageRecord, error) {
	if err := validateTrustStrings(tenantID, accountID, groupID, senderLabel, body); err != nil {
		return GroupMessageRecord{}, err
	}
	grp, found, err := s.repo.GetGroupContext(ctx, tenantID, accountID, groupID)
	if err != nil {
		return GroupMessageRecord{}, err
	}
	if !found {
		return GroupMessageRecord{}, ErrNotFound
	}
	now := s.now().UTC()
	if err := AssertGroupIsolation(grp, now); err != nil {
		return GroupMessageRecord{}, err
	}
	cleanBody := strings.TrimSpace(body)
	if cleanBody == "" || len([]rune(cleanBody)) > 16000 {
		return GroupMessageRecord{}, ErrInvalidInput
	}
	if ContainsPotentialSecret([]byte(cleanBody)) {
		return GroupMessageRecord{}, ErrSecretScanBlocked
	}
	label := strings.TrimSpace(senderLabel)
	if label == "" {
		label = "You"
	}
	if len([]rune(label)) > 120 {
		return GroupMessageRecord{}, ErrInvalidInput
	}
	msg := GroupMessageRecord{
		ID:             newID("tgmsg"),
		GroupContextID: grp.ID,
		TenantID:       tenantID,
		AccountID:      accountID,
		SenderLabel:    label,
		Body:           cleanBody,
		CreatedAt:      now,
	}
	if err := s.repo.CreateGroupMessage(ctx, msg); err != nil {
		return GroupMessageRecord{}, err
	}
	return msg, nil
}

// CloseGroupContext immediately terminates an ephemeral group assistant context.
func (s *Service) CloseGroupContext(ctx context.Context, tenantID, accountID, groupID string) (GroupContextRecord, error) {
	if err := validateTrustStrings(tenantID, accountID, groupID); err != nil {
		return GroupContextRecord{}, err
	}
	grp, found, err := s.repo.GetGroupContext(ctx, tenantID, accountID, groupID)
	if err != nil {
		return GroupContextRecord{}, err
	}
	if !found {
		return GroupContextRecord{}, ErrNotFound
	}
	now := s.now().UTC()
	grp.Status = GroupStatusClosed
	grp.ClosedAt = &now
	grp.UpdatedAt = now
	if err := s.repo.UpdateGroupContext(ctx, grp); err != nil {
		return GroupContextRecord{}, err
	}
	return grp, nil
}

// IsolatedGroupPromptSnapshot is the strictly sandboxed prompt context built for
// temporary multi-person group assistants. It structurally excludes personal
// memory, personal profile, local vaults, and personal connectors.
type IsolatedGroupPromptSnapshot struct {
	GroupID                 string
	Title                   string
	Purpose                 string
	IsolationMode           string
	AllowPersonalMemory     bool
	AllowLocalVault         bool
	AllowPersonalConnectors bool
	Messages                []GroupMessageRecord
}

// BuildIsolatedGroupPromptContext returns a strictly isolated context containing
// ONLY messages explicitly posted inside groupID, proving zero reads from personal
// memory or local vaults.
func (s *Service) BuildIsolatedGroupPromptContext(ctx context.Context, tenantID, accountID, groupID string) (IsolatedGroupPromptSnapshot, error) {
	grp, msgs, err := s.ListGroupMessages(ctx, tenantID, accountID, groupID)
	if err != nil {
		return IsolatedGroupPromptSnapshot{}, err
	}
	if err := AssertGroupIsolation(grp, s.now().UTC()); err != nil {
		return IsolatedGroupPromptSnapshot{}, err
	}
	return IsolatedGroupPromptSnapshot{
		GroupID:                 grp.ID,
		Title:                   grp.Title,
		Purpose:                 grp.Purpose,
		IsolationMode:           grp.IsolationMode,
		AllowPersonalMemory:     false,
		AllowLocalVault:         false,
		AllowPersonalConnectors: false,
		Messages:                msgs,
	}, nil
}

func (s *Service) decryptPayloadPreview(ex ExchangeRecord) map[string]any {
	if s.box == nil || len(ex.PayloadSealed) == 0 {
		return nil
	}
	aad, err := secretbox.BuildAAD("trust_a2a_exchanges", ex.TenantID, ex.ID, "payload_sealed")
	if err != nil {
		return nil
	}
	raw, err := s.box.OpenWithAAD(ex.PayloadSealed, aad)
	if err != nil {
		return nil
	}
	return buildPayloadPreview(ex.Protocol, raw)
}

func buildPayloadPreview(protocol string, raw []byte) map[string]any {
	switch protocol {
	case ProtocolScheduleAvailability:
		var p ScheduleAvailabilityPayload
		if json.Unmarshal(raw, &p) == nil {
			return map[string]any{
				"request_id":       p.RequestID,
				"timezone":         p.Timezone,
				"duration_minutes": p.DurationMinutes,
				"decision":         p.Decision,
				"free_slots_count": len(p.FreeSlots),
				"free_slots":       p.FreeSlots,
			}
		}
	case ProtocolFileTransfer:
		var p FileTransferPayload
		if json.Unmarshal(raw, &p) == nil {
			// Preview intentionally omits raw base64 content bytes for lightweight listing.
			return map[string]any{
				"file_name":   p.FileName,
				"media_type":  p.MediaType,
				"size_bytes":  p.SizeBytes,
				"file_sha256": p.FileSHA256,
				"note":        p.Note,
			}
		}
	case ProtocolTaskSync:
		var p TaskSyncPayload
		if json.Unmarshal(raw, &p) == nil {
			out := map[string]any{
				"collab_item_id":  p.CollabItemID,
				"title":           p.Title,
				"status":          p.Status,
				"owner_side":      p.OwnerSide,
				"revision":        p.Revision,
				"checkpoint_note": p.CheckpointNote,
			}
			if p.DueAt != nil {
				out["due_at"] = p.DueAt.UTC().Format(time.RFC3339)
			}
			return out
		}
	}
	return nil
}
