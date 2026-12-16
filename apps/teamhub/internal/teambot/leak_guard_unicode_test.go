package teambot

import (
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
)

const privateProject = "project phoenix executive compensation review board"
const privateCJK = "\u673a\u5bc6\u9879\u76ee\u6781\u5149\u8ba1\u5212"
const mixedPEM = "-----BE\u200bGIN\u200bRSA\u200bPRI\u200bVATE\u200bKEY-----"
const mixedDLP = "oper\u200bation\u200bblack\u200bbird"

func TestLeakGuardUnicodeAndEntityRedaction1491(t *testing.T) {
	t.Parallel()
	in := LeakGuardInput{
		PrivateCorpora: []MemberPrivateCorpus{{
			MemberAccountID: "member",
			ChatBodies:      []string{privateProject, privateCJK},
			ConnectorIDs:    []string{"personal_drive_exec_9912"},
		}},
		OrgRegexRules: []policy.RegexRule{{ID: "words", Category: "SECRET", Pattern: `(?i)\boperation\s+black\s+bird\b`}},
	}

	check := func(t *testing.T, input LeakGuardInput, body, kind string) {
		t.Helper()
		const prefix, suffix = "<p>R&amp;D: ", " &lt;ok&gt;</p>"
		input.CandidateBody = prefix + body + suffix
		input.Mode = LeakGuardStrictBlock
		block := EvaluatePublicChannelLeak(input)
		if block.Allowed || block.Action != LeakActionBlocked || block.SanitizedBody != "" || !slices.Contains(block.DetectorKinds, kind) {
			t.Errorf("expected %s block for %q, got %+v", kind, body, block)
		}
		input.Mode = LeakGuardRedactAndAudit
		redact := EvaluatePublicChannelLeak(input)
		if !redact.Allowed || redact.Action != LeakActionRedacted || redact.SanitizedBody != prefix+redactedPlaceholder+suffix {
			t.Errorf("expected exact source span redaction for %q, got %+v", body, redact)
		}
	}
	for name, gap := range map[string]string{
		"cgj": "\u034f", "cgj_entity": "&#847;", "variation": "\ufe0f", "variation_entity": "&#xfe0f;",
		"acute": "\u0301", "hangul": "\u3164", "jungseong": "\u1160", "braille": "\u2800",
		"padded_decimal": "&#" + strings.Repeat("0", 60) + "8203;",
		"padded_hex":     "&#x" + strings.Repeat("0", 256) + "200b;",
	} {
		t.Run(name, func(t *testing.T) {
			check(t, in, strings.ReplaceAll(privateProject, "e", "e"+gap), "private_chat_overlap")
			check(t, in, strings.ReplaceAll(privateCJK, "\u9879", gap+"\u9879"), "private_chat_overlap")
			check(t, in, "personal_"+gap+"drive_exec_9912", "private_connector_leak")
			check(t, in, "sk-abc"+gap+"def1234567890abcd", "secret_or_dlp")
			check(t, in, strings.ReplaceAll(mixedDLP, "\u200b", gap), "secret_or_dlp")
		})
	}
	check(t, in, strings.ReplaceAll(privateProject, "p", "&#112;"), "private_chat_overlap")
	check(t, in, strings.ReplaceAll(privateProject, "p", "\uff50"), "private_chat_overlap")
	check(t, in, "&#xFF50;ersonal_drive_exec_9912", "private_connector_leak")
	check(t, in, "\uff53\uff4b\uff0dabcdef1234567890abcd", "secret_or_dlp")
	check(t, in, mixedPEM, "secret_or_dlp")
	check(t, in, mixedDLP, "secret_or_dlp")
	in.OrgRegexRules = []policy.RegexRule{{ID: "literal", Category: "SECRET", Pattern: "operation black bird"}}
	check(t, in, mixedDLP, "secret_or_dlp")

	in.Mode = LeakGuardRedactAndAudit
	in.CandidateBody = "operation black bird and " + mixedDLP
	if got := EvaluatePublicChannelLeak(in); got.SanitizedBody != redactedPlaceholder+" and "+redactedPlaceholder {
		t.Errorf("missed raw or mixed match: %+v", got)
	}
	for _, body := range []string{"oper ation black bird \u200b", "operationblackbird \u200b", "R&amp;D \u2800 \uff11\uff12", "a plain report"} {
		in.CandidateBody = body
		if got := EvaluatePublicChannelLeak(in); !got.Allowed || got.Action != LeakActionAllowed || got.SanitizedBody != body {
			t.Errorf("unexpected change to clean body: %+v", got)
		}
	}
}
