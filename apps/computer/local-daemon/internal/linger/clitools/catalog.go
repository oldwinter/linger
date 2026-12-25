// Package clitools manages a closed set of host CLI tools for the Computer owner.
package clitools

import (
	"runtime"
	"slices"
)

// Package identifiers and argv only come from these recipes. The three
// lifecycle exceptions install native artifacts or initialize the CLI.
type recipe struct {
	id, name, category                    string
	featured                              bool
	brew, npm                             string
	npmFirst, cask, allowLifecycleScripts bool
	login, sandboxLogin                   string
	host                                  string
	auth, fallback                        []string
}

var catalog = []recipe{
	{id: "gh", name: "GitHub CLI", category: "code", featured: true, brew: "gh", login: "gh auth login", sandboxLogin: "gh auth login --insecure-storage", host: "api.github.com", auth: []string{"auth", "status", "--json", "hosts"}, fallback: []string{"auth", "status"}},
	{id: "linear", name: "Linear CLI", category: "code", featured: true, brew: "schpet/tap/linear", npm: "@schpet/linear-cli", allowLifecycleScripts: true, login: "linear auth login --oauth", sandboxLogin: "linear auth login --oauth --plaintext", host: "api.linear.app", auth: []string{"auth", "whoami"}},
	{id: "glab", name: "GitLab CLI", category: "code", brew: "glab", login: "glab auth login", host: "gitlab.com", auth: []string{"auth", "status"}},
	{id: "obsidian", name: "Obsidian CLI", category: "knowledge", featured: true, brew: "obsidian", cask: true},
	{id: "opencli", name: "OpenCLI", category: "knowledge", featured: true, npm: "@jackwener/opencli", allowLifecycleScripts: true, login: "opencli doctor"},
	{id: "rg", name: "ripgrep", category: "knowledge", featured: true, brew: "ripgrep"},
	{id: "fd", name: "fd", category: "knowledge", brew: "fd"},
	{id: "yq", name: "yq", category: "knowledge", brew: "yq"},
	{id: "uv", name: "uv", category: "knowledge", featured: true, brew: "uv"},
	{id: "just", name: "just", category: "knowledge", brew: "just"},
	{id: "rclone", name: "rclone", category: "knowledge", brew: "rclone", login: "rclone config"},
	{id: "all-cli", name: "all-cli", category: "knowledge", brew: "oldwinter/tap/all-cli"},
	{id: "vercel", name: "Vercel CLI", category: "cloud", featured: true, npm: "vercel", npmFirst: true, brew: "vercel-cli", host: "api.vercel.com", auth: []string{"whoami", "--format", "json"}, fallback: []string{"whoami"}, login: "vercel login"},
	{id: "wrangler", name: "Cloudflare Wrangler", category: "cloud", npm: "wrangler", npmFirst: true, brew: "cloudflare-wrangler", host: "api.cloudflare.com", auth: []string{"whoami", "--json"}, fallback: []string{"whoami"}, login: "wrangler login"},
	{id: "railway", name: "Railway CLI", category: "cloud", brew: "railway", host: "backboard.railway.com", auth: []string{"whoami", "--json"}, fallback: []string{"whoami"}, login: "railway login"},
	{id: "netlify", name: "Netlify CLI", category: "cloud", npm: "netlify-cli", npmFirst: true, allowLifecycleScripts: true, brew: "netlify-cli", host: "api.netlify.com", auth: []string{"api", "getCurrentUser"}, login: "netlify login"},
	{id: "aws", name: "AWS CLI", category: "cloud", brew: "awscli", login: "aws configure"},
	{id: "docker", name: "Docker CLI", category: "infra", brew: "docker"},
	{id: "kubectl", name: "kubectl", category: "infra", brew: "kubernetes-cli"},
}

func lookup(id string) (recipe, bool) {
	for _, r := range catalog {
		if r.id == id {
			return r, true
		}
	}
	return recipe{}, false
}

func (r recipe) installers() []string {
	list := []string{}
	if r.brew != "" && runtime.GOOS != "windows" && (!r.cask || runtime.GOOS == "darwin") {
		list = append(list, "brew")
	}
	if r.npm != "" {
		list = append(list, "npm")
	}
	if r.npmFirst {
		slices.Reverse(list)
	}
	return list
}

// Prerequisite reports a detected package manager or companion executable.
type Prerequisite struct {
	Installed     bool   `json:"installed"`
	Version       string `json:"version,omitempty"`
	Path          string `json:"path,omitempty"`
	GlobalBin     string `json:"global_bin,omitempty"`
	SchemaVersion string `json:"schema_version,omitempty"`
	Active        *bool  `json:"active,omitempty"`
}

// Prerequisites collects the three optional executables checked on each scan.
type Prerequisites struct {
	Brew   Prerequisite `json:"brew"`
	NPM    Prerequisite `json:"npm"`
	AllCLI Prerequisite `json:"all_cli"`
}

// Entry describes one catalog tool and its availability to agents.
type Entry struct {
	keyring              bool
	ID                   string            `json:"id"`
	DisplayName          string            `json:"display_name"`
	Category             string            `json:"category"`
	Featured             bool              `json:"featured"`
	Binary               string            `json:"binary"`
	Installed            bool              `json:"installed"`
	Version              string            `json:"version,omitempty"`
	BinaryPath           string            `json:"binary_path,omitempty"`
	AuthState            string            `json:"auth_state"`
	SandboxReachability  string            `json:"sandbox_reachability"`
	CurrentContext       map[string]string `json:"current_context,omitempty"`
	ContextSource        string            `json:"context_source"`
	SupportedInstallers  []string          `json:"supported_installers"`
	PreferredInstaller   string            `json:"preferred_installer,omitempty"`
	CanInstall           bool              `json:"can_install"`
	InstallBlockedReason string            `json:"install_blocked_reason,omitempty"`
	LoginCommand         string            `json:"login_command,omitempty"`
	SandboxLoginCommand  string            `json:"sandbox_login_command,omitempty"`
	ActiveJobID          string            `json:"active_job_id,omitempty"`
}
