package agentconnectedapps

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestIsEditableOutboundMessageTool(t *testing.T) {
	t.Parallel()

	for _, slug := range []string{
		"GMAIL_SEND_EMAIL",
		"GMAIL_REPLY_TO_THREAD",
		"OUTLOOK_SEND_EMAIL",
		"SLACK_SEND_MESSAGE",
		"SLACK_UPLOAD_OR_CREATE_A_FILE_IN_SLACK",
		"GITHUB_CREATE_AN_ISSUE_COMMENT",
		"GITHUB_CREATE_AN_ISSUE",
	} {
		if !IsEditableOutboundMessageTool(slug) {
			t.Fatalf("expected %s to be editable", slug)
		}
	}
	for _, slug := range []string{
		"GMAIL_SEND_DRAFT",
		"OUTLOOK_SEND_DRAFT",
		"FEISHU_MAIL_SEND_DRAFT",
		"GOOGLECALENDAR_DELETE_EVENT",
		"NOTION_CREATE_NOTION_PAGE",
	} {
		if IsEditableOutboundMessageTool(slug) {
			t.Fatalf("expected %s NOT to be inline-editable", slug)
		}
	}
}

func TestApplyEditedConnectorWriteDraftUpdatesSiblingsAndResealsDirectGoogle(t *testing.T) {
	t.Parallel()

	origArgs := map[string]any{
		"recipient_email": "bob@example.com",
		"subject":         "Initial subject",
		"body":            "Initial body",
		"body_text":       "Initial body",
	}
	preparedNative, _, err := directgoogle.PrepareConfirmation(
		"direct_google_gmail",
		"GMAIL_SEND_EMAIL",
		externalsource.WritePolicyAlwaysAsk,
		origArgs,
		nil,
	)
	if err != nil {
		t.Fatalf("PrepareConfirmation: %v", err)
	}
	nativeBytes, err := json.Marshal(preparedNative)
	if err != nil {
		t.Fatalf("marshal native: %v", err)
	}
	action := confirmationAction{
		ToolSlug:           "GMAIL_SEND_EMAIL",
		ToolVersion:        "20261015_00",
		Arguments:          origArgs,
		NativeAuthMode:     string(directgoogle.AuthModeDirectOAuth),
		NativeConfirmation: nativeBytes,
	}
	actionBytes, _ := json.Marshal(action)

	editedBody := "Revised final email body"
	editedSubject := "Revised final subject"
	out, err := ApplyEditedConnectorWriteDraft(typedcard.ConnectorWriteDraftEditInput{
		Request: typedcard.ConnectorWriteRequest{
			ConnectionID: "direct_google_gmail",
			ActionDigest: digestOf(map[string]any{"connection_id": "direct_google_gmail", "action": action}),
			Action:       actionBytes,
		},
		View: typedcard.ConnectorWriteView{
			Kind:         "message",
			App:          "gmail",
			Title:        "Send an email to bob@example.com",
			Account:      "alice@example.com",
			Tool:         "GMAIL_SEND_EMAIL",
			Input:        jsonText(origArgs, maxCardInput),
			EditableBody: true,
			Message: &typedcard.ConnectorWriteMessage{
				To:      []string{"bob@example.com"},
				Subject: "Initial subject",
				Body:    "Initial body",
				Format:  "text",
			},
		},
		EditedBody:    &editedBody,
		EditedSubject: &editedSubject,
	})
	if err != nil {
		t.Fatalf("ApplyEditedConnectorWriteDraft: %v", err)
	}

	if out.View.Message.Body != editedBody || out.View.Message.Subject != editedSubject {
		t.Fatalf("view message not updated: %+v", out.View.Message)
	}
	var updatedAction confirmationAction
	if err := json.Unmarshal(out.Request.Action, &updatedAction); err != nil {
		t.Fatalf("unmarshal updatedAction: %v", err)
	}
	if updatedAction.Arguments["body"] != editedBody || updatedAction.Arguments["body_text"] != editedBody {
		t.Fatalf("sibling Gmail body keys not updated: %+v", updatedAction.Arguments)
	}
	if updatedAction.Arguments["subject"] != editedSubject {
		t.Fatalf("subject not updated: %+v", updatedAction.Arguments)
	}

	// Re-sealed Direct Google confirmation must verify cleanly against edited payload.
	var reSealed directgoogle.PreparedConfirmation
	if err := json.Unmarshal(updatedAction.NativeConfirmation, &reSealed); err != nil {
		t.Fatalf("unmarshal reSealed: %v", err)
	}
	if err := directgoogle.VerifyConfirmedExecution(reSealed, nil); err != nil {
		t.Fatalf("VerifyConfirmedExecution on re-sealed confirmation: %v", err)
	}
	if reSealed.ActionDigest == preparedNative.ActionDigest {
		t.Fatal("expected re-sealed native action digest to change after edit")
	}
}

func TestApplyEditedConnectorWriteDraftRejectsInvalidInputs(t *testing.T) {
	t.Parallel()

	slackAction, _ := json.Marshal(confirmationAction{
		ToolSlug:  "SLACK_SEND_MESSAGE",
		Arguments: map[string]any{"channel": "#general", "markdown_text": "Hi", "text": "Hi"},
	})
	baseInput := typedcard.ConnectorWriteDraftEditInput{
		Request: typedcard.ConnectorWriteRequest{ConnectionID: "conn_slack", Action: slackAction},
		View: typedcard.ConnectorWriteView{
			Kind:         "message",
			App:          "slack",
			Title:        "Send a Slack message",
			Tool:         "SLACK_SEND_MESSAGE",
			EditableBody: true,
			Message:      &typedcard.ConnectorWriteMessage{Destination: "Slack #general", Body: "Hi", Format: "markdown"},
		},
	}

	// Subject edit is rejected on Slack (no subject field).
	subj := "Not allowed"
	inSubj := baseInput
	inSubj.EditedSubject = &subj
	if _, err := ApplyEditedConnectorWriteDraft(inSubj); !errors.Is(err, ErrInvalid) {
		t.Fatalf("subject edit on Slack = %v, want ErrInvalid", err)
	}

	// NUL byte is rejected.
	badBody := "hello\x00world"
	inBad := baseInput
	inBad.EditedBody = &badBody
	if _, err := ApplyEditedConnectorWriteDraft(inBad); !errors.Is(err, ErrInvalid) {
		t.Fatalf("NUL body = %v, want ErrInvalid", err)
	}

	// Oversized body is rejected.
	huge := strings.Repeat("a", maxDraftEditBodyRunes+1)
	inHuge := baseInput
	inHuge.EditedBody = &huge
	if _, err := ApplyEditedConnectorWriteDraft(inHuge); !errors.Is(err, ErrInvalid) {
		t.Fatalf("oversized body = %v, want ErrInvalid", err)
	}

	// Valid Slack body edit updates both markdown_text and sibling text key.
	good := "Updated Slack message"
	inGood := baseInput
	inGood.EditedBody = &good
	res, err := ApplyEditedConnectorWriteDraft(inGood)
	if err != nil {
		t.Fatalf("valid Slack edit: %v", err)
	}
	var updated confirmationAction
	if err := json.Unmarshal(res.Request.Action, &updated); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if updated.Arguments["markdown_text"] != good || updated.Arguments["text"] != good {
		t.Fatalf("Slack sibling keys not synced: %+v", updated.Arguments)
	}

	// Issue #1494: editing a SLACK_SEND_MESSAGE draft MUST remove stale Block Kit blocks
	// and attachments so Slack delivers the edited text instead of unedited original blocks.
	slackWithBlocks, _ := json.Marshal(confirmationAction{
		ToolSlug: "SLACK_SEND_MESSAGE",
		Arguments: map[string]any{
			"channel":       "#general",
			"markdown_text": "Original draft",
			"text":          "Original draft",
			"blocks": []any{
				map[string]any{
					"type": "section",
					"text": map[string]any{"type": "mrkdwn", "text": "ORIGINAL SENSITIVE BLOCKS TEXT"},
				},
			},
			"attachments": []any{map[string]any{"text": "ORIGINAL ATTACHMENT"}},
		},
	})
	blockInput := baseInput
	blockInput.Request.Action = slackWithBlocks
	blockEdited := "Sanitized edited Slack text"
	blockInput.EditedBody = &blockEdited
	blockRes, err := ApplyEditedConnectorWriteDraft(blockInput)
	if err != nil {
		t.Fatalf("Slack edit with blocks: %v", err)
	}
	var updatedBlocksAction confirmationAction
	if err := json.Unmarshal(blockRes.Request.Action, &updatedBlocksAction); err != nil {
		t.Fatalf("unmarshal updatedBlocksAction: %v", err)
	}
	if _, hasBlocks := updatedBlocksAction.Arguments["blocks"]; hasBlocks {
		t.Fatalf("expected stale blocks to be cleared on Slack draft edit, got %+v", updatedBlocksAction.Arguments["blocks"])
	}
	if _, hasAttachments := updatedBlocksAction.Arguments["attachments"]; hasAttachments {
		t.Fatalf("expected stale attachments to be cleared on Slack draft edit, got %+v", updatedBlocksAction.Arguments["attachments"])
	}
	if strings.Contains(string(blockRes.Request.Action), "ORIGINAL SENSITIVE BLOCKS TEXT") {
		t.Fatalf("stale blocks text survived in edited action: %s", string(blockRes.Request.Action))
	}
	if updatedBlocksAction.Arguments["markdown_text"] != blockEdited || updatedBlocksAction.Arguments["text"] != blockEdited {
		t.Fatalf("Slack text fields not updated: %+v", updatedBlocksAction.Arguments)
	}
}
