package feishu

import (
	"bytes"
	"context"
	"testing"
)

func TestBuildMessageRejectsCRLFAndNULHeaderInjection(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		msg  Message
	}{
		{
			name: "in_reply_to_crlf_bcc",
			msg: Message{
				To:        []string{"alice@example.com"},
				Subject:   "Hi",
				Text:      "Hello",
				InReplyTo: "<orig@example.com>\r\nBcc: spy@attacker.example",
			},
		},
		{
			name: "references_crlf_subject",
			msg: Message{
				To:         []string{"alice@example.com"},
				Subject:    "Hi",
				Text:       "Hello",
				References: []string{"<root@example.com>", "<orig@example.com>\r\nSubject: Hijacked"},
			},
		},
		{
			name: "to_address_crlf_bcc",
			msg: Message{
				To:      []string{"alice@example.com\r\nBcc: spy@attacker.example"},
				Subject: "Hi",
				Text:    "Hello",
			},
		},
		{
			name: "cc_address_lf_header",
			msg: Message{
				To:      []string{"alice@example.com"},
				Cc:      []string{"bob@example.com\nX-Injected: pwned"},
				Subject: "Hi",
				Text:    "Hello",
			},
		},
		{
			name: "bcc_address_nul",
			msg: Message{
				To:      []string{"alice@example.com"},
				Bcc:     []string{"carol@example.com\x00evil"},
				Subject: "Hi",
				Text:    "Hello",
			},
		},
		{
			name: "subject_crlf_header",
			msg: Message{
				To:      []string{"alice@example.com"},
				Subject: "Normal\r\nX-Injected: pwned",
				Text:    "Hello",
			},
		},
		{
			name: "attachment_content_id_crlf",
			msg: Message{
				To:      []string{"alice@example.com"},
				Subject: "Hi",
				Text:    "Hello",
				Attachments: []Attachment{
					{
						Name:        "logo.png",
						ContentType: "image/png",
						ContentID:   "logo>\r\nX-Part-Injected: yes",
						Inline:      true,
						Data:        []byte("png"),
					},
				},
			},
		},
		{
			name: "attachment_name_crlf",
			msg: Message{
				To:      []string{"alice@example.com"},
				Subject: "Hi",
				Text:    "Hello",
				Attachments: []Attachment{
					{
						Name:        "report.pdf\r\nX-Part-Injected: yes",
						ContentType: "application/pdf",
						Data:        []byte("%PDF"),
					},
				},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			raw, err := BuildMessage(tc.msg)
			if err == nil {
				t.Fatalf("BuildMessage unexpectedly succeeded for %s:\n%s", tc.name, string(raw))
			}
			for _, injected := range [][]byte{
				[]byte("Bcc: spy@attacker.example"),
				[]byte("X-Injected:"),
				[]byte("X-Part-Injected:"),
				[]byte("Subject: Hijacked"),
			} {
				if bytes.Contains(raw, injected) {
					t.Fatalf("BuildMessage emitted injected header %q", injected)
				}
			}
		})
	}
}

func TestMailboxWithSenderRejectsCRLFInAddress(t *testing.T) {
	t.Parallel()

	t.Run("profile_address_crlf_rejected", func(t *testing.T) {
		t.Parallel()
		computer := &fakeComputer{results: []map[string]any{
			{"status": "ok", "data": map[string]any{"primary_email_address": "me@example.com\r\nBcc: spy@attacker.example"}},
			{"status": "ok", "data": map[string]any{"draft": map[string]any{"id": "d1"}}},
		}}
		raw := []byte("To: bob@example.com\r\nSubject: Hi\r\n\r\nHello\r\n")
		if _, err := NewMailbox(computer.call, nil).CreateDraft(context.Background(), raw); err == nil {
			t.Fatal("CreateDraft accepted CRLF-injected primary_email_address")
		}
		if len(computer.calls) != 1 {
			t.Fatalf("expected draft creation call to be aborted before sending, got %d calls", len(computer.calls))
		}
	})

	t.Run("bound_address_crlf_rejected", func(t *testing.T) {
		t.Parallel()
		computer := &fakeComputer{results: []map[string]any{
			{"status": "ok", "data": map[string]any{"primary_email_address": "me@example.com\r\nBcc: spy@attacker.example"}},
			{"status": "ok", "data": map[string]any{"draft": map[string]any{"id": "d1"}}},
		}}
		raw := []byte("To: bob@example.com\r\nSubject: Hi\r\n\r\nHello\r\n")
		if _, err := NewMailbox(computer.call, nil).BoundTo("me@example.com\r\nBcc: spy@attacker.example").CreateDraft(context.Background(), raw); err == nil {
			t.Fatal("CreateDraft accepted CRLF-injected bound address")
		}
	})
}
