package agentdocument

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"pgregory.net/rapid"
)

func genValidInvocationID(t *rapid.T, label string) string {
	raw := rapid.SliceOfN(rapid.Byte(), 32, 32).Draw(t, label)
	return "agent-invocation-sha256:" + hex.EncodeToString(raw)
}

func genValidAuthID(t *rapid.T, label string) string {
	first := rapid.SampledFrom([]byte("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")).Draw(t, label+"_first")
	rest := rapid.StringMatching(`[A-Za-z0-9_-]{0,24}`).Draw(t, label+"_rest")
	return string(first) + rest
}

func genBadAuthID(t *rapid.T, label string) string {
	return rapid.OneOf(
		rapid.Just(""),
		rapid.Just(strings.Repeat("a", 129)),
		rapid.Just("_leading_underscore"),
		rapid.Just("-leading-dash"),
		rapid.Just("../traversal"),
		rapid.Just("has space"),
		rapid.Just("has/slash"),
		rapid.Just("has\x00nul"),
	).Draw(t, label)
}

// Regression commits: 2c5213235
func TestPropertySemanticCreateAndCommentToolBounds(t *testing.T) {
	t.Parallel()

	oversizedSemantic := bytes.Repeat([]byte(" "), 262145)
	oversizedMarkdown := strings.Repeat("m", 1048577)
	validChange := json.RawMessage(`[{"kind":"set_title","title":"Updated"}]`)
	tooManySegments := make([]Segment, 1001)
	for i := range tooManySegments {
		tooManySegments[i] = Segment{Type: "text", Content: "x"}
	}

	rapid.Check(t, func(t *rapid.T) {
		// 1. validAuthorityID & validInvocationID exact invariants.
		candID := rapid.StringOfN(rapid.Rune(), 0, 140, -1).Draw(t, "candID")
		wantAuthID := len(candID) >= 1 && len(candID) <= 128 && asciiAlphaNumeric(candID[0])
		for i := 1; wantAuthID && i < len(candID); i++ {
			c := candID[i]
			if !asciiAlphaNumeric(c) && c != '_' && c != '-' {
				wantAuthID = false
			}
		}
		if got := validAuthorityID(candID); got != wantAuthID {
			t.Fatalf("validAuthorityID(%q) = %v, want %v", candID, got, wantAuthID)
		}

		validInv := genValidInvocationID(t, "validInv")
		if !validInvocationID(validInv) {
			t.Fatalf("validInvocationID rejected generated valid ID %q", validInv)
		}
		badInv := rapid.SampledFrom([]string{
			"",
			"agent-invocation-sha256:" + strings.Repeat("a", 63),
			"agent-invocation-sha256:" + strings.Repeat("a", 65),
			"agent-invocation-sha256:" + strings.Repeat("A", 64),
			"agent-invocation-sha256:" + strings.Repeat("g", 64),
			"other-prefix:" + strings.Repeat("a", 64),
		}).Draw(t, "badInv")
		if validInvocationID(badInv) {
			t.Fatalf("validInvocationID accepted invalid ID %q", badInv)
		}

		// 2. SemanticTool rejects invalid payloads/IDs BEFORE calling Authorize.
		authCalled := false
		failAuth := fakeAuthorizer{authorize: func(context.Context, string, string) (agentauth.Authorization, error) {
			authCalled = true
			return agentauth.Authorization{}, errors.New("should not authorize invalid input")
		}}
		failMut := fakeMutator{apply: func(context.Context, document.ApplySemanticMutationInput) (document.SemanticMutationResult, error) {
			return document.SemanticMutationResult{}, errors.New("should not mutate invalid input")
		}}
		semTool := NewSemanticTool(failAuth, failMut)

		badSemCase := rapid.IntRange(0, 6).Draw(t, "badSemCase")
		semInput := SemanticInput{
			DocumentID:     genValidAuthID(t, "semDoc"),
			InvocationID:   validInv,
			SchemaVersion:  "blocknote-semantic-v1",
			SemanticChange: validChange,
		}
		switch badSemCase {
		case 0:
			semInput.DocumentID = genBadAuthID(t, "badSemDoc")
		case 1:
			semInput.InvocationID = badInv
		case 2:
			semInput.SchemaVersion = rapid.SampledFrom([]string{"", "v2", "blocknote-semantic-v2"}).Draw(t, "badSchema")
		case 3:
			semInput.SemanticChange = nil
		case 4:
			semInput.SemanticChange = oversizedSemantic
		case 5:
			// Invalid UTF-8 bytes in SemanticChange.
			badByte := rapid.SampledFrom([]byte{0x80, 0xc0, 0xfe, 0xff}).Draw(t, "semBadUTF8")
			semInput.SemanticChange = json.RawMessage([]byte{'"', 'a', badByte, '"'})
		case 6:
			// Invalid JSON.
			semInput.SemanticChange = json.RawMessage(rapid.SampledFrom([]string{"{", "[1,2", "not-json", `{"a":}`}).Draw(t, "badJSON"))
		}
		if _, err := semTool.Apply(context.Background(), "tok", semInput); !errors.Is(err, document.ErrInvalidInput) {
			t.Fatalf("SemanticTool.Apply(bad case %d) err = %v, want ErrInvalidInput", badSemCase, err)
		}
		if authCalled {
			t.Fatalf("SemanticTool.Apply(bad case %d) invoked Authorize before input validation", badSemCase)
		}

		// 3. SemanticTool fails closed with ErrSemanticForbidden on target/document/room conflicts.
		docA := genValidAuthID(t, "docA")
		docB := genValidAuthID(t, "docB")
		for docB == docA {
			docB = docA + "_other"
		}
		roomA := genValidAuthID(t, "roomA")
		roomB := genValidAuthID(t, "roomB")
		for roomB == roomA {
			roomB = roomA + "_other"
		}
		principal := &agentcredential.Principal{
			CredentialID: "cred_1", AgentID: "agent_1", AgentActorID: "actor_1", TenantID: "tenant_1",
		}
		conflictCase := rapid.IntRange(0, 4).Draw(t, "conflictCase")
		var conflictAuth agentauth.Authorization
		reqDocID := docA
		switch conflictCase {
		case 0:
			// Target.Kind == "document" with empty authorization.DocumentID.
			conflictAuth = agentauth.Authorization{
				Principal: principal,
				Target:    agentauth.Target{Kind: "document", ID: docA},
			}
		case 1:
			// Target.Kind == "document" where input.DocumentID != authorization.DocumentID.
			conflictAuth = agentauth.Authorization{
				Principal:  principal,
				DocumentID: docB, Target: agentauth.Target{Kind: "document", ID: docB},
			}
		case 2:
			// Non-empty authorization.DocumentID conflicts with input.DocumentID.
			conflictAuth = agentauth.Authorization{
				Principal:  principal,
				DocumentID: docB, Target: agentauth.Target{Kind: "task", ID: "task_1"},
			}
		case 3:
			// Target.Kind == "room" where Target.ID conflicts with authorization.RoomID.
			conflictAuth = agentauth.Authorization{
				Principal: principal,
				RoomID:    roomA, Target: agentauth.Target{Kind: "room", ID: roomB},
			}
		case 4:
			// Missing principal on authorization.
			conflictAuth = agentauth.Authorization{
				Principal:  nil,
				DocumentID: docA, Target: agentauth.Target{Kind: "document", ID: docA},
			}
		}
		mutCalled := false
		conflictTool := NewSemanticTool(
			fakeAuthorizer{authorize: func(context.Context, string, string) (agentauth.Authorization, error) {
				return conflictAuth, nil
			}},
			fakeMutator{apply: func(context.Context, document.ApplySemanticMutationInput) (document.SemanticMutationResult, error) {
				mutCalled = true
				return document.SemanticMutationResult{}, nil
			}},
		)
		if _, err := conflictTool.Apply(context.Background(), "tok", SemanticInput{
			DocumentID: reqDocID, InvocationID: validInv,
			SchemaVersion: "blocknote-semantic-v1", SemanticChange: validChange,
		}); !errors.Is(err, ErrSemanticForbidden) || mutCalled {
			t.Fatalf("SemanticTool conflict case %d: err=%v mutCalled=%v, want ErrSemanticForbidden and false",
				conflictCase, err, mutCalled)
		}

		// Valid matching room authorization passes server-authorized target cleanly.
		var gotInput document.ApplySemanticMutationInput
		okTool := NewSemanticTool(
			fakeAuthorizer{authorize: func(context.Context, string, string) (agentauth.Authorization, error) {
				return agentauth.Authorization{
					Principal: principal,
					RoomID:    roomA, Target: agentauth.Target{Kind: "room", ID: roomA},
				}, nil
			}},
			fakeMutator{apply: func(_ context.Context, in document.ApplySemanticMutationInput) (document.SemanticMutationResult, error) {
				gotInput = in
				return document.SemanticMutationResult{
					SemanticMutationID: "mut_1", Status: document.SemanticMutationApplied,
					RevisionID: "rev_1", HistoryEntryID: "hist_1",
				}, nil
			}},
		)
		if _, err := okTool.Apply(context.Background(), "tok", SemanticInput{
			DocumentID: docA, InvocationID: validInv,
			SchemaVersion: "blocknote-semantic-v1", SemanticChange: validChange,
		}); err != nil {
			t.Fatalf("valid room SemanticTool.Apply failed: %v", err)
		}
		if gotInput.TargetKind != "room" || gotInput.TargetID != roomA || gotInput.DocumentID != docA {
			t.Fatalf("unexpected forwarded mutation input: %+v", gotInput)
		}

		// 4. CreateTool rejects invalid UTF-8/NUL/oversized markdown and room target mismatch.
		createAuthCalled := false
		createTool := NewCreateTool(
			fakeAuthorizer{authorize: func(context.Context, string, string) (agentauth.Authorization, error) {
				createAuthCalled = true
				return agentauth.Authorization{
					Principal: principal,
					RoomID:    roomA, Target: agentauth.Target{Kind: "room", ID: roomB},
				}, nil
			}},
			fakeCreator{create: func(context.Context, document.CreateAgentDocumentInput) (document.CreateAgentDocumentResult, error) {
				return document.CreateAgentDocumentResult{}, errors.New("should not create")
			}},
		)
		badCreateMD := rapid.SampledFrom([]string{
			"hello\x00world",
			string([]byte{'a', 0xff, 'b'}),
			oversizedMarkdown,
		}).Draw(t, "badCreateMD")
		if _, err := createTool.Create(context.Background(), "tok", CreateInput{
			InvocationID: validInv, Title: "Good Title", Markdown: badCreateMD,
		}); !errors.Is(err, document.ErrInvalidInput) || createAuthCalled {
			t.Fatalf("CreateTool bad markdown err=%v authCalled=%v, want ErrInvalidInput", err, createAuthCalled)
		}
		if _, err := createTool.Create(context.Background(), "tok", CreateInput{
			InvocationID: validInv, Title: "Good Title", Markdown: "# ok",
		}); !errors.Is(err, ErrCreateForbidden) {
			t.Fatalf("CreateTool room conflict err=%v, want ErrCreateForbidden", err)
		}

		// 5. CommentTool enforces authority ID, invocation ID, segment-count, and replacement bounds.
		commentSvc := &fakeCommentService{}
		docMut := &fakeDocumentMutator{}
		commentTool := NewCommentTool(&fakeContextAuthorizer{authorization: documentAuthorization()}, commentSvc, docMut)

		badTID := genBadAuthID(t, "badCommentTID")
		if _, err := commentTool.GetThread(context.Background(), "tok", badTID); !errors.Is(err, document.ErrCommentInvalidInput) {
			t.Fatalf("CommentTool.GetThread(%q) err=%v, want ErrCommentInvalidInput", badTID, err)
		}
		if _, err := commentTool.Reply(context.Background(), "tok", ReplyInput{
			ThreadID: genValidAuthID(t, "okTID"), InvocationID: validInv, Segments: tooManySegments,
		}); !errors.Is(err, document.ErrCommentInvalidInput) {
			t.Fatalf("CommentTool.Reply(>1000 segments) err=%v, want ErrCommentInvalidInput", err)
		}
		badParentID := rapid.SampledFrom([]string{
			strings.Repeat("a", 129),
			"_leading_underscore",
			"-leading-dash",
			"../traversal",
			"has space",
			"has/slash",
			"has\x00nul",
		}).Draw(t, "badParentID")
		if _, err := commentTool.Reply(context.Background(), "tok", ReplyInput{
			ThreadID: genValidAuthID(t, "okTID2"), ParentCommentID: badParentID, InvocationID: validInv,
			Segments: []Segment{{Type: "text", Content: "hi"}},
		}); !errors.Is(err, document.ErrCommentInvalidInput) {
			t.Fatalf("CommentTool.Reply(bad parent %q) err=%v, want ErrCommentInvalidInput", badParentID, err)
		}
		badRepl := rapid.SampledFrom([]string{"a\x00b", string([]byte{'a', 0xff})}).Draw(t, "badRepl")
		if !utf8.ValidString(badRepl) || strings.ContainsRune(badRepl, '\x00') {
			if _, err := commentTool.ReplaceText(context.Background(), "tok", ReplaceInput{
				ThreadID: genValidAuthID(t, "okTID3"), InvocationID: validInv, Replacement: badRepl,
			}); !errors.Is(err, document.ErrInvalidInput) {
				t.Fatalf("CommentTool.ReplaceText(%q) err=%v, want ErrInvalidInput", badRepl, err)
			}
		}
		if commentSvc.getCalls != 0 {
			t.Fatalf("CommentTool called GetThreadForAgent %d times on invalid inputs", commentSvc.getCalls)
		}
	})
}
