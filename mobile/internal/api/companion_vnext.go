package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// CompanionConnectionCounts tracks active connections held by Companion Gateway.
type CompanionConnectionCounts struct {
	Total int `json:"total"`
	SSE   int `json:"sse"`
	WS    int `json:"ws"`
}

// CompanionHostTelemetry carries live Desktop host OS resource telemetry from /companion/v1/health.
type CompanionHostTelemetry struct {
	Platform         string  `json:"platform"`
	Arch             string  `json:"arch"`
	Hostname         string  `json:"hostname"`
	CPUCount         int     `json:"cpu_count"`
	LoadAvg1m        float64 `json:"load_avg_1m"`
	LoadAvg5m        float64 `json:"load_avg_5m"`
	LoadAvg15m       float64 `json:"load_avg_15m"`
	MemoryTotalBytes int64   `json:"memory_total_bytes"`
	MemoryFreeBytes  int64   `json:"memory_free_bytes"`
	MemoryUsedBytes  int64   `json:"memory_used_bytes"`
	UptimeSec        int64   `json:"uptime_sec"`
}

// CompanionHealth is returned by GET /companion/v1/health (Bearer auth).
type CompanionHealth struct {
	OK                  bool                      `json:"ok"`
	HostID              string                    `json:"host_id"`
	HostName            string                    `json:"host_name"`
	DesktopVersion      string                    `json:"desktop_version"`
	DeviceID            string                    `json:"device_id"`
	ServerTimeMs        int64                     `json:"server_time_ms"`
	UptimeSec           int64                     `json:"uptime_sec"`
	ActiveConnections   CompanionConnectionCounts `json:"active_connections"`
	HerdrCoreAvailable  bool                      `json:"herdr_core_available"`
	WorkspacesAvailable int                       `json:"workspaces_available"`
	HostTelemetry       CompanionHostTelemetry    `json:"host_telemetry"`
}

// CompanionDevice describes one paired mobile device on the active Desktop host.
type CompanionDevice struct {
	DeviceID          string `json:"device_id"`
	DeviceName        string `json:"device_name"`
	Platform          string `json:"platform"`
	AppVersion        string `json:"app_version,omitempty"`
	CreatedAt         string `json:"created_at"`
	LastSeenAt        string `json:"last_seen_at"`
	SessionMode       string `json:"session_mode"`
	IsCurrent         bool   `json:"is_current"`
	ActiveConnections int    `json:"active_connections"`
	ActiveSSE         int    `json:"active_sse"`
	ActiveWS          int    `json:"active_ws"`
}

// CompanionDeviceList is returned by GET /companion/v1/devices (Bearer auth).
type CompanionDeviceList struct {
	CurrentDeviceID string            `json:"current_device_id"`
	Devices         []CompanionDevice `json:"devices"`
}

// CompanionRevokeDeviceResponse is returned by POST /companion/v1/devices/:deviceId/revoke.
type CompanionRevokeDeviceResponse struct {
	Revoked  bool   `json:"revoked"`
	DeviceID string `json:"device_id"`
}

// WorkspaceSummary describes one confined read-only Desktop workspace root.
type WorkspaceSummary struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	RootName    string `json:"root_name"`
	DisplayPath string `json:"display_path"`
	Source      string `json:"source"`
	IsGit       bool   `json:"is_git"`
	Branch      string `json:"branch"`
	HeadSHA     string `json:"head_sha"`
	HeadSubject string `json:"head_subject"`
	DirtyCount  int    `json:"dirty_count"`
	Ahead       int    `json:"ahead"`
	Behind      int    `json:"behind"`
}

// WorkspaceListResponse is returned by GET /companion/v1/workspaces.
type WorkspaceListResponse struct {
	Workspaces []WorkspaceSummary `json:"workspaces"`
}

// WorkspaceTreeEntry describes one file or directory inside a confined workspace.
type WorkspaceTreeEntry struct {
	Name       string `json:"name"`
	Path       string `json:"path"`
	Kind       string `json:"kind"` // "dir" | "file"
	SizeBytes  int64  `json:"size_bytes"`
	ModifiedAt string `json:"modified_at"`
	Restricted bool   `json:"restricted"`
}

// WorkspaceTreeResponse is returned by GET /companion/v1/workspaces/:id/tree.
type WorkspaceTreeResponse struct {
	WorkspaceID  string               `json:"workspace_id"`
	Path         string               `json:"path"`
	ParentPath   string               `json:"parent_path"`
	Entries      []WorkspaceTreeEntry `json:"entries"`
	TotalEntries int                  `json:"total_entries"`
	Truncated    bool                 `json:"truncated"`
}

// WorkspaceFileResponse is returned by GET /companion/v1/workspaces/:id/file.
type WorkspaceFileResponse struct {
	WorkspaceID string `json:"workspace_id"`
	Path        string `json:"path"`
	Name        string `json:"name"`
	SizeBytes   int64  `json:"size_bytes"`
	LineCount   int    `json:"line_count"`
	Language    string `json:"language"`
	IsBinary    bool   `json:"is_binary"`
	Truncated   bool   `json:"truncated"`
	Content     string `json:"content"`
}

// WorkspaceGitFileChange describes one changed or untracked file in git status.
type WorkspaceGitFileChange struct {
	Path           string `json:"path"`
	OrigPath       string `json:"orig_path,omitempty"`
	IndexStatus    string `json:"index_status"`
	WorktreeStatus string `json:"worktree_status"`
	Staged         bool   `json:"staged"`
	Untracked      bool   `json:"untracked"`
	Additions      *int   `json:"additions,omitempty"`
	Deletions      *int   `json:"deletions,omitempty"`
}

// WorkspaceGitCommit describes one recent commit in a git workspace.
type WorkspaceGitCommit struct {
	SHA         string `json:"sha"`
	ShortSHA    string `json:"short_sha"`
	Subject     string `json:"subject"`
	Author      string `json:"author"`
	CommittedAt string `json:"committed_at"`
}

// WorkspaceGitResponse is returned by GET /companion/v1/workspaces/:id/git.
type WorkspaceGitResponse struct {
	WorkspaceID   string                   `json:"workspace_id"`
	IsGit         bool                     `json:"is_git"`
	Branch        string                   `json:"branch"`
	HeadSHA       string                   `json:"head_sha"`
	HeadSubject   string                   `json:"head_subject"`
	Ahead         int                      `json:"ahead"`
	Behind        int                      `json:"behind"`
	DirtyCount    int                      `json:"dirty_count"`
	Files         []WorkspaceGitFileChange `json:"files"`
	Commits       []WorkspaceGitCommit     `json:"commits"`
	DiffPath      string                   `json:"diff_path"`
	Staged        bool                     `json:"staged"`
	Diff          string                   `json:"diff"`
	DiffTruncated bool                     `json:"diff_truncated"`
}

// GetCompanionHealth fetches GET /companion/v1/health with live gateway & host telemetry.
func (c *Client) GetCompanionHealth(ctx context.Context) (CompanionHealth, error) {
	var out CompanionHealth
	err := c.DoJSON(ctx, http.MethodGet, "/companion/v1/health", nil, &out)
	return out, err
}

// ListCompanionDevices fetches GET /companion/v1/devices.
func (c *Client) ListCompanionDevices(ctx context.Context) (CompanionDeviceList, error) {
	var out CompanionDeviceList
	err := c.DoJSON(ctx, http.MethodGet, "/companion/v1/devices", nil, &out)
	return out, err
}

// RevokeCompanionDevice revokes another paired device via POST /companion/v1/devices/:deviceId/revoke.
func (c *Client) RevokeCompanionDevice(ctx context.Context, deviceID string) (CompanionRevokeDeviceResponse, error) {
	deviceID = strings.TrimSpace(deviceID)
	if deviceID == "" {
		return CompanionRevokeDeviceResponse{}, errors.New("api: device ID is required")
	}
	var out CompanionRevokeDeviceResponse
	err := c.DoJSON(ctx, http.MethodPost, "/companion/v1/devices/"+url.PathEscape(deviceID)+"/revoke", struct{}{}, &out)
	return out, err
}

// ListCompanionWorkspaces fetches GET /companion/v1/workspaces.
func (c *Client) ListCompanionWorkspaces(ctx context.Context) ([]WorkspaceSummary, error) {
	var out WorkspaceListResponse
	err := c.DoJSON(ctx, http.MethodGet, "/companion/v1/workspaces", nil, &out)
	return out.Workspaces, err
}

// GetCompanionWorkspaceTree fetches GET /companion/v1/workspaces/:workspaceId/tree.
func (c *Client) GetCompanionWorkspaceTree(ctx context.Context, workspaceID, relPath, query string) (WorkspaceTreeResponse, error) {
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" {
		return WorkspaceTreeResponse{}, errors.New("api: workspace ID is required")
	}
	q := url.Values{}
	if relPath != "" {
		q.Set("path", relPath)
	}
	if strings.TrimSpace(query) != "" {
		q.Set("q", strings.TrimSpace(query))
	}
	var out WorkspaceTreeResponse
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/companion/v1/workspaces/%s/tree%s", url.PathEscape(workspaceID), BuildQuery(q)), nil, &out)
	return out, err
}

// GetCompanionWorkspaceFile fetches GET /companion/v1/workspaces/:workspaceId/file.
func (c *Client) GetCompanionWorkspaceFile(ctx context.Context, workspaceID, relPath string, maxBytes int) (WorkspaceFileResponse, error) {
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" || strings.TrimSpace(relPath) == "" {
		return WorkspaceFileResponse{}, errors.New("api: workspace ID and file path are required")
	}
	q := url.Values{}
	q.Set("path", relPath)
	if maxBytes > 0 {
		q.Set("max_bytes", strconv.Itoa(maxBytes))
	}
	var out WorkspaceFileResponse
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/companion/v1/workspaces/%s/file%s", url.PathEscape(workspaceID), BuildQuery(q)), nil, &out)
	return out, err
}

// GetCompanionWorkspaceGit fetches GET /companion/v1/workspaces/:workspaceId/git.
func (c *Client) GetCompanionWorkspaceGit(ctx context.Context, workspaceID, diffPath string, staged bool) (WorkspaceGitResponse, error) {
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" {
		return WorkspaceGitResponse{}, errors.New("api: workspace ID is required")
	}
	q := url.Values{}
	if strings.TrimSpace(diffPath) != "" {
		q.Set("path", strings.TrimSpace(diffPath))
	}
	if staged {
		q.Set("staged", "true")
	}
	var out WorkspaceGitResponse
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/companion/v1/workspaces/%s/git%s", url.PathEscape(workspaceID), BuildQuery(q)), nil, &out)
	return out, err
}
