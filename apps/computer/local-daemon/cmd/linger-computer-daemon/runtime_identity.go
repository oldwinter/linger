package main

import (
	"path/filepath"
	"strings"

	cfg "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func daemonConfiguredPathSources(configured map[string]string, sourceEnvironment map[string]string) map[string]string {
	if len(configured) == 0 {
		return nil
	}
	sources := make(map[string]string, len(configured))
	for runtimeType, configuredPath := range configured {
		trimmed := strings.TrimSpace(configuredPath)
		if trimmed == "" {
			continue
		}
		if envPath := strings.TrimSpace(cfg.SelectedRuntimePath(sourceEnvironment, runtimeType)); envPath != "" && filepath.Clean(envPath) == filepath.Clean(trimmed) {
			sources[runtimeType] = "env"
		} else {
			sources[runtimeType] = "config"
		}
	}
	return sources
}

func appendRuntimeIdentityLogAttrs(attributes []any, diagnostic provider.RuntimeDiagnostic) []any {
	if diagnostic.AccountEmail != "" {
		attributes = append(attributes, "account_email", diagnostic.AccountEmail)
	}
	if diagnostic.ExecutableOverride != "" {
		attributes = append(attributes, "executable_override", diagnostic.ExecutableOverride)
		if diagnostic.ExecutableOverrideSource != "" {
			attributes = append(attributes, "executable_override_source", diagnostic.ExecutableOverrideSource)
		}
	}
	return attributes
}
