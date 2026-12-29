package store

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

const canonicalEffectiveOwnerExpr = "COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)"

func TestEffectiveOwnerPredicatesAcrossExternalChannelsVoiceLiveAndPersonalPulse(t *testing.T) {
	t.Parallel()

	t.Run("AuthorizeExternalChannelRead uses effective owner for sponsor and predicate", func(t *testing.T) {
		for _, want := range []string{
			canonicalEffectiveOwnerExpr + "::text AS sponsor_actor_id",
			canonicalEffectiveOwnerExpr + " = caller.id",
			"registration.agent_type = 'general' AND registration.visibility_scope = 'workspace'",
		} {
			if !strings.Contains(authorizeExternalChannelRead, want) {
				t.Fatalf("authorizeExternalChannelRead missing %q:\n%s", want, authorizeExternalChannelRead)
			}
		}
		for _, forbid := range []string{
			"registration.created_by_actor_id AS sponsor_actor_id",
			"registration.created_by_actor_id = caller.id",
		} {
			if strings.Contains(authorizeExternalChannelRead, forbid) {
				t.Fatalf("authorizeExternalChannelRead contains raw creator leak %q:\n%s", forbid, authorizeExternalChannelRead)
			}
		}
	})

	t.Run("AuthorizeExternalChannelWrite uses effective owner for sponsor and predicate", func(t *testing.T) {
		for _, want := range []string{
			canonicalEffectiveOwnerExpr + "::text AS sponsor_actor_id",
			canonicalEffectiveOwnerExpr + " = caller.id",
		} {
			if !strings.Contains(authorizeExternalChannelWrite, want) {
				t.Fatalf("authorizeExternalChannelWrite missing %q:\n%s", want, authorizeExternalChannelWrite)
			}
		}
		for _, forbid := range []string{
			"registration.created_by_actor_id AS sponsor_actor_id",
			"registration.created_by_actor_id = caller.id",
		} {
			if strings.Contains(authorizeExternalChannelWrite, forbid) {
				t.Fatalf("authorizeExternalChannelWrite contains raw creator leak %q:\n%s", forbid, authorizeExternalChannelWrite)
			}
		}
	})

	t.Run("GetExternalChannelAgentInfo projects effective owner as sponsor_actor_id", func(t *testing.T) {
		want := canonicalEffectiveOwnerExpr + "::text AS sponsor_actor_id"
		if !strings.Contains(getExternalChannelAgentInfo, want) {
			t.Fatalf("getExternalChannelAgentInfo missing %q:\n%s", want, getExternalChannelAgentInfo)
		}
		if strings.Contains(getExternalChannelAgentInfo, "registration.created_by_actor_id AS sponsor_actor_id") {
			t.Fatalf("getExternalChannelAgentInfo contains raw creator leak:\n%s", getExternalChannelAgentInfo)
		}
	})

	t.Run("GetVoiceLiveComputerTarget authorizes effective owner", func(t *testing.T) {
		want := canonicalEffectiveOwnerExpr + "=$3::text"
		if !strings.Contains(getVoiceLiveComputerTarget, want) {
			t.Fatalf("getVoiceLiveComputerTarget missing %q:\n%s", want, getVoiceLiveComputerTarget)
		}
		if strings.Contains(getVoiceLiveComputerTarget, "registration.created_by_actor_id=") {
			t.Fatalf("getVoiceLiveComputerTarget contains raw creator leak:\n%s", getVoiceLiveComputerTarget)
		}
	})

	t.Run("ListRecentOwnerWorkItemsForPulse resolves sponsored agent effective owner", func(t *testing.T) {
		want := canonicalEffectiveOwnerExpr + " = $2::text"
		if !strings.Contains(listRecentOwnerWorkItemsForPulse, want) {
			t.Fatalf("listRecentOwnerWorkItemsForPulse missing %q:\n%s", want, listRecentOwnerWorkItemsForPulse)
		}
		if strings.Contains(listRecentOwnerWorkItemsForPulse, "registration.created_by_actor_id =") {
			t.Fatalf("listRecentOwnerWorkItemsForPulse contains raw creator leak:\n%s", listRecentOwnerWorkItemsForPulse)
		}
	})
}

func TestNoRawAgentRegistrationCreatedByOwnershipLeakInAuditedSQLFiles(t *testing.T) {
	t.Parallel()

	rawRegCreatedByRe := regexp.MustCompile(`\b(?:registration|reg|another_me)\.created_by_actor_id\b`)
	files := []string{
		"external_channels.sql",
		"voice_live.sql",
		"personal_pulse.sql",
	}
	for _, name := range files {
		t.Run(name, func(t *testing.T) {
			rawBytes, err := os.ReadFile(filepath.Join("queries", name))
			if err != nil {
				t.Fatalf("read queries/%s: %v", name, err)
			}
			for lineNum, line := range strings.Split(string(rawBytes), "\n") {
				trimmed := strings.TrimSpace(line)
				if strings.HasPrefix(trimmed, "--") {
					continue
				}
				if !rawRegCreatedByRe.MatchString(trimmed) {
					continue
				}
				if !strings.Contains(trimmed, canonicalEffectiveOwnerExpr) {
					t.Fatalf("queries/%s:%d references agent_registrations.created_by_actor_id outside canonical effective-owner COALESCE: %s", name, lineNum+1, trimmed)
				}
			}
		})
	}
}
