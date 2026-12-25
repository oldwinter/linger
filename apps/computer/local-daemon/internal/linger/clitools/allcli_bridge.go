package clitools

import (
	"context"
	"encoding/json"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

// Enricher adds optional, non-secret context to a native scan.
type Enricher interface {
	Enrich(ctx context.Context, path, binary string, installed []string, offline bool) map[string]map[string]string
}

type allCLIBridge struct {
	probe func(context.Context, command) (string, error)
}

// Keep only known non-secret fields. Never relay arbitrary current fields,
// warnings, diagnostics or command output from third-party tools.
var metadataValue = regexp.MustCompile(`^[a-zA-Z0-9_@][a-zA-Z0-9._@:/+-]{0,95}$`)

func (e *Entry) put(key, value string) bool {
	switch key {
	case "account", "user", "username", "host", "context", "profile", "cluster", "region", "namespace", "team", "project", "organization", "workspace":
	default:
		return false
	}
	if !metadataValue.MatchString(value) || strings.Contains(value, "://") || redact.Text(value) != value {
		return false
	}
	if e.CurrentContext == nil {
		e.CurrentContext = map[string]string{}
	}
	e.CurrentContext[key] = value
	return true
}

func (bridge allCLIBridge) Enrich(parent context.Context, path, bin string, installed []string, offline bool) map[string]map[string]string {
	var ids, hosts []string
	for _, id := range installed {
		r, _ := lookup(id)
		if r.host != "" || r.id == "docker" || r.id == "kubectl" || r.id == "aws" {
			ids = append(ids, r.id)
			if r.host != "" {
				hosts = append(hosts, r.host)
			}
		}
	}
	if len(ids) == 0 {
		return nil
	}
	skip := offline || airgap.Enabled()
	for _, host := range hosts {
		if blocked("context_probe", host) {
			skip = true
		}
	}
	if skip {
		return nil
	}
	ctx, cancel := context.WithTimeout(parent, 5*time.Second)
	defer cancel()
	out, err := bridge.probe(ctx, command{path: bin, searchPath: path, args: []string{"status", "--json", "--tools", strings.Join(ids, ",")}})
	for _, host := range hosts {
		record("context_probe", host, err)
	}
	if err != nil || ctx.Err() != nil {
		return nil
	}
	var report struct {
		Version string `json:"schema_version"`
		Tools   []struct {
			ID      string                                                                                                                               `json:"id"`
			Current struct{ Account, User, Username, Host, Context, Profile, Cluster, Region, Namespace, Team, Project, Organization, Workspace string } `json:"current"`
		} `json:"tools"`
	}
	if json.Unmarshal([]byte(out), &report) != nil || report.Version != "v0.1" || report.Tools == nil {
		return nil
	}
	contexts := map[string]map[string]string{}
	for _, tool := range report.Tools {
		if !slices.Contains(ids, tool.ID) {
			continue
		}
		var entry Entry
		for key, value := range map[string]string{
			"account":      tool.Current.Account,
			"user":         tool.Current.User,
			"username":     tool.Current.Username,
			"host":         tool.Current.Host,
			"context":      tool.Current.Context,
			"profile":      tool.Current.Profile,
			"cluster":      tool.Current.Cluster,
			"region":       tool.Current.Region,
			"namespace":    tool.Current.Namespace,
			"team":         tool.Current.Team,
			"project":      tool.Current.Project,
			"organization": tool.Current.Organization,
			"workspace":    tool.Current.Workspace,
		} {
			entry.put(key, value)
		}
		contexts[tool.ID] = entry.CurrentContext
	}
	return contexts
}
