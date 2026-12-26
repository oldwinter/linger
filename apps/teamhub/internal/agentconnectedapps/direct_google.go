package agentconnectedapps

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// Canonical virtual connection identifiers synthesized for Direct Google OAuth
// accounts that have no Composio external_connections row.
const (
	DirectGoogleGmailConnectionID    = "direct_google_gmail"
	DirectGoogleCalendarConnectionID = "direct_google_google_calendar"
	DirectGoogleDriveConnectionID    = "direct_google_googledrive"
)

type directGoogleAppDescriptor struct {
	appKey         string
	toolkitSlug    string
	displayName    string
	virtualConnID  string
	defaultVersion string
	serviceKey     httpapi.GoogleDirectServiceKey
}

var directGoogleApps = []directGoogleAppDescriptor{
	{
		appKey:         "gmail",
		toolkitSlug:    "gmail",
		displayName:    "Gmail",
		virtualConnID:  DirectGoogleGmailConnectionID,
		defaultVersion: "20261015_00",
		serviceKey:     httpapi.GoogleDirectServiceKeyGmail,
	},
	{
		appKey:         "google_calendar",
		toolkitSlug:    "googlecalendar",
		displayName:    "Google Calendar",
		virtualConnID:  DirectGoogleCalendarConnectionID,
		defaultVersion: "20261010_00",
		serviceKey:     httpapi.GoogleDirectServiceKeyGoogleCalendar,
	},
	{
		appKey:         "googledrive",
		toolkitSlug:    "googledrive",
		displayName:    "Google Drive",
		virtualConnID:  DirectGoogleDriveConnectionID,
		defaultVersion: "20261001_00",
		serviceKey:     httpapi.GoogleDirectServiceKeyGoogleDrive,
	},
}

func directGoogleAppByKey(appKey string) (directGoogleAppDescriptor, bool) {
	for _, desc := range directGoogleApps {
		if desc.appKey == appKey {
			return desc, true
		}
	}
	return directGoogleAppDescriptor{}, false
}

func directGoogleAppByVirtualID(connectionID string) (directGoogleAppDescriptor, bool) {
	for _, desc := range directGoogleApps {
		if desc.virtualConnID == connectionID {
			return desc, true
		}
	}
	return directGoogleAppDescriptor{}, false
}

// IsDirectGoogleVirtualConnectionID reports whether connectionID is one of the
// synthetic connection identifiers served by DirectGoogleToolkitSelector.
func IsDirectGoogleVirtualConnectionID(connectionID string) bool {
	_, ok := directGoogleAppByVirtualID(connectionID)
	return ok
}

type directGoogleToolDef struct {
	slug        string
	appKey      string
	toolkitSlug string
	name        string
	description string
	readOnly    bool
	destructive bool
	alias       bool
	parameters  map[string]any
}

func directGoogleSchema(required []string, properties map[string]any) map[string]any {
	if required == nil {
		required = []string{}
	}
	return map[string]any{
		"type":       "object",
		"required":   required,
		"properties": properties,
	}
}

var directGoogleCatalog = []directGoogleToolDef{
	// Gmail tools.
	{
		slug:        "GMAIL_GET_PROFILE",
		appKey:      "gmail",
		toolkitSlug: "gmail",
		name:        "Get Gmail profile",
		description: "Read the connected Gmail mailbox email address and history metadata.",
		readOnly:    true,
		parameters:  directGoogleSchema(nil, map[string]any{}),
	},
	{
		slug:        "GMAIL_FETCH_EMAILS",
		appKey:      "gmail",
		toolkitSlug: "gmail",
		name:        "List or search Gmail messages",
		description: "List or search Gmail messages matching an optional Gmail search query and label filter.",
		readOnly:    true,
		parameters: directGoogleSchema(nil, map[string]any{
			"query":       map[string]any{"type": "string"},
			"q":           map[string]any{"type": "string"},
			"label_ids":   map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"max_results": map[string]any{"type": "integer", "minimum": 1, "maximum": 100},
			"page_token":  map[string]any{"type": "string"},
		}),
	},
	{
		slug:        "GMAIL_LIST_MESSAGES",
		appKey:      "gmail",
		toolkitSlug: "gmail",
		name:        "List Gmail messages",
		description: "List Gmail messages from the connected mailbox.",
		readOnly:    true,
		alias:       true,
		parameters: directGoogleSchema(nil, map[string]any{
			"query":       map[string]any{"type": "string"},
			"q":           map[string]any{"type": "string"},
			"label_ids":   map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"max_results": map[string]any{"type": "integer", "minimum": 1, "maximum": 100},
			"page_token":  map[string]any{"type": "string"},
		}),
	},
	{
		slug:        "GMAIL_SEARCH",
		appKey:      "gmail",
		toolkitSlug: "gmail",
		name:        "Search Gmail messages",
		description: "Search Gmail messages using Gmail search syntax.",
		readOnly:    true,
		alias:       true,
		parameters: directGoogleSchema(nil, map[string]any{
			"query":       map[string]any{"type": "string"},
			"q":           map[string]any{"type": "string"},
			"max_results": map[string]any{"type": "integer", "minimum": 1, "maximum": 100},
			"page_token":  map[string]any{"type": "string"},
		}),
	},
	{
		slug:        "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
		appKey:      "gmail",
		toolkitSlug: "gmail",
		name:        "Get Gmail message",
		description: "Read one Gmail message by message ID.",
		readOnly:    true,
		parameters: directGoogleSchema([]string{"message_id"}, map[string]any{
			"message_id": map[string]any{"type": "string", "minLength": 1},
			"format":     map[string]any{"type": "string"},
		}),
	},
	{
		slug:        "GMAIL_GET_MESSAGE",
		appKey:      "gmail",
		toolkitSlug: "gmail",
		name:        "Get Gmail message",
		description: "Read one Gmail message by message ID.",
		readOnly:    true,
		alias:       true,
		parameters: directGoogleSchema([]string{"message_id"}, map[string]any{
			"message_id": map[string]any{"type": "string", "minLength": 1},
			"format":     map[string]any{"type": "string"},
		}),
	},
	{
		slug:        "GMAIL_GET_DRAFT",
		appKey:      "gmail",
		toolkitSlug: "gmail",
		name:        "Get Gmail draft",
		description: "Read one Gmail draft by draft ID.",
		readOnly:    true,
		parameters: directGoogleSchema([]string{"draft_id"}, map[string]any{
			"draft_id": map[string]any{"type": "string", "minLength": 1},
			"format":   map[string]any{"type": "string"},
		}),
	},
	{
		slug:        "GMAIL_CREATE_EMAIL_DRAFT",
		appKey:      "gmail",
		toolkitSlug: "gmail",
		name:        "Create Gmail draft",
		description: "Save a private Gmail draft without sending it.",
		parameters: directGoogleSchema(nil, map[string]any{
			"to":              map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"recipient_email": map[string]any{"type": "string"},
			"cc":              map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"bcc":             map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"subject":         map[string]any{"type": "string"},
			"body":            map[string]any{"type": "string"},
			"body_text":       map[string]any{"type": "string"},
			"thread_id":       map[string]any{"type": "string"},
		}),
	},
	{
		slug:        "GMAIL_UPDATE_DRAFT",
		appKey:      "gmail",
		toolkitSlug: "gmail",
		name:        "Update Gmail draft",
		description: "Update an existing private Gmail draft without sending it.",
		parameters: directGoogleSchema([]string{"draft_id"}, map[string]any{
			"draft_id":        map[string]any{"type": "string", "minLength": 1},
			"to":              map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"recipient_email": map[string]any{"type": "string"},
			"cc":              map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"bcc":             map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"subject":         map[string]any{"type": "string"},
			"body":            map[string]any{"type": "string"},
			"body_text":       map[string]any{"type": "string"},
			"thread_id":       map[string]any{"type": "string"},
		}),
	},
	{
		slug:        "GMAIL_SEND_DRAFT",
		appKey:      "gmail",
		toolkitSlug: "gmail",
		name:        "Send Gmail draft",
		description: "Send a saved Gmail draft after Sponsor confirmation with SHA-256 draft digest verification.",
		destructive: true,
		parameters: directGoogleSchema([]string{"draft_id"}, map[string]any{
			"draft_id": map[string]any{"type": "string", "minLength": 1},
		}),
	},
	{
		slug:        "GMAIL_SEND_EMAIL",
		appKey:      "gmail",
		toolkitSlug: "gmail",
		name:        "Send Gmail email",
		description: "Send an email through Gmail after Sponsor confirmation.",
		destructive: true,
		parameters: directGoogleSchema([]string{"subject"}, map[string]any{
			"to":               map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"recipient_email":  map[string]any{"type": "string"},
			"extra_recipients": map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"cc":               map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"bcc":              map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"subject":          map[string]any{"type": "string"},
			"body":             map[string]any{"type": "string"},
			"message_body":     map[string]any{"type": "string"},
			"body_text":        map[string]any{"type": "string"},
			"thread_id":        map[string]any{"type": "string"},
		}),
	},
	{
		slug:        "GMAIL_REPLY_TO_THREAD",
		appKey:      "gmail",
		toolkitSlug: "gmail",
		name:        "Reply to Gmail thread",
		description: "Send a reply to an existing Gmail thread after Sponsor confirmation.",
		destructive: true,
		parameters: directGoogleSchema([]string{"thread_id"}, map[string]any{
			"thread_id":        map[string]any{"type": "string", "minLength": 1},
			"to":               map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"recipient_email":  map[string]any{"type": "string"},
			"extra_recipients": map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"cc":               map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"bcc":              map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"subject":          map[string]any{"type": "string"},
			"body":             map[string]any{"type": "string"},
			"message_body":     map[string]any{"type": "string"},
			"body_text":        map[string]any{"type": "string"},
		}),
	},

	// Google Calendar tools.
	{
		slug:        "GOOGLECALENDAR_LIST_CALENDARS",
		appKey:      "google_calendar",
		toolkitSlug: "googlecalendar",
		name:        "List Google Calendars",
		description: "List Google Calendars accessible to the connected account.",
		readOnly:    true,
		parameters: directGoogleSchema(nil, map[string]any{
			"max_results": map[string]any{"type": "integer", "minimum": 1, "maximum": 250},
			"page_token":  map[string]any{"type": "string"},
		}),
	},
	{
		slug:        "GOOGLECALENDAR_EVENTS_LIST",
		appKey:      "google_calendar",
		toolkitSlug: "googlecalendar",
		name:        "List Google Calendar events",
		description: "List or search events in a Google Calendar.",
		readOnly:    true,
		parameters: directGoogleSchema(nil, map[string]any{
			"calendar_id":   map[string]any{"type": "string"},
			"query":         map[string]any{"type": "string"},
			"q":             map[string]any{"type": "string"},
			"time_min":      map[string]any{"type": "string"},
			"time_max":      map[string]any{"type": "string"},
			"single_events": map[string]any{"type": "boolean"},
			"order_by":      map[string]any{"type": "string"},
			"max_results":   map[string]any{"type": "integer", "minimum": 1, "maximum": 250},
			"page_token":    map[string]any{"type": "string"},
		}),
	},
	{
		slug:        "GOOGLECALENDAR_LIST_EVENTS",
		appKey:      "google_calendar",
		toolkitSlug: "googlecalendar",
		name:        "List Google Calendar events",
		description: "List or search events in a Google Calendar.",
		readOnly:    true,
		alias:       true,
		parameters: directGoogleSchema(nil, map[string]any{
			"calendar_id":   map[string]any{"type": "string"},
			"query":         map[string]any{"type": "string"},
			"time_min":      map[string]any{"type": "string"},
			"time_max":      map[string]any{"type": "string"},
			"single_events": map[string]any{"type": "boolean"},
			"order_by":      map[string]any{"type": "string"},
			"max_results":   map[string]any{"type": "integer", "minimum": 1, "maximum": 250},
			"page_token":    map[string]any{"type": "string"},
		}),
	},
	{
		slug:        "GOOGLECALENDAR_EVENTS_GET",
		appKey:      "google_calendar",
		toolkitSlug: "googlecalendar",
		name:        "Get Google Calendar event",
		description: "Read one Google Calendar event by event ID.",
		readOnly:    true,
		parameters: directGoogleSchema([]string{"event_id"}, map[string]any{
			"calendar_id": map[string]any{"type": "string"},
			"event_id":    map[string]any{"type": "string", "minLength": 1},
		}),
	},
	{
		slug:        "GOOGLECALENDAR_GET_EVENT",
		appKey:      "google_calendar",
		toolkitSlug: "googlecalendar",
		name:        "Get Google Calendar event",
		description: "Read one Google Calendar event by event ID.",
		readOnly:    true,
		alias:       true,
		parameters: directGoogleSchema([]string{"event_id"}, map[string]any{
			"calendar_id": map[string]any{"type": "string"},
			"event_id":    map[string]any{"type": "string", "minLength": 1},
		}),
	},
	{
		slug:        "GOOGLECALENDAR_CREATE_EVENT",
		appKey:      "google_calendar",
		toolkitSlug: "googlecalendar",
		name:        "Create Google Calendar event",
		description: "Create a Google Calendar event after Sponsor confirmation.",
		destructive: true,
		parameters: directGoogleSchema([]string{"summary"}, map[string]any{
			"calendar_id":  map[string]any{"type": "string"},
			"summary":      map[string]any{"type": "string"},
			"description":  map[string]any{"type": "string"},
			"location":     map[string]any{"type": "string"},
			"start":        map[string]any{"type": "object"},
			"end":          map[string]any{"type": "object"},
			"attendees":    map[string]any{"type": "array"},
			"send_updates": map[string]any{"type": "string"},
		}),
	},
	{
		slug:        "GOOGLECALENDAR_PATCH_EVENT",
		appKey:      "google_calendar",
		toolkitSlug: "googlecalendar",
		name:        "Update Google Calendar event",
		description: "Modify an existing Google Calendar event after Sponsor confirmation.",
		destructive: true,
		parameters: directGoogleSchema([]string{"event_id"}, map[string]any{
			"calendar_id":  map[string]any{"type": "string"},
			"event_id":     map[string]any{"type": "string", "minLength": 1},
			"summary":      map[string]any{"type": "string"},
			"description":  map[string]any{"type": "string"},
			"location":     map[string]any{"type": "string"},
			"start":        map[string]any{"type": "object"},
			"end":          map[string]any{"type": "object"},
			"attendees":    map[string]any{"type": "array"},
			"send_updates": map[string]any{"type": "string"},
		}),
	},
	{
		slug:        "GOOGLECALENDAR_UPDATE_EVENT",
		appKey:      "google_calendar",
		toolkitSlug: "googlecalendar",
		name:        "Update Google Calendar event",
		description: "Update an existing Google Calendar event after Sponsor confirmation.",
		destructive: true,
		alias:       true,
		parameters: directGoogleSchema([]string{"event_id"}, map[string]any{
			"calendar_id":  map[string]any{"type": "string"},
			"event_id":     map[string]any{"type": "string", "minLength": 1},
			"summary":      map[string]any{"type": "string"},
			"description":  map[string]any{"type": "string"},
			"location":     map[string]any{"type": "string"},
			"start":        map[string]any{"type": "object"},
			"end":          map[string]any{"type": "object"},
			"attendees":    map[string]any{"type": "array"},
			"send_updates": map[string]any{"type": "string"},
		}),
	},
	{
		slug:        "GOOGLECALENDAR_DELETE_EVENT",
		appKey:      "google_calendar",
		toolkitSlug: "googlecalendar",
		name:        "Delete Google Calendar event",
		description: "Delete a Google Calendar event after Sponsor confirmation.",
		destructive: true,
		parameters: directGoogleSchema([]string{"event_id"}, map[string]any{
			"calendar_id":  map[string]any{"type": "string"},
			"event_id":     map[string]any{"type": "string", "minLength": 1},
			"send_updates": map[string]any{"type": "string"},
		}),
	},

	// Google Drive tools.
	{
		slug:        "GOOGLEDRIVE_FIND_FILE",
		appKey:      "googledrive",
		toolkitSlug: "googledrive",
		name:        "Find or list Google Drive files",
		description: "Search or list files in Google Drive.",
		readOnly:    true,
		parameters: directGoogleSchema(nil, map[string]any{
			"query":                         map[string]any{"type": "string"},
			"q":                             map[string]any{"type": "string"},
			"page_size":                     map[string]any{"type": "integer", "minimum": 1, "maximum": 100},
			"page_token":                    map[string]any{"type": "string"},
			"order_by":                      map[string]any{"type": "string"},
			"include_items_from_all_drives": map[string]any{"type": "boolean"},
		}),
	},
	{
		slug:        "GOOGLEDRIVE_LIST_FILES",
		appKey:      "googledrive",
		toolkitSlug: "googledrive",
		name:        "List Google Drive files",
		description: "List files in Google Drive.",
		readOnly:    true,
		alias:       true,
		parameters: directGoogleSchema(nil, map[string]any{
			"query":                         map[string]any{"type": "string"},
			"q":                             map[string]any{"type": "string"},
			"page_size":                     map[string]any{"type": "integer", "minimum": 1, "maximum": 100},
			"page_token":                    map[string]any{"type": "string"},
			"order_by":                      map[string]any{"type": "string"},
			"include_items_from_all_drives": map[string]any{"type": "boolean"},
		}),
	},
	{
		slug:        "GOOGLEDRIVE_GET_FILE_METADATA",
		appKey:      "googledrive",
		toolkitSlug: "googledrive",
		name:        "Get Google Drive file metadata",
		description: "Read metadata for a Google Drive file by file ID.",
		readOnly:    true,
		parameters: directGoogleSchema([]string{"file_id"}, map[string]any{
			"file_id": map[string]any{"type": "string", "minLength": 1},
		}),
	},
	{
		slug:        "GOOGLEDRIVE_GET_FILE",
		appKey:      "googledrive",
		toolkitSlug: "googledrive",
		name:        "Get Google Drive file metadata",
		description: "Read metadata for a Google Drive file by file ID.",
		readOnly:    true,
		alias:       true,
		parameters: directGoogleSchema([]string{"file_id"}, map[string]any{
			"file_id": map[string]any{"type": "string", "minLength": 1},
		}),
	},
}

var directGoogleToolIndex = buildDirectGoogleToolIndex()

func buildDirectGoogleToolIndex() map[string]directGoogleToolDef {
	idx := make(map[string]directGoogleToolDef, len(directGoogleCatalog))
	for _, item := range directGoogleCatalog {
		idx[item.slug] = item
	}
	return idx
}

// DirectGoogleToolkitSelector routes Gmail, Google Calendar, and Google Drive
// tool calls through directgoogle.RPCBridge whenever an account's effective
// auth mode for that service is direct_oauth, leaving Composio untouched when
// composio mode is active.
type DirectGoogleToolkitSelector struct {
	service *directgoogle.Service
	logger  *slog.Logger
}

// NewDirectGoogleToolkitSelector constructs a NativeToolkitSelector backed by
// Direct Google OAuth configuration and its live RPC bridge.
func NewDirectGoogleToolkitSelector(service *directgoogle.Service, logger *slog.Logger) *DirectGoogleToolkitSelector {
	if logger == nil {
		logger = slog.Default()
	}
	return &DirectGoogleToolkitSelector{
		service: service,
		logger:  logger,
	}
}

// Select returns a Direct Google native toolkit route when (tenantID,
// accountID) has effective_auth_mode == "direct_oauth" for appKey, or when
// connectionID is a virtual Direct Google connection ID.
func (s *DirectGoogleToolkitSelector) Select(ctx context.Context, tenantID, accountID, appKey, connectionID string) (NativeToolkitSelection, bool, error) {
	if s == nil || s.service == nil {
		return nil, false, nil
	}
	desc, ok := directGoogleAppByKey(appKey)
	if !ok {
		return nil, false, nil
	}
	tenantID = strings.TrimSpace(tenantID)
	accountID = strings.TrimSpace(accountID)
	if tenantID == "" || accountID == "" {
		return nil, false, nil
	}
	view, err := s.service.GetConfig(ctx, tenantID, accountID)
	if err != nil {
		if errors.Is(err, directgoogle.ErrForbidden) || errors.Is(err, directgoogle.ErrStorageMissing) || errors.Is(err, directgoogle.ErrInvalid) {
			return nil, false, nil
		}
		return nil, false, err
	}
	virtual := connectionID == desc.virtualConnID
	svcStatus, foundSvc := findGoogleServiceStatus(view.Services, desc.serviceKey)
	if foundSvc && svcStatus.EffectiveAuthMode == httpapi.GoogleServiceAuthModeDirectOAuth {
		return &directGoogleToolkit{
			service:   s.service,
			logger:    s.logger,
			tenantID:  tenantID,
			accountID: accountID,
			desc:      desc,
			active:    view.Connected && view.TokenHealthy,
		}, true, nil
	}
	if virtual {
		return &directGoogleToolkit{
			service:   s.service,
			logger:    s.logger,
			tenantID:  tenantID,
			accountID: accountID,
			desc:      desc,
			active:    false,
		}, true, nil
	}
	return nil, false, nil
}

// ListConnections returns virtual AgentToolConnection records for every Google
// service whose effective_auth_mode is direct_oauth.
func (s *DirectGoogleToolkitSelector) ListConnections(ctx context.Context, tenantID, accountID, agentActorID, connectionID, appKey string) ([]externalsource.AgentToolConnection, error) {
	if s == nil || s.service == nil {
		return nil, nil
	}
	tenantID = strings.TrimSpace(tenantID)
	accountID = strings.TrimSpace(accountID)
	if tenantID == "" || accountID == "" {
		return nil, nil
	}
	view, err := s.service.GetConfig(ctx, tenantID, accountID)
	if err != nil {
		if errors.Is(err, directgoogle.ErrForbidden) || errors.Is(err, directgoogle.ErrStorageMissing) || errors.Is(err, directgoogle.ErrInvalid) {
			return nil, nil
		}
		return nil, err
	}
	identity := ""
	if view.AccountEmail != nil {
		identity = strings.TrimSpace(*view.AccountEmail)
	}
	var out []externalsource.AgentToolConnection
	for _, desc := range directGoogleApps {
		if appKey != "" && desc.appKey != appKey {
			continue
		}
		if connectionID != "" && desc.virtualConnID != connectionID {
			continue
		}
		svcStatus, foundSvc := findGoogleServiceStatus(view.Services, desc.serviceKey)
		if !foundSvc || svcStatus.EffectiveAuthMode != httpapi.GoogleServiceAuthModeDirectOAuth {
			continue
		}
		out = append(out, virtualDirectGoogleConnection(desc, agentActorID, accountID, identity))
	}
	return out, nil
}

// ResolveConnection resolves one virtual Direct Google connection ID when it is
// configured for (tenantID, accountID).
func (s *DirectGoogleToolkitSelector) ResolveConnection(ctx context.Context, tenantID, accountID, agentActorID, connectionID string) (externalsource.AgentToolConnection, bool, error) {
	if s == nil || s.service == nil {
		return externalsource.AgentToolConnection{}, false, nil
	}
	desc, ok := directGoogleAppByVirtualID(connectionID)
	if !ok {
		return externalsource.AgentToolConnection{}, false, nil
	}
	tenantID = strings.TrimSpace(tenantID)
	accountID = strings.TrimSpace(accountID)
	if tenantID == "" || accountID == "" {
		return externalsource.AgentToolConnection{}, false, nil
	}
	view, err := s.service.GetConfig(ctx, tenantID, accountID)
	if err != nil {
		if errors.Is(err, directgoogle.ErrForbidden) || errors.Is(err, directgoogle.ErrStorageMissing) || errors.Is(err, directgoogle.ErrInvalid) {
			return externalsource.AgentToolConnection{}, false, nil
		}
		return externalsource.AgentToolConnection{}, false, err
	}
	svcStatus, foundSvc := findGoogleServiceStatus(view.Services, desc.serviceKey)
	if !foundSvc {
		return externalsource.AgentToolConnection{}, false, nil
	}
	if svcStatus.EffectiveAuthMode != httpapi.GoogleServiceAuthModeDirectOAuth &&
		!(view.Configured && view.AuthMode == directgoogle.AuthModeDirectOAuth && len(svcStatus.Scopes) > 0) {
		return externalsource.AgentToolConnection{}, false, nil
	}
	identity := ""
	if view.AccountEmail != nil {
		identity = strings.TrimSpace(*view.AccountEmail)
	}
	return virtualDirectGoogleConnection(desc, agentActorID, accountID, identity), true, nil
}

func virtualDirectGoogleConnection(desc directGoogleAppDescriptor, agentActorID, accountID, identity string) externalsource.AgentToolConnection {
	return externalsource.AgentToolConnection{
		AgentActorID:         agentActorID,
		AccountID:            accountID,
		ID:                   desc.virtualConnID,
		AppKey:               desc.appKey,
		DisplayName:          desc.displayName,
		IdentityLabel:        identity,
		ToolkitSlug:          desc.toolkitSlug,
		UpstreamConnectionID: desc.virtualConnID,
		WritePolicy:          externalsource.WritePolicyAlwaysAsk,
		Revision:             1,
	}
}

func findGoogleServiceStatus(services []httpapi.GoogleDirectServiceStatus, key httpapi.GoogleDirectServiceKey) (httpapi.GoogleDirectServiceStatus, bool) {
	for _, svc := range services {
		if svc.Service == key {
			return svc, true
		}
	}
	return httpapi.GoogleDirectServiceStatus{}, false
}

type directGoogleToolkit struct {
	service   *directgoogle.Service
	logger    *slog.Logger
	tenantID  string
	accountID string
	desc      directGoogleAppDescriptor
	active    bool
}

func (t *directGoogleToolkit) Toolkit() string {
	return t.desc.toolkitSlug
}

func (t *directGoogleToolkit) AuthMode() string {
	return string(directgoogle.AuthModeDirectOAuth)
}

func (t *directGoogleToolkit) IsVirtualConnection(connectionID string) bool {
	return IsDirectGoogleVirtualConnectionID(connectionID)
}

func (t *directGoogleToolkit) Owns(slug string) bool {
	def, ok := directGoogleToolIndex[strings.ToUpper(strings.TrimSpace(slug))]
	return ok && def.appKey == t.desc.appKey
}

func (t *directGoogleToolkit) GetTool(_ context.Context, slug, version string) (composio.Tool, error) {
	def, ok := directGoogleToolIndex[strings.ToUpper(strings.TrimSpace(slug))]
	if !ok || def.appKey != t.desc.appKey {
		return composio.Tool{}, errToolNotFound
	}
	resolvedVersion := strings.TrimSpace(version)
	if resolvedVersion == "" {
		resolvedVersion = t.desc.defaultVersion
	} else if !toolVersionPattern.MatchString(resolvedVersion) {
		return composio.Tool{}, versionUnavailableError(def.slug, resolvedVersion, nil)
	}
	return t.buildTool(def, resolvedVersion), nil
}

func (t *directGoogleToolkit) SearchTools(_ context.Context, query string, limit int) ([]composio.Tool, error) {
	if limit <= 0 {
		limit = 20
	}
	tokens := searchQueryTokens(query)
	matched := make([]composio.Tool, 0, limit)
	fallback := make([]composio.Tool, 0, limit)
	for _, def := range directGoogleCatalog {
		if def.appKey != t.desc.appKey || def.alias {
			continue
		}
		built := t.buildTool(def, t.desc.defaultVersion)
		if len(tokens) == 0 || toolMatchesTokens(def, t.desc, tokens) {
			matched = append(matched, built)
		} else {
			fallback = append(fallback, built)
		}
	}
	if len(matched) == 0 {
		matched = fallback
	}
	if len(matched) > limit {
		matched = matched[:limit]
	}
	return matched, nil
}

func (t *directGoogleToolkit) ConnectionStatus(_ context.Context, _ string) (composio.ConnectionStatus, error) {
	if t.service == nil || t.service.RPCBridge() == nil {
		return "", directgoogle.ErrBridgeUnavailable
	}
	if !t.active {
		return composio.ConnectionExpired, nil
	}
	return composio.ConnectionActive, nil
}

func (t *directGoogleToolkit) ClassifyTool(slug string, _ map[string]any) toolTier {
	switch directgoogle.ClassifyAction(slug) {
	case directgoogle.TierReadOnly:
		return tierReadOnly
	case directgoogle.TierDirectWrite:
		return tierDirectWrite
	case directgoogle.TierWorkspaceWrite:
		return tierWorkspaceWrite
	default:
		return tierConfirmStrict
	}
}

func (t *directGoogleToolkit) ExecuteTool(ctx context.Context, upstreamID, slug, _ string, arguments map[string]any) (composio.ToolExecution, error) {
	if !t.Owns(slug) {
		return composio.ToolExecution{}, errToolNotFound
	}
	bridge := t.service.RPCBridge()
	if bridge == nil {
		return composio.ToolExecution{}, directgoogle.ErrBridgeUnavailable
	}
	writePolicy := routeWritePolicy(ctx)
	if writePolicy == "" {
		writePolicy = externalsource.WritePolicyAlwaysAsk
	}
	res, err := bridge.ExecuteTool(ctx, directgoogle.ExecuteToolRequest{
		TenantID:     t.tenantID,
		AccountID:    t.accountID,
		ConnectionID: upstreamID,
		ToolSlug:     slug,
		WritePolicy:  writePolicy,
		Arguments:    arguments,
	})
	if err != nil {
		return mapDirectGoogleExecutionError(err)
	}
	if res.Held || !res.Executed {
		return composio.ToolExecution{}, fmt.Errorf("%w: %s requires explicit Sponsor confirmation", externalsource.ErrInvalid, slug)
	}
	return composio.ToolExecution{Successful: true, Data: res.Data}, nil
}

func (t *directGoogleToolkit) PrepareConfirmation(
	_ context.Context,
	connection externalsource.AgentToolConnection,
	slug string,
	arguments map[string]any,
	draft *directgoogle.DraftSnapshot,
) (json.RawMessage, error) {
	// Pass WritePolicyAlwaysAsk because agentconnectedapps has already decided
	// this write must be held (including external-non-owner-escalated drafts).
	prepared, _, err := directgoogle.PrepareConfirmation(
		connection.ID,
		slug,
		externalsource.WritePolicyAlwaysAsk,
		arguments,
		draft,
	)
	if err != nil {
		return nil, mapDirectGoogleConfirmationPrepError(err)
	}
	encoded, err := json.Marshal(prepared)
	if err != nil {
		return nil, err
	}
	return encoded, nil
}

func (t *directGoogleToolkit) ExecuteConfirmedTool(
	ctx context.Context,
	connection externalsource.AgentToolConnection,
	slug string,
	expectedArgs map[string]any,
	stored json.RawMessage,
	currentDraft *directgoogle.DraftSnapshot,
) (composio.ToolExecution, error) {
	if !t.Owns(slug) {
		return composio.ToolExecution{}, errToolNotFound
	}
	bridge := t.service.RPCBridge()
	if bridge == nil {
		return composio.ToolExecution{}, directgoogle.ErrBridgeUnavailable
	}
	var confirmed directgoogle.PreparedConfirmation
	decoder := json.NewDecoder(bytes.NewReader(stored))
	decoder.UseNumber()
	if err := decoder.Decode(&confirmed); err != nil {
		return composio.ToolExecution{}, directgoogle.ErrDigestMismatch
	}
	if confirmed.ConnectionID != connection.ID || !strings.EqualFold(strings.TrimSpace(confirmed.ToolSlug), strings.TrimSpace(slug)) {
		return composio.ToolExecution{}, directgoogle.ErrDigestMismatch
	}
	if expectedArgs != nil && !digestsEqual(digestOf(confirmed.Arguments), digestOf(expectedArgs)) {
		return composio.ToolExecution{}, directgoogle.ErrDigestMismatch
	}
	res, err := bridge.ExecuteConfirmedTool(ctx, directgoogle.ExecuteConfirmedRequest{
		TenantID:     t.tenantID,
		AccountID:    t.accountID,
		Confirmation: confirmed,
		CurrentDraft: currentDraft,
	})
	if err != nil {
		return mapDirectGoogleExecutionError(err)
	}
	if !res.Executed {
		return composio.ToolExecution{Successful: false}, nil
	}
	return composio.ToolExecution{Successful: true, Data: res.Data}, nil
}

func (t *directGoogleToolkit) buildTool(def directGoogleToolDef, version string) composio.Tool {
	tool := composio.Tool{
		Slug:            def.slug,
		Name:            def.name,
		Description:     def.description,
		Version:         version,
		InputParameters: def.parameters,
	}
	tool.Toolkit.Slug = def.toolkitSlug
	readOnly := def.readOnly
	destructive := def.destructive
	tool.Annotations = &composio.ToolAnnotations{
		ReadOnlyHint:    &readOnly,
		DestructiveHint: &destructive,
	}
	return tool
}

func mapDirectGoogleConfirmationPrepError(err error) error {
	if errors.Is(err, directgoogle.ErrInvalid) {
		return fmt.Errorf("%w: %w", ErrInvalid, err)
	}
	return err
}

func mapDirectGoogleExecutionError(err error) (composio.ToolExecution, error) {
	switch {
	case errors.Is(err, directgoogle.ErrDraftChanged), errors.Is(err, directgoogle.ErrDigestMismatch):
		return composio.ToolExecution{}, err
	case errors.Is(err, directgoogle.ErrNotConfigured),
		errors.Is(err, directgoogle.ErrNotConnected),
		errors.Is(err, directgoogle.ErrTokenRevoked):
		return composio.ToolExecution{}, errors.Join(externalsource.ErrNotActive, err)
	case errors.Is(err, directgoogle.ErrInvalid):
		return composio.ToolExecution{}, errors.Join(externalsource.ErrInvalid, err)
	case errors.Is(err, directgoogle.ErrHostOffline):
		return directGoogleRefusalWithStatus(
			"Direct Google OAuth runs through your Local Computer, and no online Local Computer is available.",
			http.StatusServiceUnavailable,
		), nil
	case errors.Is(err, directgoogle.ErrDaemonUnsupported):
		return directGoogleRefusal("Update your Local Computer Daemon to version 0.76.0 or newer to use Direct Google OAuth."), nil
	case errors.Is(err, directgoogle.ErrUnsupportedAction):
		return composio.ToolExecution{}, errToolNotFound
	default:
		return composio.ToolExecution{}, err
	}
}

func directGoogleRefusal(reason string) composio.ToolExecution {
	encoded, _ := json.Marshal(reason)
	return composio.ToolExecution{Successful: false, Error: encoded}
}

func directGoogleRefusalWithStatus(reason string, statusCode int) composio.ToolExecution {
	exec := directGoogleRefusal(reason)
	if statusCode > 0 {
		exec.Data = map[string]any{"status_code": statusCode}
	}
	return exec
}

func searchQueryTokens(query string) []string {
	lower := strings.ToLower(strings.TrimSpace(query))
	if lower == "" {
		return nil
	}
	replacer := strings.NewReplacer("_", " ", "-", " ", "/", " ", ".", " ")
	fields := strings.Fields(replacer.Replace(lower))
	out := make([]string, 0, len(fields))
	for _, token := range fields {
		if len(token) >= 2 {
			out = append(out, token)
		}
	}
	return out
}

func toolMatchesTokens(def directGoogleToolDef, desc directGoogleAppDescriptor, tokens []string) bool {
	haystack := strings.ToLower(strings.Join([]string{
		def.slug,
		def.name,
		def.description,
		desc.appKey,
		desc.displayName,
		desc.toolkitSlug,
	}, " "))
	for _, token := range tokens {
		if strings.Contains(haystack, token) {
			return true
		}
	}
	return false
}
