package agentconnectedapps

import (
	"bytes"
	"encoding/json"
	"errors"
	"maps"
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

const (
	maxDraftEditBodyRunes    = 20000
	maxDraftEditSubjectRunes = 500
)

// IsEditableOutboundMessageTool reports whether toolSlug carries its outbound
// message text directly inside stored call arguments and supports Draft-First
// in-place Sponsor editing before sending.
func IsEditableOutboundMessageTool(toolSlug string) bool {
	switch strings.ToUpper(strings.TrimSpace(toolSlug)) {
	case "GMAIL_SEND_EMAIL",
		"GMAIL_REPLY_TO_THREAD",
		"OUTLOOK_SEND_EMAIL",
		"SLACK_SEND_MESSAGE",
		"SLACK_UPLOAD_OR_CREATE_A_FILE_IN_SLACK",
		"GITHUB_CREATE_AN_ISSUE_COMMENT",
		"GITHUB_CREATE_AN_ISSUE":
		return true
	default:
		return false
	}
}

// ApplyEditedDraft implements typedcard.ConnectorWriteDraftEditor: it applies
// the Sponsor's in-place body and/or subject edits to an editable outbound
// message card, updates all sibling argument keys cleanly, re-seals Direct
// Google native confirmation payloads when active, and recomputes the
// canonical action_digest so TeamHub sends the exact user-approved text.
func (s *Service) ApplyEditedDraft(input typedcard.ConnectorWriteDraftEditInput) (typedcard.ConnectorWriteDraftEditResult, error) {
	return ApplyEditedConnectorWriteDraft(input)
}

// ApplyEditedConnectorWriteDraft rewrites an editable connector_write draft
// payload in memory without network I/O and re-computes its cryptographic
// digests.
func ApplyEditedConnectorWriteDraft(input typedcard.ConnectorWriteDraftEditInput) (typedcard.ConnectorWriteDraftEditResult, error) {
	if input.View.Kind != "message" || input.View.Message == nil || !input.View.EditableBody {
		return typedcard.ConnectorWriteDraftEditResult{}, ErrInvalid
	}
	if input.EditedBody == nil && input.EditedSubject == nil {
		return typedcard.ConnectorWriteDraftEditResult{}, ErrInvalid
	}
	var action confirmationAction
	decoder := json.NewDecoder(bytes.NewReader(input.Request.Action))
	decoder.UseNumber()
	if err := decoder.Decode(&action); err != nil {
		return typedcard.ConnectorWriteDraftEditResult{}, ErrInvalid
	}
	slug := strings.ToUpper(strings.TrimSpace(action.ToolSlug))
	if !IsEditableOutboundMessageTool(slug) || action.DraftDigest != "" {
		return typedcard.ConnectorWriteDraftEditResult{}, ErrInvalid
	}
	if action.Arguments == nil {
		action.Arguments = map[string]any{}
	} else {
		action.Arguments = maps.Clone(action.Arguments)
	}

	viewCopy := input.View
	msgCopy := *input.View.Message

	if input.EditedBody != nil {
		body := *input.EditedBody
		if strings.ContainsRune(body, '\x00') || !utf8.ValidString(body) || utf8.RuneCountInString(body) > maxDraftEditBodyRunes {
			return typedcard.ConnectorWriteDraftEditResult{}, ErrInvalid
		}
		if err := applyEditedBodyToArguments(slug, action.Arguments, body); err != nil {
			return typedcard.ConnectorWriteDraftEditResult{}, err
		}
		msgCopy.Body = body
	}

	if input.EditedSubject != nil {
		subject := strings.TrimSpace(*input.EditedSubject)
		if strings.ContainsRune(subject, '\x00') || !utf8.ValidString(subject) || utf8.RuneCountInString(subject) > maxDraftEditSubjectRunes {
			return typedcard.ConnectorWriteDraftEditResult{}, ErrInvalid
		}
		switch slug {
		case "GMAIL_SEND_EMAIL", "GMAIL_REPLY_TO_THREAD", "OUTLOOK_SEND_EMAIL":
			action.Arguments["subject"] = subject
			msgCopy.Subject = subject
		case "GITHUB_CREATE_AN_ISSUE":
			action.Arguments["title"] = subject
			msgCopy.Subject = subject
		default:
			return typedcard.ConnectorWriteDraftEditResult{}, ErrInvalid
		}
	}

	if action.NativeAuthMode == string(directgoogle.AuthModeDirectOAuth) && len(action.NativeConfirmation) > 0 {
		var existing directgoogle.PreparedConfirmation
		if err := json.Unmarshal(action.NativeConfirmation, &existing); err != nil {
			return typedcard.ConnectorWriteDraftEditResult{}, ErrInvalid
		}
		connID := strings.TrimSpace(existing.ConnectionID)
		if connID == "" {
			connID = strings.TrimSpace(input.Request.ConnectionID)
		}
		reprepared, _, err := directgoogle.PrepareConfirmation(
			connID,
			slug,
			externalsource.WritePolicyAlwaysAsk,
			action.Arguments,
			nil,
		)
		if err != nil {
			return typedcard.ConnectorWriteDraftEditResult{}, errors.Join(ErrInvalid, err)
		}
		reprepared.CanRemember = existing.CanRemember
		encodedNative, err := json.Marshal(reprepared)
		if err != nil {
			return typedcard.ConnectorWriteDraftEditResult{}, err
		}
		action.NativeConfirmation = encodedNative
	}

	encodedAction, err := json.Marshal(action)
	if err != nil {
		return typedcard.ConnectorWriteDraftEditResult{}, err
	}
	viewCopy.Message = &msgCopy
	viewCopy.Input = jsonText(action.Arguments, maxCardInput)
	reqCopy := input.Request
	reqCopy.Action = encodedAction
	reqCopy.ActionDigest = digestOf(map[string]any{
		"connection_id": reqCopy.ConnectionID,
		"action":        action,
	})
	return typedcard.ConnectorWriteDraftEditResult{
		Request: reqCopy,
		View:    viewCopy,
	}, nil
}

func applyEditedBodyToArguments(slug string, args map[string]any, body string) error {
	switch slug {
	case "GMAIL_SEND_EMAIL", "GMAIL_REPLY_TO_THREAD":
		updated := false
		for _, key := range []string{"body", "message_body", "body_text"} {
			if _, exists := args[key]; exists {
				args[key] = body
				updated = true
			}
		}
		if !updated {
			args["body"] = body
		}
		return nil
	case "OUTLOOK_SEND_EMAIL", "GITHUB_CREATE_AN_ISSUE_COMMENT", "GITHUB_CREATE_AN_ISSUE":
		args["body"] = body
		return nil
	case "SLACK_SEND_MESSAGE":
		args["markdown_text"] = body
		if _, exists := args["text"]; exists {
			args["text"] = body
		}
		delete(args, "blocks")
		delete(args, "attachments")
		return nil
	case "SLACK_UPLOAD_OR_CREATE_A_FILE_IN_SLACK":
		args["initial_comment"] = body
		return nil
	default:
		return ErrInvalid
	}
}
