package app

import (
	"context"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentsendmessage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/teambot"
)

const (
	teamBotMasterKeySalt = "simplexai/teambot-master-key/v1"
	teamBotMasterKeyInfo = "teambot-per-member-private-isolation"
)

// registerTeamBots wires TeamHub's B-side Enterprise Intranet Shared Team Bots
// with per-member HKDF encryption, Enterprise RBAC & DLP regex integration,
// tamper-evident zero-plaintext audit forwarding, and the automatic
// Public-Channel Anti-Leak Guard hook on agentsendmessage.Service.
func (a *App) registerTeamBots(cfg config.Config, deps Deps) error {
	if deps.TeamBots != nil {
		a.teamBots = deps.TeamBots
		a.attachTeamBotPublicChannelGuard()
		return nil
	}
	masterKey, err := a.deriveTeamBotMasterKey(cfg)
	if err != nil {
		return err
	}
	if len(masterKey) == 0 {
		return nil
	}
	keys, err := teambot.NewMemberKeyDeriver(masterKey)
	if err != nil {
		return err
	}
	var repo teambot.Repository
	if a.pool != nil {
		repo = teambot.NewPostgresRepository(a.pool)
	} else {
		repo = teambot.NewMemoryRepository()
	}
	svc, err := teambot.NewService(teambot.ServiceOptions{
		Repo: repo,
		Keys: keys,
		Audit: func(ctx context.Context, evt teambot.AuditEvent) {
			if !a.teamBotEnterpriseReady(evt.TenantID) {
				return
			}
			severity := evt.Severity
			if severity == "warn" {
				severity = "warning"
			}
			if severity == "" {
				severity = "info"
			}
			a.enterprise.RecordEventBestEffort(ctx, ent.AppendAuditInput{
				OrgID:    evt.OrgID,
				TenantID: evt.TenantID,
				Category: evt.Category,
				Action:   evt.Action,
				Outcome:  evt.Outcome,
				Severity: severity,
				Actor: ent.AuditActor{
					AccountID: evt.Caller.AccountID,
					ActorID:   evt.Caller.ActorID,
					Email:     evt.Caller.Email,
					Role:      evt.Caller.OrgRole,
				},
				TargetType: evt.TargetType,
				TargetID:   evt.TargetID,
				Metadata:   evt.Metadata,
			})
		},
		OrgRegexProvider: func(ctx context.Context, tenantID, _ string) []policy.RegexRule {
			if !a.teamBotEnterpriseReady(tenantID) {
				return nil
			}
			eff, ok, err := a.enterprise.EffectivePolicy(ctx, tenantID, policy.PersonalSecurityPolicy{})
			if err != nil || !ok {
				return nil
			}
			return eff.PrivacyRegexRules
		},
	})
	if err != nil {
		return err
	}
	a.teamBots = svc
	a.attachTeamBotPublicChannelGuard()
	return nil
}

func (a *App) teamBotEnterpriseReady(tenantID string) bool {
	return a.cfg.Enterprise.Mode && a.enterprise != nil && strings.TrimSpace(tenantID) != ""
}

func (a *App) attachTeamBotPublicChannelGuard() {
	if a.agentSendMessages == nil || a.teamBots == nil {
		return
	}
	sender, ok := a.agentSendMessages.(interface {
		SetPublicChannelGuard(agentsendmessage.PublicChannelGuard)
	})
	if !ok {
		return
	}
	sender.SetPublicChannelGuard(func(ctx context.Context, tenantID, agentActorID, roomID, candidateBody string) (string, bool, bool, error) {
		sanitized, modified, err := a.teamBots.CheckAgentPublicRoomMessage(ctx, tenantID, agentActorID, roomID, candidateBody)
		if errors.Is(err, teambot.ErrPublicChannelLeakBlocked) {
			return "", false, true, nil
		}
		if err != nil {
			return "", false, false, err
		}
		return sanitized, modified, false, nil
	})
}

func (a *App) deriveTeamBotMasterKey(cfg config.Config) ([]byte, error) {
	if raw := strings.TrimSpace(cfg.ExternalApps.SecretEncryptionKey); raw != "" {
		decoded, err := base64.StdEncoding.DecodeString(raw)
		if err != nil || len(decoded) < 16 {
			return nil, fmt.Errorf("invalid TEAMHUB_SECRET_ENCRYPTION_KEY for team bots")
		}
		return decoded, nil
	}
	seed := a.signingKey
	if len(seed) == 0 && cfg.SigningKey != "" {
		seed = []byte(cfg.SigningKey)
	}
	if len(seed) == 0 {
		return nil, nil
	}
	return hkdf.Key(sha256.New, seed, []byte(teamBotMasterKeySalt), teamBotMasterKeyInfo, 32)
}
