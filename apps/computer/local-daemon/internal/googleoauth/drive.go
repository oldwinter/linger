package googleoauth

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

const defaultDriveFields = "id,name,mimeType,size,modifiedTime,webViewLink,parents,trashed"

// DriveClient calls Google's official Drive v3 REST API directly using OAuth
// tokens managed by Manager.
type DriveClient struct {
	api apiClient
}

// NewDriveClient constructs a direct Google Drive REST API adapter.
func NewDriveClient(manager *Manager) *DriveClient {
	base := DefaultDriveAPIBase
	if manager != nil {
		base = manager.endpoints.DriveBase
	}
	return &DriveClient{api: newAPIClient(manager, "drive", base, defaultMaxJSONBytes)}
}

// DriveFile represents metadata for one Google Drive file or folder.
type DriveFile struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	MimeType     string   `json:"mimeType"`
	Size         string   `json:"size,omitempty"`
	ModifiedTime string   `json:"modifiedTime,omitempty"`
	WebViewLink  string   `json:"webViewLink,omitempty"`
	Parents      []string `json:"parents,omitempty"`
	Trashed      bool     `json:"trashed,omitempty"`
}

// DriveFileList is one page of Google Drive search or listing results.
type DriveFileList struct {
	Files         []DriveFile `json:"files"`
	NextPageToken string      `json:"nextPageToken,omitempty"`
}

// ListFilesOptions controls Google Drive file listing and search queries.
type ListFilesOptions struct {
	Query                     string
	PageSize                  int
	PageToken                 string
	OrderBy                   string
	IncludeItemsFromAllDrives bool
}

// ListFiles lists or searches Google Drive files matching opts.
func (c *DriveClient) ListFiles(ctx context.Context, opts ListFilesOptions) (DriveFileList, error) {
	q := url.Values{
		"fields": {"nextPageToken,files(" + defaultDriveFields + ")"},
	}
	if strings.TrimSpace(opts.Query) != "" {
		q.Set("q", strings.TrimSpace(opts.Query))
	}
	if opts.PageSize > 0 {
		q.Set("pageSize", strconv.Itoa(min(opts.PageSize, 100)))
	}
	if strings.TrimSpace(opts.PageToken) != "" {
		q.Set("pageToken", strings.TrimSpace(opts.PageToken))
	}
	if strings.TrimSpace(opts.OrderBy) != "" {
		q.Set("orderBy", strings.TrimSpace(opts.OrderBy))
	}
	if opts.IncludeItemsFromAllDrives {
		q.Set("includeItemsFromAllDrives", "true")
		q.Set("supportsAllDrives", "true")
	}
	var out DriveFileList
	if err := c.api.doJSON(ctx, http.MethodGet, "/drive/v3/files", q, nil, &out); err != nil {
		return DriveFileList{}, err
	}
	if out.Files == nil {
		out.Files = []DriveFile{}
	}
	return out, nil
}

// GetFile fetches metadata for a single Google Drive file.
func (c *DriveClient) GetFile(ctx context.Context, fileID string) (DriveFile, error) {
	escapedID, err := validatePathSegment("file_id", fileID)
	if err != nil {
		return DriveFile{}, err
	}
	q := url.Values{
		"fields":            {defaultDriveFields},
		"supportsAllDrives": {"true"},
	}
	var out DriveFile
	if err := c.api.doJSON(ctx, http.MethodGet, "/drive/v3/files/"+escapedID, q, nil, &out); err != nil {
		return DriveFile{}, err
	}
	return out, nil
}

// DownloadFile fetches binary file content from Google Drive up to maxBytes
// (defaulting to 10 MiB and failing closed with ErrResponseTooLarge if exceeded).
func (c *DriveClient) DownloadFile(ctx context.Context, fileID string, maxBytes int64) ([]byte, error) {
	escapedID, err := validatePathSegment("file_id", fileID)
	if err != nil {
		return nil, err
	}
	if maxBytes <= 0 || maxBytes > defaultMaxMediaBytes {
		maxBytes = defaultMaxMediaBytes
	}
	q := url.Values{
		"alt":               {"media"},
		"supportsAllDrives": {"true"},
	}
	return c.api.doRaw(ctx, http.MethodGet, "/drive/v3/files/"+escapedID, q, nil, "", maxBytes)
}

// ExportFile exports a Google Workspace document (Docs, Sheets, Slides) as
// mimeType up to maxBytes (failing closed with ErrResponseTooLarge if exceeded).
func (c *DriveClient) ExportFile(ctx context.Context, fileID, mimeType string, maxBytes int64) ([]byte, error) {
	escapedID, err := validatePathSegment("file_id", fileID)
	if err != nil {
		return nil, err
	}
	mimeType = strings.TrimSpace(mimeType)
	if mimeType == "" || len(mimeType) > 128 || strings.ContainsAny(mimeType, "\r\n\x00 ") {
		return nil, fmt.Errorf("%w: invalid export mimeType", ErrInvalidInput)
	}
	if maxBytes <= 0 || maxBytes > defaultMaxMediaBytes {
		maxBytes = defaultMaxMediaBytes
	}
	q := url.Values{"mimeType": {mimeType}}
	return c.api.doRaw(ctx, http.MethodGet, "/drive/v3/files/"+escapedID+"/export", q, nil, "", maxBytes)
}
