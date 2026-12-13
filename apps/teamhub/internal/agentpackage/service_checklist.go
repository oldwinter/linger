package agentpackage

import (
	"fmt"
	"slices"
	"strings"
)

func buildAgentPostImportChecklist(
	parsed ParsedPackage,
	agentActorID, agentDisplayName string,
	resolution RuntimeResolution,
) []PostImportChecklistItem {
	items := make([]PostImportChecklistItem, 0)
	slug := parsed.Slug
	if agentDisplayName == "" {
		agentDisplayName = parsed.Manifest.Agent.Name
	}

	// 1. Runtime mapping notices (downgrade or needs_setup).
	if resolution.Status == "needs_setup" {
		items = append(items, PostImportChecklistItem{
			Category:     "runtime_mapping",
			Severity:     "action_required",
			AgentSlug:    slug,
			AgentActorID: agentActorID,
			AgentName:    agentDisplayName,
			Title:        "Connect a computer and select a runtime",
			Detail:       nonEmptyOrDefault(resolution.Reason, "Select a target computer, workspace, runtime, and model before importing."),
		})
	} else if resolution.MatchKind == "same_harness_fallback" || resolution.MatchKind == "cross_harness_fallback" {
		items = append(items, PostImportChecklistItem{
			Category:     "runtime_mapping",
			Severity:     "info",
			AgentSlug:    slug,
			AgentActorID: agentActorID,
			AgentName:    agentDisplayName,
			Title:        fmt.Sprintf("Runtime mapped to %s / %s", resolution.RuntimeType, resolution.Model),
			Detail:       resolution.Reason,
			Metadata: map[string]any{
				"match_kind":   resolution.MatchKind,
				"runtime_type": resolution.RuntimeType,
				"model":        resolution.Model,
			},
		})
	}

	// 2. OAuth connectors to reconnect.
	connectors := slices.Clone(parsed.Manifest.RequiredConnectors)
	if parsed.IntegrationsChecklist != nil {
		connectors = append(connectors, parsed.IntegrationsChecklist.OAuthConnectors...)
	}
	for _, conn := range sortedUniqueStrings(connectors) {
		items = append(items, PostImportChecklistItem{
			Category:     "oauth_connector",
			Severity:     "action_required",
			AgentSlug:    slug,
			AgentActorID: agentActorID,
			AgentName:    agentDisplayName,
			Title:        fmt.Sprintf("Reconnect %s integration", conn),
			Detail:       fmt.Sprintf("Authorize %s on this device and grant access to %s.", conn, agentDisplayName),
			TargetName:   conn,
			Metadata:     map[string]any{"connector": conn},
		})
	}

	// 3. MCP servers needing credentials, stdio review, or local/intranet confirmation.
	for _, srv := range parsed.MCPServers {
		switch {
		case srv.Transport == "stdio":
			detail := fmt.Sprintf("Stdio MCP %q (%s) was imported disabled. Review its command/args", srv.Name, srv.Command)
			if len(srv.RequiredEnvKeys) > 0 {
				detail += fmt.Sprintf(" and supply environment keys (%s)", strings.Join(srv.RequiredEnvKeys, ", "))
			}
			detail += " before enabling."
			items = append(items, PostImportChecklistItem{
				Category:     "mcp_stdio_review",
				Severity:     "action_required",
				AgentSlug:    slug,
				AgentActorID: agentActorID,
				AgentName:    agentDisplayName,
				Title:        fmt.Sprintf("Review & enable stdio MCP %q", srv.Name),
				Detail:       detail,
				TargetName:   srv.Name,
				Metadata: map[string]any{
					"transport":         srv.Transport,
					"command":           srv.Command,
					"args":              srv.Args,
					"required_env_keys": srv.RequiredEnvKeys,
					"allowed_tools":     srv.AllowedTools,
				},
			})
		case srv.Locality == "local_or_private":
			detail := fmt.Sprintf("Local/intranet HTTP MCP %q (%s) is preserved as a template and disabled by default.", srv.Name, srv.URL)
			if len(srv.RequiredSecretKeys) > 0 {
				detail += fmt.Sprintf(" Required headers: %s.", strings.Join(srv.RequiredSecretKeys, ", "))
			}
			items = append(items, PostImportChecklistItem{
				Category:     "mcp_local_http",
				Severity:     "action_required",
				AgentSlug:    slug,
				AgentActorID: agentActorID,
				AgentName:    agentDisplayName,
				Title:        fmt.Sprintf("Confirm local HTTP MCP %q", srv.Name),
				Detail:       detail,
				TargetName:   srv.Name,
				Metadata: map[string]any{
					"transport":            srv.Transport,
					"url":                  srv.URL,
					"required_secret_keys": srv.RequiredSecretKeys,
					"allowed_tools":        srv.AllowedTools,
				},
			})
		case srv.AuthRequired || len(srv.RequiredSecretKeys) > 0:
			detail := fmt.Sprintf("HTTP MCP %q (%s) was imported disabled because credentials are never exported.", srv.Name, srv.URL)
			if len(srv.RequiredSecretKeys) > 0 {
				detail += fmt.Sprintf(" Configure header(s): %s.", strings.Join(srv.RequiredSecretKeys, ", "))
			}
			items = append(items, PostImportChecklistItem{
				Category:     "mcp_credentials",
				Severity:     "action_required",
				AgentSlug:    slug,
				AgentActorID: agentActorID,
				AgentName:    agentDisplayName,
				Title:        fmt.Sprintf("Add credentials for MCP %q", srv.Name),
				Detail:       detail,
				TargetName:   srv.Name,
				Metadata: map[string]any{
					"transport":            srv.Transport,
					"url":                  srv.URL,
					"required_secret_keys": srv.RequiredSecretKeys,
					"allowed_tools":        srv.AllowedTools,
				},
			})
		}
	}

	// 4. Routines: direct-room disabled routines vs group-room routines requiring manual placement.
	for _, rt := range parsed.Schedules {
		kindLabel := rt.CadenceKind
		if kindLabel == "" && len(rt.Trigger) > 0 {
			types := make([]string, 0, len(rt.Trigger))
			for _, tr := range rt.Trigger {
				types = append(types, tr.Type)
			}
			kindLabel = "event:" + strings.Join(types, ",")
		}
		if rt.RoomScope == "group" {
			roomHint := nonEmptyOrDefault(rt.SourceRoomName, "original group room")
			items = append(items, PostImportChecklistItem{
				Category:     "group_routine",
				Severity:     "review",
				AgentSlug:    slug,
				AgentActorID: agentActorID,
				AgentName:    agentDisplayName,
				Title:        fmt.Sprintf("Recreate group routine %q", rt.Name),
				Detail:       fmt.Sprintf("Routine %q (%s, %s) originally ran in group room %q and was not added to Direct Room.", rt.Name, kindLabel, rt.Timezone, roomHint),
				TargetName:   rt.Name,
				Metadata: map[string]any{
					"room_scope":       "group",
					"source_room_name": rt.SourceRoomName,
					"cadence_kind":     rt.CadenceKind,
					"timezone":         rt.Timezone,
					"instruction":      truncateUTF8Bytes(rt.Instruction, 300),
				},
			})
			continue
		}
		detail := fmt.Sprintf("Routine %q (%s, %s) was imported disabled to prevent duplicate runs.", rt.Name, kindLabel, rt.Timezone)
		if len(rt.Trigger) > 0 {
			detail += " Reconnect the corresponding app before enabling."
		}
		items = append(items, PostImportChecklistItem{
			Category:     "routine_enable",
			Severity:     "review",
			AgentSlug:    slug,
			AgentActorID: agentActorID,
			AgentName:    agentDisplayName,
			Title:        fmt.Sprintf("Review & enable routine %q", rt.Name),
			Detail:       detail,
			TargetName:   rt.Name,
			Metadata: map[string]any{
				"cadence_kind": rt.CadenceKind,
				"timezone":     rt.Timezone,
				"was_enabled":  rt.WasEnabled,
				"has_trigger":  len(rt.Trigger) > 0,
			},
		})
	}

	// 5. Look Around sweep config (imported disabled).
	if parsed.LookAround != nil {
		items = append(items, PostImportChecklistItem{
			Category:     "look_around_enable",
			Severity:     "review",
			AgentSlug:    slug,
			AgentActorID: agentActorID,
			AgentName:    agentDisplayName,
			Title:        "Review & enable Look Around sweeps",
			Detail:       fmt.Sprintf("Look Around (%s, %s) was imported disabled. Verify monitored repos/channels before enabling.", parsed.LookAround.CadencePreset, parsed.LookAround.Timezone),
			TargetName:   "look_around",
			Metadata: map[string]any{
				"cadence_preset": parsed.LookAround.CadencePreset,
				"timezone":       parsed.LookAround.Timezone,
				"was_enabled":    parsed.LookAround.WasEnabled,
				"scope_repos":    parsed.LookAround.ScopeRepos,
				"scope_channels": parsed.LookAround.ScopeChannels,
			},
		})
	}

	// 6. Stripped webhooks and external channel bindings/askers.
	if parsed.IntegrationsChecklist != nil {
		for _, wh := range parsed.IntegrationsChecklist.Webhooks {
			items = append(items, PostImportChecklistItem{
				Category:     "webhook_recreate",
				Severity:     "review",
				AgentSlug:    slug,
				AgentActorID: agentActorID,
				AgentName:    agentDisplayName,
				Title:        fmt.Sprintf("Recreate inbound webhook %q (%s)", wh.Name, wh.Adapter),
				Detail:       fmt.Sprintf("Webhook signing secrets are never exported. Recreate %q with adapter %s and update upstream delivery URL.", wh.Name, wh.Adapter),
				TargetName:   wh.Name,
				Metadata: map[string]any{
					"adapter":             wh.Adapter,
					"filters":             wh.Filters,
					"rate_limit_per_hour": wh.RateLimitPerHour,
				},
			})
		}
		for _, ch := range parsed.IntegrationsChecklist.ExternalChannelBindings {
			label := nonEmptyOrDefault(ch.WorkspaceName, ch.Provider+":"+ch.WorkspaceID)
			items = append(items, PostImportChecklistItem{
				Category:     "external_channel_reconnect",
				Severity:     "review",
				AgentSlug:    slug,
				AgentActorID: agentActorID,
				AgentName:    agentDisplayName,
				Title:        fmt.Sprintf("Reconnect %s channel %q", ch.Provider, label),
				Detail:       fmt.Sprintf("External channel credentials are never exported. Rebind %s workspace %q on this device.", ch.Provider, label),
				TargetName:   label,
				Metadata: map[string]any{
					"provider":            ch.Provider,
					"workspace_id":        ch.WorkspaceID,
					"workspace_name":      ch.WorkspaceName,
					"external_bot_handle": ch.ExternalBotHandle,
				},
			})
		}
	}

	return items
}
