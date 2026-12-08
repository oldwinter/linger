package directgoogle

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"pgregory.net/rapid"
)

func genBlankString(t *rapid.T, label string) string {
	return rapid.StringOf(rapid.SampledFrom([]rune{' ', '\t', '\r', '\n'})).Draw(t, label)
}

func genNonBlankASCII(t *rapid.T, label string) string {
	core := rapid.StringMatching(`[A-Za-z0-9][A-Za-z0-9 ._-]{0,24}`).Draw(t, label+"_core")
	padL := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(t, label+"_padL")
	padR := rapid.SampledFrom([]string{"", " ", "\n"}).Draw(t, label+"_padR")
	return padL + core + padR
}

func genOptionalBodyField(t *rapid.T, label string) (any, bool) {
	kind := rapid.IntRange(0, 4).Draw(t, label+"_kind")
	switch kind {
	case 0:
		return nil, false
	case 1:
		return genBlankString(t, label+"_blank"), true
	case 2:
		return genNonBlankASCII(t, label+"_text"), true
	case 3:
		return rapid.IntRange(0, 1000).Draw(t, label+"_int"), true
	default:
		return nil, true
	}
}

// Regression commits: 5496d4b63
func TestPropertyDaemonActionBodyAliasNormalization(t *testing.T) {
	t.Parallel()
	gmailWriteActions := []string{
		ActionGmailCreateDraft,
		ActionGmailUpdateDraft,
		ActionGmailSendEmail,
	}
	nonWriteActions := []string{
		ActionStatus,
		ActionGmailProfile,
		ActionGmailList,
		ActionGmailGet,
		ActionGmailGetDraft,
		ActionGmailSendDraft,
		ActionCalendarListEvents,
		ActionDriveListFiles,
	}
	aliasOrder := []string{"message_body", "html_body", "body_html", "content"}

	rapid.Check(t, func(t *rapid.T) {
		isWrite := rapid.Bool().Draw(t, "isWrite")
		var action string
		if isWrite {
			action = rapid.SampledFrom(gmailWriteActions).Draw(t, "writeAction")
		} else {
			action = rapid.SampledFrom(nonWriteActions).Draw(t, "nonWriteAction")
		}

		args := make(map[string]any)
		if v, ok := genOptionalBodyField(t, "body_text"); ok {
			args["body_text"] = v
		}
		if v, ok := genOptionalBodyField(t, "body"); ok {
			args["body"] = v
		}
		for _, alias := range aliasOrder {
			if v, ok := genOptionalBodyField(t, alias); ok {
				args[alias] = v
			}
		}
		extraCount := rapid.IntRange(0, 3).Draw(t, "extraCount")
		for i := range extraCount {
			k := fmt.Sprintf("extra_%d", i)
			args[k] = rapid.StringMatching(`[a-z0-9]{1,12}`).Draw(t, k)
		}

		snapshot := maps.Clone(args)
		out := normalizeArgumentsForDaemonAction(action, args)

		// Input map must never be mutated.
		if !reflect.DeepEqual(args, snapshot) {
			t.Fatalf("input args mutated: got %#v, want %#v", args, snapshot)
		}

		if len(args) == 0 {
			if len(out) != 0 {
				t.Fatalf("empty args produced non-empty output: %#v", out)
			}
			return
		}

		origBody, hadOrigBody := snapshot["body"]
		if !isWrite {
			gotBody, hasGotBody := out["body"]
			if hasGotBody != hadOrigBody || !reflect.DeepEqual(gotBody, origBody) {
				t.Fatalf("non-write action %q altered body: got (%#v, %v), want (%#v, %v)", action, gotBody, hasGotBody, origBody, hadOrigBody)
			}
			return
		}

		bodyTextStr, hasNonBlankBodyText := snapshot["body_text"].(string)
		hasNonBlankBodyText = hasNonBlankBodyText && strings.TrimSpace(bodyTextStr) != ""
		bodyStr, hasNonBlankBody := snapshot["body"].(string)
		hasNonBlankBody = hasNonBlankBody && strings.TrimSpace(bodyStr) != ""

		expectedAlias := ""
		hasExpectedAlias := false
		for _, alias := range aliasOrder {
			if s, ok := snapshot[alias].(string); ok && strings.TrimSpace(s) != "" {
				expectedAlias = s
				hasExpectedAlias = true
				break
			}
		}

		gotBody, hasGotBody := out["body"]
		switch {
		case hasNonBlankBodyText || hasNonBlankBody:
			if hasGotBody != hadOrigBody || !reflect.DeepEqual(gotBody, origBody) {
				t.Fatalf("existing body/body_text overwritten: got (%#v, %v), want (%#v, %v)", gotBody, hasGotBody, origBody, hadOrigBody)
			}
		case hasExpectedAlias:
			if !hasGotBody || gotBody != expectedAlias {
				t.Fatalf("alias promotion mismatch: got (%#v, %v), want %q", gotBody, hasGotBody, expectedAlias)
			}
		default:
			if hasGotBody != hadOrigBody || !reflect.DeepEqual(gotBody, origBody) {
				t.Fatalf("no non-blank alias present yet body changed: got (%#v, %v), want (%#v, %v)", gotBody, hasGotBody, origBody, hadOrigBody)
			}
		}
	})
}

func genGoogleSecretToken(t *rapid.T, label string) string {
	family := rapid.IntRange(0, 4).Draw(t, label+"_family")
	switch family {
	case 0:
		return "ya29." + rapid.StringMatching(`[0-9A-Za-z._-]{12,32}`).Draw(t, label+"_ya29")
	case 1:
		return "1//" + rapid.StringMatching(`[0-9A-Za-z_-]{12,32}`).Draw(t, label+"_refresh")
	case 2:
		return "GOCSPX-" + rapid.StringMatching(`[0-9A-Za-z_-]{12,32}`).Draw(t, label+"_gocspx")
	case 3:
		prefix := rapid.SampledFrom([]string{"Bearer", "bearer", "BEARER"}).Draw(t, label+"_bearer")
		spaces := rapid.SampledFrom([]string{" ", "  ", "\t"}).Draw(t, label+"_spaces")
		tok := rapid.StringMatching(`[A-Za-z0-9._~+/-]{12,32}`).Draw(t, label+"_btok")
		eq := rapid.SampledFrom([]string{"", "=", "=="}).Draw(t, label+"_eq")
		return prefix + spaces + tok + eq
	default:
		key := rapid.SampledFrom([]string{
			"access_token", "ACCESS_TOKEN",
			"refresh_token", "Refresh_Token",
			"client_secret", "CLIENT_SECRET",
			"id_token", "ID_TOKEN",
			"code_verifier", "Code_Verifier",
		}).Draw(t, label+"_kvkey")
		sep := rapid.SampledFrom([]string{"=", ":", " = ", ": "}).Draw(t, label+"_kvsep")
		quote := rapid.SampledFrom([]string{"", "\"", "'"}).Draw(t, label+"_kvq")
		val := rapid.StringMatching(`[A-Za-z0-9._~+-]{6,24}`).Draw(t, label+"_kvval")
		return key + sep + quote + val
	}
}

func embedInNestedStructure(t *rapid.T, leaf any, depth int) any {
	cur := leaf
	for d := range depth {
		if rapid.Bool().Draw(t, fmt.Sprintf("wrapMap_%d", d)) {
			k := fmt.Sprintf("safe_field_%d", d)
			cur = map[string]any{
				k:        cur,
				"benign": "ok",
			}
		} else {
			cur = []any{"benign_item", cur}
		}
	}
	return cur
}

// Regression commits: f5e41fbde
func TestPropertySecretLeakDetectionAndRedaction(t *testing.T) {
	t.Parallel()

	t.Run("redact_sensitive_text_and_idempotency", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			count := rapid.IntRange(1, 4).Draw(t, "secretCount")
			var b strings.Builder
			secrets := make([]string, 0, count)
			for i := range count {
				sepBefore := rapid.SampledFrom([]string{" ", "\n", " \"", " {", " err: "}).Draw(t, fmt.Sprintf("sepBefore_%d", i))
				sec := genGoogleSecretToken(t, fmt.Sprintf("sec_%d", i))
				sepAfter := rapid.SampledFrom([]string{" ", "\"", "}", "\n", ";"}).Draw(t, fmt.Sprintf("sepAfter_%d", i))
				b.WriteString("prefix")
				b.WriteString(sepBefore)
				b.WriteString(sec)
				b.WriteString(sepAfter)
				secrets = append(secrets, sec)
			}
			raw := b.String()
			redacted := RedactSensitiveText(raw)
			if !strings.Contains(redacted, "[redacted]") {
				t.Fatalf("expected [redacted] marker in %q", redacted)
			}
			if googleSecretValuePattern.MatchString(redacted) {
				t.Fatalf("secret pattern still matched after redaction: %q", redacted)
			}
			for _, sec := range secrets {
				if strings.Contains(redacted, sec) {
					t.Fatalf("secret %q survived redaction in %q", sec, redacted)
				}
			}
			if again := RedactSensitiveText(redacted); again != redacted {
				t.Fatalf("RedactSensitiveText not idempotent: first=%q second=%q", redacted, again)
			}
		})
	})

	t.Run("contains_control_char_oracle", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			s := rapid.String().Draw(t, "s")
			want := false
			for _, r := range s {
				if unicode.IsControl(r) {
					want = true
					break
				}
			}
			if got := containsControlChar(s); got != want {
				t.Fatalf("containsControlChar(%q) = %v, want %v", s, got, want)
			}
		})
	})

	t.Run("assert_secret_free_map_recursive_values", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			depth := rapid.IntRange(0, 6).Draw(t, "depth")
			sec := genGoogleSecretToken(t, "leafSecret")
			leaf := "context " + sec + " trailing"
			tree := embedInNestedStructure(t, leaf, depth)
			if err := assertSecretFreeMap(tree); !errors.Is(err, ErrSecretLeakDetected) {
				t.Fatalf("assertSecretFreeMap failed to reject embedded secret at depth %d: err=%v", depth, err)
			}

			benignLeaf := rapid.StringMatching(`[a-z]{1,10}_[0-9]{1,5}`).Draw(t, "benignLeaf")
			cleanTree := embedInNestedStructure(t, benignLeaf, depth)
			if err := assertSecretFreeMap(cleanTree); err != nil {
				t.Fatalf("assertSecretFreeMap rejected clean payload %#v: %v", cleanTree, err)
			}
		})
	})
}

func genJSONSafeArgs(t *rapid.T, label string) map[string]any {
	n := rapid.IntRange(0, 5).Draw(t, label+"_n")
	out := make(map[string]any, n)
	for i := range n {
		k := fmt.Sprintf("arg_%d", i)
		switch rapid.IntRange(0, 4).Draw(t, fmt.Sprintf("%s_type_%d", label, i)) {
		case 0:
			out[k] = rapid.StringMatching(`[A-Za-z0-9 _.-]{0,32}`).Draw(t, fmt.Sprintf("%s_str_%d", label, i))
		case 1:
			out[k] = rapid.IntRange(-10000, 10000).Draw(t, fmt.Sprintf("%s_int_%d", label, i))
		case 2:
			out[k] = rapid.Bool().Draw(t, fmt.Sprintf("%s_bool_%d", label, i))
		case 3:
			out[k] = []any{
				rapid.StringMatching(`[a-z]{1,8}`).Draw(t, fmt.Sprintf("%s_arr0_%d", label, i)),
				rapid.IntRange(0, 100).Draw(t, fmt.Sprintf("%s_arr1_%d", label, i)),
			}
		default:
			out[k] = map[string]any{
				"nested": rapid.StringMatching(`[a-z0-9]{1,10}`).Draw(t, fmt.Sprintf("%s_map_%d", label, i)),
			}
		}
	}
	return out
}

func genDraftSnapshot(t *rapid.T, label string) DraftSnapshot {
	genEmails := func(sub string, minN, maxN int) []string {
		cnt := rapid.IntRange(minN, maxN).Draw(t, sub+"_cnt")
		out := make([]string, cnt)
		for i := range cnt {
			out[i] = rapid.StringMatching(`[a-z]{2,8}`).Draw(t, fmt.Sprintf("%s_%d", sub, i)) + "@example.test"
		}
		return out
	}
	return DraftSnapshot{
		DraftID:           "draft_" + rapid.StringMatching(`[a-z0-9]{3,12}`).Draw(t, label+"_id"),
		To:                genEmails(label+"_to", 1, 3),
		Cc:                genEmails(label+"_cc", 0, 2),
		Bcc:               genEmails(label+"_bcc", 0, 2),
		Subject:           rapid.StringMatching(`[A-Za-z0-9 !?.,-]{1,40}`).Draw(t, label+"_subj"),
		BodyText:          rapid.StringMatching(`[A-Za-z0-9 \n.,-]{1,80}`).Draw(t, label+"_text"),
		BodyHTML:          "<p>" + rapid.StringMatching(`[A-Za-z0-9 .,]{0,40}`).Draw(t, label+"_html") + "</p>",
		AttachmentDigests: rapid.SliceOfN(rapid.StringMatching(`sha256:[a-f0-9]{16}`), 0, 3).Draw(t, label+"_att"),
	}
}

// Regression commits: dfd232a14
func TestPropertyStrictConfirmationDigestVerification(t *testing.T) {
	t.Parallel()

	t.Run("unserializable_values_rejected", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			var bad any
			switch rapid.IntRange(0, 4).Draw(t, "badKind") {
			case 0:
				bad = math.NaN()
			case 1:
				bad = math.Inf(1)
			case 2:
				bad = math.Inf(-1)
			case 3:
				bad = func() {}
			default:
				bad = make(chan int)
			}
			depth := rapid.IntRange(0, 4).Draw(t, "depth")
			nested := embedInNestedStructure(t, bad, depth)
			if _, err := digestJSONStrict(nested); err == nil {
				t.Fatalf("digestJSONStrict accepted unserializable value at depth %d", depth)
			}
			args := map[string]any{"bad": nested}
			if _, _, err := PrepareConfirmation("conn_1", "GMAIL_SEND_EMAIL", externalsource.WritePolicyAuto, args, nil); !errors.Is(err, ErrInvalid) {
				t.Fatalf("PrepareConfirmation accepted unserializable args: err=%v, want ErrInvalid", err)
			}
		})
	})

	t.Run("round_trip_and_tamper_detection", func(t *testing.T) {
		strictTools := []string{
			"GMAIL_SEND_EMAIL",
			"GMAIL_SEND_DRAFT",
			"GMAIL_REPLY_TO_THREAD",
			"GOOGLECALENDAR_CREATE_EVENT",
			"GOOGLECALENDAR_DELETE_EVENT",
			"GOOGLEDRIVE_SHARE_FILE",
		}
		policies := []string{
			"",
			externalsource.WritePolicyAuto,
			externalsource.WritePolicyAlwaysAllow,
			externalsource.WritePolicyAlwaysAsk,
		}
		rapid.Check(t, func(t *rapid.T) {
			connID := "conn_" + rapid.StringMatching(`[a-z0-9_-]{2,16}`).Draw(t, "connID")
			toolSlug := rapid.SampledFrom(strictTools).Draw(t, "toolSlug")
			policy := rapid.SampledFrom(policies).Draw(t, "policy")
			args := genJSONSafeArgs(t, "args")

			var draft *DraftSnapshot
			if toolSlug == "GMAIL_SEND_DRAFT" {
				// Missing draft must fail closed.
				if _, _, err := PrepareConfirmation(connID, toolSlug, policy, args, nil); !errors.Is(err, ErrInvalid) {
					t.Fatalf("GMAIL_SEND_DRAFT with nil draft: err=%v, want ErrInvalid", err)
				}
				d := genDraftSnapshot(t, "draft")
				draft = &d
			}

			prepared, decision, err := PrepareConfirmation(connID, toolSlug, policy, args, draft)
			if err != nil {
				t.Fatalf("PrepareConfirmation failed: %v", err)
			}
			if !decision.Hold || decision.CanRemember {
				t.Fatalf("strict tool decision invalid: %+v", decision)
			}
			if !strings.HasPrefix(prepared.ActionDigest, "sha256:") {
				t.Fatalf("unexpected action digest: %q", prepared.ActionDigest)
			}
			if err := VerifyConfirmedExecution(prepared, draft); err != nil {
				t.Fatalf("VerifyConfirmedExecution valid confirmation failed: %v", err)
			}

			// Mutating any field of PreparedConfirmation must fail with ErrDigestMismatch.
			mutateField := rapid.IntRange(0, 5).Draw(t, "mutatePrepared")
			tampered := prepared
			switch mutateField {
			case 0:
				tampered.ConnectionID = prepared.ConnectionID + "_x"
			case 1:
				tampered.AuthMode = AuthModeComposio
			case 2:
				tampered.ToolSlug = "GOOGLEDRIVE_DELETE_FILE"
				if tampered.ToolSlug == prepared.ToolSlug {
					tampered.ToolSlug = "GMAIL_SEND_EMAIL"
				}
			case 3:
				clonedArgs := maps.Clone(prepared.Arguments)
				clonedArgs["_tampered"] = "yes"
				tampered.Arguments = clonedArgs
			case 4:
				tampered.DraftDigest = prepared.DraftDigest + "0"
			default:
				tampered.ActionDigest = prepared.ActionDigest + "0"
			}
			if err := verifyActionDigest(tampered); !errors.Is(err, ErrDigestMismatch) {
				t.Fatalf("verifyActionDigest(field=%d) = %v, want ErrDigestMismatch", mutateField, err)
			}
			if err := VerifyConfirmedExecution(tampered, draft); !errors.Is(err, ErrDigestMismatch) {
				t.Fatalf("VerifyConfirmedExecution(field=%d) = %v, want ErrDigestMismatch", mutateField, err)
			}

			// For draft-locked tools, nil or mutated draft must fail with ErrDraftChanged.
			if draft != nil {
				if err := VerifyConfirmedExecution(prepared, nil); !errors.Is(err, ErrDraftChanged) {
					t.Fatalf("VerifyConfirmedExecution(nil draft) = %v, want ErrDraftChanged", err)
				}
				mutDraft := *draft
				mutDraft.To = slices.Clone(draft.To)
				mutDraft.Cc = slices.Clone(draft.Cc)
				mutDraft.Bcc = slices.Clone(draft.Bcc)
				mutDraft.AttachmentDigests = slices.Clone(draft.AttachmentDigests)
				switch rapid.IntRange(0, 7).Draw(t, "mutateDraft") {
				case 0:
					mutDraft.DraftID += "_x"
				case 1:
					mutDraft.To = append(mutDraft.To, "intruder@example.test")
				case 2:
					mutDraft.Cc = append(mutDraft.Cc, "cc_extra@example.test")
				case 3:
					mutDraft.Bcc = append(mutDraft.Bcc, "bcc_extra@example.test")
				case 4:
					mutDraft.Subject += "!"
				case 5:
					mutDraft.BodyText += "!"
				case 6:
					mutDraft.BodyHTML += "!"
				default:
					mutDraft.AttachmentDigests = append(mutDraft.AttachmentDigests, "sha256:deadbeefcafebabe")
				}
				if err := VerifyConfirmedExecution(prepared, &mutDraft); !errors.Is(err, ErrDraftChanged) {
					t.Fatalf("VerifyConfirmedExecution(mutated draft) = %v, want ErrDraftChanged", err)
				}
			}
		})
	})
}

func encodeGmailB64(t *rapid.T, text, label string) string {
	if rapid.Bool().Draw(t, label+"_raw") {
		return base64.RawURLEncoding.EncodeToString([]byte(text))
	}
	return base64.URLEncoding.EncodeToString([]byte(text))
}

func cloneAnyTree(v any) any {
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			out[k] = cloneAnyTree(val)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, val := range x {
			out[i] = cloneAnyTree(val)
		}
		return out
	default:
		return v
	}
}

// Regression commits: dfd232a14
func TestPropertyGmailDraftSnapshotCompleteness(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		draftID := "dr_" + rapid.StringMatching(`[a-z0-9]{3,10}`).Draw(t, "draftID")
		var headers []any
		var wantTo, wantCc, wantBcc []string

		addAddrHeaders := func(headerVariants []string, target *[]string, prefix string) {
			hdrCount := rapid.IntRange(1, 3).Draw(t, prefix+"_hdrCount")
			for i := range hdrCount {
				addrCount := rapid.IntRange(1, 2).Draw(t, fmt.Sprintf("%s_addrCount_%d", prefix, i))
				addrs := make([]string, addrCount)
				for j := range addrCount {
					addr := fmt.Sprintf("%s_%d_%d_%s@example.test",
						prefix, i, j,
						rapid.StringMatching(`[a-z]{2,6}`).Draw(t, fmt.Sprintf("%s_u_%d_%d", prefix, i, j)),
					)
					addrs[j] = addr
					*target = append(*target, addr)
				}
				name := rapid.SampledFrom(headerVariants).Draw(t, fmt.Sprintf("%s_name_%d", prefix, i))
				headers = append(headers, map[string]any{
					"name":  name,
					"value": strings.Join(addrs, ", "),
				})
			}
		}
		addAddrHeaders([]string{"To", "to", "TO", " tO "}, &wantTo, "to")
		addAddrHeaders([]string{"Cc", "cc", "CC"}, &wantCc, "cc")
		addAddrHeaders([]string{"Bcc", "bcc", "BCC"}, &wantBcc, "bcc")

		subject := rapid.StringMatching(`[A-Za-z0-9 _.-]{1,30}`).Draw(t, "subject")
		headers = append(headers, map[string]any{"name": "Subject", "value": subject})

		var wantPlain []string
		var wantHTML []string
		attCount := 0

		plainN := rapid.IntRange(1, 3).Draw(t, "plainN")
		htmlN := rapid.IntRange(1, 3).Draw(t, "htmlN")
		attN := rapid.IntRange(1, 3).Draw(t, "attN")

		// Build nested multipart MIME tree with DFS order tracked.
		var buildLeafParts []any
		for i := range plainN {
			txt := "plain_" + rapid.StringMatching(`[A-Za-z0-9 _.-]{1,20}`).Draw(t, fmt.Sprintf("plain_%d", i))
			wantPlain = append(wantPlain, txt)
			mime := rapid.SampledFrom([]string{"text/plain", "TEXT/PLAIN", ""}).Draw(t, fmt.Sprintf("plainMime_%d", i))
			leaf := map[string]any{
				"mimeType": mime,
				"body":     map[string]any{"data": encodeGmailB64(t, txt, fmt.Sprintf("plainB64_%d", i))},
			}
			if rapid.Bool().Draw(t, fmt.Sprintf("nestPlain_%d", i)) {
				buildLeafParts = append(buildLeafParts, map[string]any{
					"mimeType": "multipart/alternative",
					"parts":    []any{leaf},
				})
			} else {
				buildLeafParts = append(buildLeafParts, leaf)
			}
		}
		for i := range htmlN {
			htmlTxt := "<p>html_" + rapid.StringMatching(`[A-Za-z0-9 _.-]{1,20}`).Draw(t, fmt.Sprintf("html_%d", i)) + "</p>"
			wantHTML = append(wantHTML, htmlTxt)
			leaf := map[string]any{
				"mimeType": rapid.SampledFrom([]string{"text/html", "TEXT/HTML"}).Draw(t, fmt.Sprintf("htmlMime_%d", i)),
				"body":     map[string]any{"data": encodeGmailB64(t, htmlTxt, fmt.Sprintf("htmlB64_%d", i))},
			}
			buildLeafParts = append(buildLeafParts, map[string]any{
				"mimeType": "multipart/related",
				"parts":    []any{leaf},
			})
		}
		for i := range attN {
			attCount++
			mode := rapid.IntRange(0, 2).Draw(t, fmt.Sprintf("attMode_%d", i))
			node := map[string]any{
				"mimeType": "application/pdf",
				"body":     map[string]any{"size": float64(rapid.IntRange(1, 500000).Draw(t, fmt.Sprintf("attSize_%d", i)))},
			}
			if mode == 0 || mode == 2 {
				node["filename"] = fmt.Sprintf("file_%d_%s.pdf", i, rapid.StringMatching(`[a-z0-9]{2,6}`).Draw(t, fmt.Sprintf("attName_%d", i)))
			}
			if mode == 1 || mode == 2 {
				node["body"].(map[string]any)["attachmentId"] = fmt.Sprintf("ANGjdJ_%d_%s", i, rapid.StringMatching(`[a-z0-9]{4,10}`).Draw(t, fmt.Sprintf("attID_%d", i)))
			}
			buildLeafParts = append(buildLeafParts, node)
		}

		draftObj := map[string]any{
			"id": draftID,
			"message": map[string]any{
				"payload": map[string]any{
					"mimeType": "multipart/mixed",
					"headers":  headers,
					"parts":    buildLeafParts,
				},
			},
		}

		snap := ExtractDraftSnapshotFromGmailDraft("fallback_id", draftObj)
		if snap.DraftID != draftID {
			t.Fatalf("DraftID = %q, want %q", snap.DraftID, draftID)
		}
		if !slices.Equal(snap.To, wantTo) {
			t.Fatalf("To = %v, want %v", snap.To, wantTo)
		}
		if !slices.Equal(snap.Cc, wantCc) {
			t.Fatalf("Cc = %v, want %v", snap.Cc, wantCc)
		}
		if !slices.Equal(snap.Bcc, wantBcc) {
			t.Fatalf("Bcc = %v, want %v", snap.Bcc, wantBcc)
		}
		if snap.Subject != subject {
			t.Fatalf("Subject = %q, want %q", snap.Subject, subject)
		}
		if snap.BodyText != strings.Join(wantPlain, "\n") {
			t.Fatalf("BodyText = %q, want %q", snap.BodyText, strings.Join(wantPlain, "\n"))
		}
		if snap.BodyHTML != strings.Join(wantHTML, "\n") {
			t.Fatalf("BodyHTML = %q, want %q", snap.BodyHTML, strings.Join(wantHTML, "\n"))
		}
		if len(snap.AttachmentDigests) != attCount {
			t.Fatalf("AttachmentDigests len = %d, want %d", len(snap.AttachmentDigests), attCount)
		}

		baseDigest := ComputeDraftDigest(snap)

		// 1. Mutating recipients changes ComputeDraftDigest.
		mutRecip := cloneAnyTree(draftObj).(map[string]any)
		mutPayload := mutRecip["message"].(map[string]any)["payload"].(map[string]any)
		mutPayload["headers"] = append(mutPayload["headers"].([]any), map[string]any{"name": "To", "value": "extra_recipient@example.test"})
		if d := ComputeDraftDigest(ExtractDraftSnapshotFromGmailDraft("fallback_id", mutRecip)); d == baseDigest {
			t.Fatal("adding recipient did not change ComputeDraftDigest")
		}

		// 2. Mutating a body part changes ComputeDraftDigest.
		mutBody := cloneAnyTree(draftObj).(map[string]any)
		mutBodyParts := mutBody["message"].(map[string]any)["payload"].(map[string]any)["parts"].([]any)
		mutBodyParts = append(mutBodyParts, map[string]any{
			"mimeType": "text/plain",
			"body":     map[string]any{"data": base64.RawURLEncoding.EncodeToString([]byte("injected_tail"))},
		})
		mutBody["message"].(map[string]any)["payload"].(map[string]any)["parts"] = mutBodyParts
		if d := ComputeDraftDigest(ExtractDraftSnapshotFromGmailDraft("fallback_id", mutBody)); d == baseDigest {
			t.Fatal("mutating MIME body parts did not change ComputeDraftDigest")
		}

		// 3. Mutating attachment metadata changes ComputeDraftDigest.
		mutAtt := cloneAnyTree(draftObj).(map[string]any)
		mutAttParts := mutAtt["message"].(map[string]any)["payload"].(map[string]any)["parts"].([]any)
		lastAtt := mutAttParts[len(mutAttParts)-1].(map[string]any)
		lastAttBody := lastAtt["body"].(map[string]any)
		lastAttBody["size"] = lastAttBody["size"].(float64) + 1
		if d := ComputeDraftDigest(ExtractDraftSnapshotFromGmailDraft("fallback_id", mutAtt)); d == baseDigest {
			t.Fatal("mutating attachment size did not change ComputeDraftDigest")
		}
	})
}

// Regression commits: dfd232a14
func TestPropertyNormalizedSecretKeyScrubbing(t *testing.T) {
	t.Parallel()
	forbiddenCanonical := make([]string, 0, len(forbiddenSecretResponseKeys))
	for k := range forbiddenSecretResponseKeys {
		forbiddenCanonical = append(forbiddenCanonical, k)
	}
	slices.Sort(forbiddenCanonical)
	separators := []string{"", "_", "-", ".", " ", "__", "-_", " . "}

	rapid.Check(t, func(t *rapid.T) {
		canonical := rapid.SampledFrom(forbiddenCanonical).Draw(t, "canonical")
		var obf strings.Builder
		obf.WriteString(rapid.SampledFrom(separators).Draw(t, "leadSep"))
		for i, ch := range canonical {
			if rapid.Bool().Draw(t, fmt.Sprintf("upper_%d", i)) && ch >= 'a' && ch <= 'z' {
				obf.WriteRune(ch - ('a' - 'A'))
			} else {
				obf.WriteRune(ch)
			}
			if rapid.Bool().Draw(t, fmt.Sprintf("sep_%d", i)) {
				obf.WriteString(rapid.SampledFrom(separators).Draw(t, fmt.Sprintf("sepVal_%d", i)))
			}
		}
		obf.WriteString(rapid.SampledFrom(separators).Draw(t, "trailSep"))
		obfuscatedKey := obf.String()

		if got := normalizeSecretKeyName(obfuscatedKey); got != canonical {
			t.Fatalf("normalizeSecretKeyName(%q) = %q, want %q", obfuscatedKey, got, canonical)
		}

		depth := rapid.IntRange(0, 6).Draw(t, "depth")
		secretMap := map[string]any{obfuscatedKey: "benign_value"}
		nested := embedInNestedStructure(t, secretMap, depth)
		if err := assertSecretFreeMap(nested); !errors.Is(err, ErrSecretLeakDetected) {
			t.Fatalf("assertSecretFreeMap failed to reject obfuscated key %q at depth %d: err=%v", obfuscatedKey, depth, err)
		}

		// A key whose normalized form is not forbidden should pass.
		safeKey := "safe_" + rapid.StringMatching(`[a-z0-9]{1,12}`).Draw(t, "safeKey")
		if !forbiddenSecretResponseKeys[normalizeSecretKeyName(safeKey)] {
			safeTree := embedInNestedStructure(t, map[string]any{safeKey: "benign"}, depth)
			if err := assertSecretFreeMap(safeTree); err != nil {
				t.Fatalf("assertSecretFreeMap rejected benign key %q: %v", safeKey, err)
			}
		}
	})
}

// Regression commits: dfd232a14
func TestPropertyRPCPathSegmentAndURLRedaction(t *testing.T) {
	t.Parallel()

	t.Run("validate_rpc_path_segment", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			var raw string
			switch rapid.IntRange(0, 5).Draw(t, "mode") {
			case 0:
				raw = genBlankString(t, "blank")
			case 1:
				raw = rapid.SampledFrom([]string{".", "..", " . ", " .. "}).Draw(t, "dot")
			case 2:
				badChar := rapid.SampledFrom([]string{"/", "\\", "?", "#", "%", "\r", "\n", "\x00"}).Draw(t, "badChar")
				raw = "a" + badChar + "b"
			case 3:
				raw = strings.Repeat("x", rapid.IntRange(257, 320).Draw(t, "overLen"))
			case 4:
				raw = rapid.StringMatching(`[A-Za-z0-9:._@+-]{1,64}`).Draw(t, "valid")
			default:
				raw = rapid.String().Draw(t, "arbitrary")
			}

			trimmed := strings.TrimSpace(raw)
			wantBad := trimmed == "" || len(trimmed) > 256 || trimmed == "." || trimmed == ".." ||
				strings.ContainsAny(trimmed, "/\\?#%\r\n\x00")
			got, err := validateRPCPathSegment("tenant_id", raw)
			if wantBad {
				if !errors.Is(err, ErrInvalid) {
					t.Fatalf("validateRPCPathSegment(%q) = (%q, %v), want ErrInvalid", raw, got, err)
				}
			} else {
				if err != nil {
					t.Fatalf("validateRPCPathSegment(%q) unexpected err=%v", raw, err)
				}
				if want := url.PathEscape(trimmed); got != want {
					t.Fatalf("validateRPCPathSegment(%q) = %q, want %q", raw, got, want)
				}
			}
		})
	})

	t.Run("unwrap_url_error_chains", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			root := errors.New("root_" + rapid.StringMatching(`[a-z0-9]{4,12}`).Draw(t, "rootMsg"))
			depth := rapid.IntRange(1, 6).Draw(t, "depth")
			err := root
			for i := range depth {
				secretURL := fmt.Sprintf("https://internal.example.test/secret_%d?token=leak_%d", i, i)
				err = &url.Error{Op: "Post", URL: secretURL, Err: err}
				if rapid.Bool().Draw(t, fmt.Sprintf("fmtWrap_%d", i)) {
					err = fmt.Errorf("layer %d: %w", i, err)
				}
			}
			unwrapped := unwrapURLError(err)
			if !errors.Is(unwrapped, root) {
				t.Fatalf("unwrapURLError lost root error: got %v, want %v", unwrapped, root)
			}
			if strings.Contains(unwrapped.Error(), "internal.example.test") || strings.Contains(unwrapped.Error(), "token=leak") {
				t.Fatalf("unwrapURLError leaked URL into error text: %q", unwrapped.Error())
			}
		})
	})

	t.Run("harden_rpc_http_client_clones_and_blocks_redirects", func(t *testing.T) {
		var redirectTargetHits atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/leaked" {
				redirectTargetHits.Add(1)
				w.WriteHeader(http.StatusOK)
				return
			}
			http.Redirect(w, r, "/leaked", http.StatusFound)
		}))
		defer srv.Close()

		rapid.Check(t, func(t *rapid.T) {
			useNil := rapid.Bool().Draw(t, "useNil")
			var base *http.Client
			var origTimeout time.Duration
			var origCheckRedirectCalled atomic.Bool
			if !useNil {
				origTimeout = time.Duration(rapid.IntRange(-5, 60).Draw(t, "timeoutSec")) * time.Second
				base = &http.Client{
					Timeout: origTimeout,
					CheckRedirect: func(*http.Request, []*http.Request) error {
						origCheckRedirectCalled.Store(true)
						return nil
					},
				}
			}

			hardened := hardenRPCHTTPClient(base)
			if hardened == nil {
				t.Fatal("hardenRPCHTTPClient returned nil")
			}
			if base != nil {
				if hardened == base {
					t.Fatal("hardenRPCHTTPClient must clone caller's client")
				}
				if base.Timeout != origTimeout {
					t.Fatalf("caller client Timeout mutated: got %v, want %v", base.Timeout, origTimeout)
				}
				if err := base.CheckRedirect(nil, nil); err != nil || !origCheckRedirectCalled.Load() {
					t.Fatal("caller client CheckRedirect was mutated")
				}
			}
			if hardened.Timeout <= 0 {
				t.Fatalf("hardened Timeout must be > 0, got %v", hardened.Timeout)
			}
			if base != nil && origTimeout > 0 && hardened.Timeout != origTimeout {
				t.Fatalf("hardened Timeout = %v, want %v", hardened.Timeout, origTimeout)
			}
			if (base == nil || origTimeout <= 0) && hardened.Timeout != defaultRPCHTTPTimeout {
				t.Fatalf("hardened default Timeout = %v, want %v", hardened.Timeout, defaultRPCHTTPTimeout)
			}
			if err := hardened.CheckRedirect(nil, nil); !errors.Is(err, errRPCRedirectsDisabled) {
				t.Fatalf("hardened CheckRedirect = %v, want errRPCRedirectsDisabled", err)
			}
		})

		// End-to-end check that HTTPTransport refuses redirects and strips *url.Error.
		transport := NewHTTPTransport(srv.URL, "secret-internal-token", srv.Client(), slog.New(slog.DiscardHandler))
		_, err := transport.Execute(t.Context(), RPCRequest{
			TenantID:     "tenant_1",
			OwnerActorID: "actor_1",
			ComputerID:   "comp_1",
			Action:       ActionStatus,
		})
		if !errors.Is(err, errRPCRedirectsDisabled) {
			t.Fatalf("HTTPTransport redirect err = %v, want errRPCRedirectsDisabled", err)
		}
		if redirectTargetHits.Load() != 0 {
			t.Fatalf("redirect target was hit %d times, want 0", redirectTargetHits.Load())
		}
		if strings.Contains(err.Error(), srv.URL) {
			t.Fatalf("HTTPTransport error leaked endpoint URL: %q", err.Error())
		}
	})
}

// Regression commits: dfd232a14
func TestPropertyReconnectSyncerCooldownPruning(t *testing.T) {
	t.Parallel()
	baseTime := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)

	rapid.Check(t, func(t *rapid.T) {
		successCooldown := time.Duration(rapid.IntRange(-10, 300).Draw(t, "successSec")) * time.Second
		failureCooldown := time.Duration(rapid.IntRange(-10, 300).Draw(t, "failureSec")) * time.Second
		now := baseTime.Add(time.Duration(rapid.IntRange(-60, 600).Draw(t, "nowOffsetSec")) * time.Second)

		n := rapid.IntRange(0, 40).Draw(t, "entryCount")
		initial := make(map[string]reconnectSyncRecord, n)
		for i := range n {
			key := fmt.Sprintf("t%d\x00a%d\x00c%d", i, i, i)
			at := baseTime.Add(time.Duration(rapid.IntRange(-300, 600).Draw(t, fmt.Sprintf("at_%d", i))) * time.Second)
			succeeded := rapid.Bool().Draw(t, fmt.Sprintf("ok_%d", i))
			initial[key] = reconnectSyncRecord{at: at, succeeded: succeeded}
		}

		syncer := &ReconnectSyncer{
			successCooldown: successCooldown,
			failureCooldown: failureCooldown,
			lastRun:         maps.Clone(initial),
		}
		syncer.pruneExpiredLastRunLocked(now)

		expectedRemaining := 0
		for k, prev := range initial {
			window := failureCooldown
			if prev.succeeded {
				window = successCooldown
			}
			wantKeep := window > 0 && now.Sub(prev.at) < window
			got, exists := syncer.lastRun[k]
			if exists != wantKeep {
				t.Fatalf("key %q (succeeded=%v, age=%v, window=%v): exists=%v, want %v",
					k, prev.succeeded, now.Sub(prev.at), window, exists, wantKeep)
			}
			if wantKeep {
				expectedRemaining++
				if got != prev {
					t.Fatalf("key %q record mutated: got %+v, want %+v", k, got, prev)
				}
			}
		}
		if len(syncer.lastRun) != expectedRemaining {
			t.Fatalf("lastRun len = %d, want %d", len(syncer.lastRun), expectedRemaining)
		}
	})
}

// Regression commits: dfd232a14
func TestPropertyMemoryRepoDeepCloneIsolation(t *testing.T) {
	t.Parallel()
	allScopes := []httpapi.GoogleDirectOAuthScope{
		httpapi.GoogleDirectOAuthScopeGmailReadonly,
		httpapi.GoogleDirectOAuthScopeGmailCompose,
		httpapi.GoogleDirectOAuthScopeCalendarReadonly,
		httpapi.GoogleDirectOAuthScopeCalendarEvents,
		httpapi.GoogleDirectOAuthScopeDriveReadonly,
		httpapi.GoogleDirectOAuthScopeDriveFile,
	}

	rapid.Check(t, func(t *rapid.T) {
		repo := NewMemoryRepository()
		tenantID := "t_" + rapid.StringMatching(`[a-z0-9]{2,8}`).Draw(t, "tenant")
		accountID := "a_" + rapid.StringMatching(`[a-z0-9]{2,8}`).Draw(t, "account")
		secretBytes := rapid.SliceOfN(rapid.Byte(), 1, 48).Draw(t, "secret")
		scopes := rapid.SliceOfN(rapid.SampledFrom(allScopes), 1, 6).Draw(t, "scopes")
		expTime := time.Date(2026, 12, 7, 15, 0, 0, 0, time.UTC).Add(time.Duration(rapid.IntRange(1, 10000).Draw(t, "expSec")) * time.Second)

		origSecret := slices.Clone(secretBytes)
		origScopes := slices.Clone(scopes)
		origExp := expTime

		input := StoredConfig{
			TenantID:               tenantID,
			AccountID:              accountID,
			AuthMode:               AuthModeDirectOAuth,
			ClientID:               "client-id-1",
			ClientSecretCiphertext: secretBytes,
			Scopes:                 scopes,
			Status:                 httpapi.GoogleDirectOAuthStatusConnected,
			TokenExpiresAt:         &expTime,
		}

		upserted, err := repo.Upsert(context.Background(), input)
		if err != nil {
			t.Fatalf("Upsert failed: %v", err)
		}

		// Mutate caller's input slices and timestamp pointer after Upsert.
		input.ClientSecretCiphertext[0] ^= 0xFF
		input.Scopes[0] = httpapi.GoogleDirectOAuthScope("mutated_input_scope")
		*input.TokenExpiresAt = origExp.Add(48 * time.Hour)

		// Mutate Upsert's returned copy as well.
		upserted.ClientSecretCiphertext[0] ^= 0xAA
		upserted.Scopes[0] = httpapi.GoogleDirectOAuthScope("mutated_upsert_scope")
		*upserted.TokenExpiresAt = origExp.Add(96 * time.Hour)

		got1, found, err := repo.Get(context.Background(), tenantID, accountID)
		if err != nil || !found {
			t.Fatalf("Get #1 failed: found=%v err=%v", found, err)
		}
		if !slices.Equal(got1.ClientSecretCiphertext, origSecret) {
			t.Fatalf("ClientSecretCiphertext aliased after Upsert mutation: got %x, want %x", got1.ClientSecretCiphertext, origSecret)
		}
		if !slices.Equal(got1.Scopes, origScopes) {
			t.Fatalf("Scopes aliased after Upsert mutation: got %v, want %v", got1.Scopes, origScopes)
		}
		if got1.TokenExpiresAt == nil || !got1.TokenExpiresAt.Equal(origExp) {
			t.Fatalf("TokenExpiresAt aliased after Upsert mutation: got %v, want %v", got1.TokenExpiresAt, origExp)
		}

		// Mutate Get #1's returned slices and timestamp pointer.
		got1.ClientSecretCiphertext[0] ^= 0x55
		got1.Scopes[0] = httpapi.GoogleDirectOAuthScope("mutated_get1_scope")
		*got1.TokenExpiresAt = origExp.Add(-72 * time.Hour)

		got2, found, err := repo.Get(context.Background(), tenantID, accountID)
		if err != nil || !found {
			t.Fatalf("Get #2 failed: found=%v err=%v", found, err)
		}
		if !slices.Equal(got2.ClientSecretCiphertext, origSecret) {
			t.Fatalf("ClientSecretCiphertext aliased after Get mutation: got %x, want %x", got2.ClientSecretCiphertext, origSecret)
		}
		if !slices.Equal(got2.Scopes, origScopes) {
			t.Fatalf("Scopes aliased after Get mutation: got %v, want %v", got2.Scopes, origScopes)
		}
		if got2.TokenExpiresAt == nil || !got2.TokenExpiresAt.Equal(origExp) {
			t.Fatalf("TokenExpiresAt aliased after Get mutation: got %v, want %v", got2.TokenExpiresAt, origExp)
		}

		// Verify empty-secret Upsert preserves stored ciphertext without aliasing.
		updated, err := repo.Upsert(context.Background(), StoredConfig{
			TenantID:  tenantID,
			AccountID: accountID,
			AuthMode:  AuthModeDirectOAuth,
			ClientID:  "client-id-2",
			Scopes:    slices.Clone(origScopes),
			Status:    httpapi.GoogleDirectOAuthStatusConnected,
		})
		if err != nil {
			t.Fatalf("second Upsert failed: %v", err)
		}
		updated.ClientSecretCiphertext[0] ^= 0x33
		got3, found, err := repo.Get(context.Background(), tenantID, accountID)
		if err != nil || !found {
			t.Fatalf("Get #3 failed: found=%v err=%v", found, err)
		}
		if !slices.Equal(got3.ClientSecretCiphertext, origSecret) {
			t.Fatalf("preserved ClientSecretCiphertext aliased: got %x, want %x", got3.ClientSecretCiphertext, origSecret)
		}
	})
}
