package collaboration

import (
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestTextHasEveryoneMention(t *testing.T) {
	t.Parallel()

	zhAll := "@" + everyoneKeywordZH
	cases := []struct {
		name string
		text string
		want bool
	}{
		{name: "exact start", text: "@everyone please review", want: true},
		{name: "case insensitive", text: "Hi @EVERYONE!", want: true},
		{name: "mixed case", text: "Ping @EveryOne.", want: true},
		{name: "parenthesized", text: "Check this (@everyone)", want: true},
		{name: "after CJK without space", text: "\u8bf7@everyone\u786e\u8ba4", want: true},
		{name: "chinese alias start", text: zhAll + " please check", want: true},
		{name: "chinese alias adjacent CJK", text: "\u9ebb\u70e6" + zhAll + "\u770b\u4e00\u4e0b", want: true},
		{name: "chinese alias before ASCII", text: zhAll + "PR ready", want: true},
		{name: "blockquote", text: "> @everyone take a look", want: true},
		{name: "email address", text: "Send mail to foo@everyone.com", want: false},
		{name: "email local part before @everyone", text: "Contact alice@everyone", want: false},
		{name: "domain without local part", text: "Visit @everyone.com today", want: false},
		{name: "hyphenated handle", text: "Ping @everyone-ops", want: false},
		{name: "word suffix digits", text: "Ping @everyone2", want: false},
		{name: "word suffix underscore", text: "Ping @everyone_bot", want: false},
		{name: "url path", text: "https://example.com/@everyone", want: false},
		{name: "double at", text: "@@everyone", want: false},
		{name: "chinese alias email domain", text: "foo" + zhAll + ".com", want: false},
		{name: "inline code single backtick", text: "Use `@everyone` in docs", want: false},
		{name: "inline code double backtick", text: "Use `` `@everyone` `` in docs", want: false},
		{name: "inline code followed by live mention", text: "Not `@everyone` but @everyone now", want: true},
		{name: "unclosed backtick does not hide mention", text: "Stray ` quote and @everyone", want: true},
		{name: "backtick fenced code block", text: "```md\n@everyone\n```", want: false},
		{name: "tilde fenced code block", text: "~~~\n" + zhAll + "\n~~~", want: false},
		{name: "indented fenced code block", text: "   ```txt\n   @everyone\n   ```", want: false},
		{name: "blockquote fenced code block", text: "> ```\n> @everyone\n> ```", want: false},
		{name: "mention after fenced code block", text: "```\n@everyone\n```\nNow @everyone look", want: true},
		{name: "plain text without mention", text: "Hello everyone in the room", want: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := TextHasEveryoneMention(tc.text); got != tc.want {
				t.Fatalf("TextHasEveryoneMention(%q) = %v, want %v", tc.text, got, tc.want)
			}
		})
	}
}

func TestHasEveryoneMentionSegments(t *testing.T) {
	t.Parallel()

	makeText := func(content string) httpapi.MessageSegment {
		var seg httpapi.MessageSegment
		if err := seg.FromTextSegment(httpapi.TextSegment{Type: "text", Content: content}); err != nil {
			t.Fatal(err)
		}
		return seg
	}
	makeRef := func(target, content string) httpapi.MessageSegment {
		var seg httpapi.MessageSegment
		if err := seg.FromReferenceSegment(httpapi.ReferenceSegment{
			Type:       "reference",
			Target:     target,
			TargetType: httpapi.ReferenceSegmentTargetTypeAgent,
			Content:    content,
		}); err != nil {
			t.Fatal(err)
		}
		return seg
	}

	t.Run("ignores reference segment named @everyone", func(t *testing.T) {
		t.Parallel()
		segments := []httpapi.MessageSegment{makeRef("actor_1", "@everyone"), makeText(" hi")}
		if HasEveryoneMention(segments) {
			t.Fatal("expected reference segment not to trigger @everyone broadcast")
		}
	})

	t.Run("tracks fenced code across multiple segments", func(t *testing.T) {
		t.Parallel()
		segments := []httpapi.MessageSegment{
			makeText("```\n"),
			makeRef("actor_1", "@AgentA"),
			makeText("\n@everyone\n```"),
		}
		if HasEveryoneMention(segments) {
			t.Fatal("expected @everyone inside fenced block across segments to be ignored")
		}
	})

	t.Run("detects live @everyone beside reference segment", func(t *testing.T) {
		t.Parallel()
		segments := []httpapi.MessageSegment{
			makeRef("actor_1", "@AgentA"),
			makeText(" and @everyone please check"),
		}
		if !HasEveryoneMention(segments) {
			t.Fatal("expected @everyone in text segment beside reference to match")
		}
	})
}
