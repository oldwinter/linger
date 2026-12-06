package roomdocument

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
)

func TestHTTPRuntimeImportContract(t *testing.T) {
	stateBytes := []byte{1, 2, 3, 4}
	digest := sha256.Sum256(stateBytes)
	validResponse := `{"state_bytes":"` + base64.StdEncoding.EncodeToString(stateBytes) +
		`","bytes_sha256":"` + hex.EncodeToString(digest[:]) +
		`","state_vector":"AA==","state_hash":"` + hex.EncodeToString(digest[:]) +
		`","state_hash_version":1,"complete_references":{"document_asset_ids":[],"document_thread_ids":[]},"warnings":[]}`

	for name, responseBody := range map[string]string{
		"trailing JSON":    validResponse + `{}`,
		"wrong bytes hash": strings.Replace(validResponse, hex.EncodeToString(digest[:]), strings.Repeat("b", 64), 1),
		"wrong state hash": strings.Replace(validResponse, `"state_hash":"`+hex.EncodeToString(digest[:])+`"`, `"state_hash":"`+strings.Repeat("c", 64)+`"`, 1),
		"unknown response": strings.Replace(validResponse, `"warnings":[]`, `"warnings":[],"unknown":true`, 1),
		"null references":  strings.Replace(validResponse, `{"document_asset_ids":[],"document_thread_ids":[]}`, `{"document_asset_ids":null,"document_thread_ids":[]}`, 1),
		"null warnings":    strings.Replace(validResponse, `"warnings":[]`, `"warnings":null`, 1),
	} {
		t.Run(name, func(t *testing.T) {
			client := &http.Client{Transport: roundTripFunc(func(request *http.Request) (*http.Response, error) {
				if request.Header.Get("Authorization") != "Bearer runtime-secret" {
					t.Fatal("Runtime request omitted the service bearer credential")
				}
				deadline, ok := request.Context().Deadline()
				if !ok || time.Until(deadline) <= 0 || time.Until(deadline) > importTimeout {
					t.Fatalf("Runtime request deadline=%v ok=%v", deadline, ok)
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Body:       io.NopCloser(strings.NewReader(responseBody)),
					Header:     make(http.Header),
					Request:    request,
				}, nil
			})}
			runtime, err := NewHTTPRuntime("https://runtime.example.test", "runtime-secret", client)
			if err != nil {
				t.Fatal(err)
			}
			_, err = runtime.Import(context.Background(), document.ImportRequest{
				OperationID: "9b5be123-4fd2-4a47-a98d-548879f3fc78", SourceKind: "blank",
			})
			if !errors.Is(err, ErrInvalidState) {
				t.Fatalf("Import invalid response error=%v, want ErrInvalidState", err)
			}
		})
	}
}

func TestHTTPRuntimeMapsTransportFailureToUnavailable(t *testing.T) {
	client := &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		return nil, errors.New("runtime offline")
	})}
	runtime, err := NewHTTPRuntime("https://runtime.example.test", "runtime-secret", client)
	if err != nil {
		t.Fatal(err)
	}
	_, err = runtime.Import(context.Background(), document.ImportRequest{
		OperationID: "9b5be123-4fd2-4a47-a98d-548879f3fc78", SourceKind: "blank",
	})
	if !errors.Is(err, ErrRuntimeUnavailable) {
		t.Fatalf("Import transport error=%v, want ErrRuntimeUnavailable", err)
	}
}

func TestHTTPRuntimeDefaultClientDefersToOperationDeadlines(t *testing.T) {
	runtime, err := NewHTTPRuntime("https://runtime.example.test", "runtime-secret", nil)
	if err != nil {
		t.Fatal(err)
	}
	client, ok := runtime.client.Client.(*http.Client)
	if !ok {
		t.Fatalf("default Runtime client type=%T, want *http.Client", runtime.client.Client)
	}
	if client.Timeout != 0 {
		t.Fatalf("default Runtime client timeout=%s, want operation-scoped deadline", client.Timeout)
	}
	if client.CheckRedirect == nil {
		t.Fatal("default Runtime client must disable HTTP redirects")
	}
	if err := client.CheckRedirect(nil, nil); !errors.Is(err, http.ErrUseLastResponse) {
		t.Fatalf("default Runtime client CheckRedirect err=%v, want http.ErrUseLastResponse", err)
	}
}

func TestNewHTTPRuntimeRejectsTokenWithControlCharsOrWhitespace(t *testing.T) {
	for _, token := range []string{"secret\r\nX-Injected: 1", "secret\n", " secret", "secret ", "secret\x00"} {
		if _, err := NewHTTPRuntime("https://runtime.example.test", token, nil); err == nil {
			t.Fatalf("NewHTTPRuntime accepted unsafe token %q", token)
		}
	}
}

func TestHTTPRuntimeImportAndApplyRejectInvalidInputsAndResponses(t *testing.T) {
	stateBytes := []byte{1, 2, 3, 4}
	digest := sha256.Sum256(stateBytes)
	hashHex := hex.EncodeToString(digest[:])

	client := &http.Client{Transport: roundTripFunc(func(request *http.Request) (*http.Response, error) {
		t.Fatalf("unexpected transport call for invalid input: %s", request.URL.Path)
		return nil, nil
	})}
	runtime, err := NewHTTPRuntime("https://runtime.example.test", "runtime-secret", client)
	if err != nil {
		t.Fatal(err)
	}

	for name, req := range map[string]document.ImportRequest{
		"invalid source kind": {OperationID: "op_1", SourceKind: "exe"},
		"blank with bytes":    {OperationID: "op_1", SourceKind: "blank", SourceBytes: []byte("data")},
		"unsorted assets":     {OperationID: "op_1", SourceKind: "markdown", AllowedAssetIDs: []string{"b", "a"}},
		"invalid asset id":    {OperationID: "op_1", SourceKind: "markdown", AllowedAssetIDs: []string{"../escape"}},
		"duplicate mapping": {OperationID: "op_1", SourceKind: "document_state", AssetMappings: []document.DuplicateAssetMapping{
			{SourceAssetID: "asset_1", TargetAssetID: "asset_2"},
			{SourceAssetID: "asset_1", TargetAssetID: "asset_3"},
		}},
	} {
		if _, err := runtime.Import(context.Background(), req); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("Import(%s) err=%v, want ErrInvalidState", name, err)
		}
	}

	for name, anchor := range map[string]*document.CommentAnchorChange{
		"invalid thread id":  {ThreadID: "../thread", QuotedText: "hello"},
		"blank quoted text":  {ThreadID: "thread_1", QuotedText: "   "},
		"invalid utf8 quote": {ThreadID: "thread_1", QuotedText: "\xff"},
	} {
		if _, err := runtime.Apply(context.Background(), document.ApplyRequest{
			DocumentID: "doc_1", OperationID: "op_1", ActorID: "actor_1", CommentAnchor: anchor,
		}); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("Apply(%s) err=%v, want ErrInvalidState", name, err)
		}
	}

	// Verify validateComputedState rejects non-canonical base64 and invalid references.
	for name, body := range map[string]string{
		"crlf in base64": `{"state_bytes":"AQID\r\nBA==","bytes_sha256":"` + hashHex +
			`","state_vector":"AA==","state_hash":"` + hashHex +
			`","state_hash_version":1,"complete_references":{"document_asset_ids":[],"document_thread_ids":[]},"warnings":[]}`,
		"unsorted asset ids": `{"state_bytes":"` + base64.StdEncoding.EncodeToString(stateBytes) + `","bytes_sha256":"` + hashHex +
			`","state_vector":"AA==","state_hash":"` + hashHex +
			`","state_hash_version":1,"complete_references":{"document_asset_ids":["b","a"],"document_thread_ids":[]},"warnings":[]}`,
		"traversal thread id": `{"state_bytes":"` + base64.StdEncoding.EncodeToString(stateBytes) + `","bytes_sha256":"` + hashHex +
			`","state_vector":"AA==","state_hash":"` + hashHex +
			`","state_hash_version":1,"complete_references":{"document_asset_ids":[],"document_thread_ids":["../x"]},"warnings":[]}`,
	} {
		respClient := &http.Client{Transport: roundTripFunc(func(request *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header), Request: request}, nil
		})}
		rt, _ := NewHTTPRuntime("https://runtime.example.test", "runtime-secret", respClient)
		if _, err := rt.Import(context.Background(), document.ImportRequest{OperationID: "op_1", SourceKind: "blank"}); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("Import invalid computed state (%s) err=%v, want ErrInvalidState", name, err)
		}
	}

	// Verify validateApplyResult rejects null reference slices.
	nullRefsClient := &http.Client{Transport: roundTripFunc(func(request *http.Request) (*http.Response, error) {
		body := `{"status":"applied","seq":1,"state_hash":"` + strings.Repeat("a", 64) + `","title":"T","complete_references":{"document_asset_ids":null,"document_thread_ids":[]}}`
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header), Request: request}, nil
	})}
	rt, _ := NewHTTPRuntime("https://runtime.example.test", "runtime-secret", nullRefsClient)
	if _, err := rt.Apply(context.Background(), document.ApplyRequest{
		DocumentID: "doc_1", OperationID: "op_1", ActorID: "actor_1",
		CommentAnchor: &document.CommentAnchorChange{ThreadID: "thread_1", QuotedText: "hi"},
	}); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("Apply null references err=%v, want ErrInvalidState", err)
	}
}

func TestNewHTTPRuntimeRejectsNonOriginURL(t *testing.T) {
	for _, baseURL := range []string{
		"runtime.example.test",
		"ftp://runtime.example.test",
		"https://runtime.example.test/internal",
		"https://runtime.example.test?target=other",
		"https://user:secret@runtime.example.test",
		"http://:8080",
	} {
		if _, err := NewHTTPRuntime(baseURL, "runtime-secret", nil); err == nil {
			t.Fatalf("NewHTTPRuntime accepted %q", baseURL)
		}
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (function roundTripFunc) RoundTrip(request *http.Request) (*http.Response, error) {
	return function(request)
}

func TestHTTPRuntimeApplyReportsUnavailableRuntimeAndTypedResults(t *testing.T) {
	semantic := document.ApplyRequest{
		DocumentID: "document_apply", OperationID: "operation_apply", ActorID: "actor_agent",
		Semantic: &document.SemanticChange{
			SchemaVersion: "blocknote-semantic-v1", CurrentTitle: "Title", AllowedAssetIDs: []string{},
			Operations: []byte(`[{"kind":"set_title","title":"After"}]`),
		},
	}
	offline := &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		return nil, errors.New("runtime offline")
	})}
	runtime, err := NewHTTPRuntime("https://runtime.example.test", "runtime-secret", offline)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runtime.Apply(context.Background(), semantic); !errors.Is(err, document.ErrRuntimeUnavailable) {
		t.Fatalf("Apply with the Runtime down error=%v, want ErrRuntimeUnavailable", err)
	}

	for name, test := range map[string]struct {
		status int
		body   string
		check  func(document.ApplyResult, error) bool
	}{
		"applied": {http.StatusOK,
			`{"status":"applied","seq":4,"state_hash":"` + strings.Repeat("a", 64) +
				`","title":"After","complete_references":{"document_asset_ids":[],"document_thread_ids":[]}}`,
			func(result document.ApplyResult, err error) bool {
				return err == nil && result.Applied && result.Seq == 4 && result.Title == "After"
			}},
		"conflicted": {http.StatusOK, `{"status":"conflicted","reason":"stale_head"}`,
			func(result document.ApplyResult, err error) bool {
				return err == nil && !result.Applied && result.ConflictReason == "stale_head"
			}},
		"missing Document": {http.StatusNotFound, `{"code":"not_found","message":"gone","retryable":false}`,
			func(_ document.ApplyResult, err error) bool { return errors.Is(err, document.ErrNotFound) }},
		"rejected change": {http.StatusUnprocessableEntity,
			`{"code":"validation_failed","message":"bad","retryable":false}`,
			func(_ document.ApplyResult, err error) bool { return errors.Is(err, document.ErrInvalidInput) }},
		"unavailable Runtime": {http.StatusServiceUnavailable,
			`{"code":"runtime_unavailable","message":"busy","retryable":true}`,
			func(_ document.ApplyResult, err error) bool {
				return errors.Is(err, document.ErrRuntimeUnavailable)
			}},
	} {
		t.Run(name, func(t *testing.T) {
			client := &http.Client{Transport: roundTripFunc(func(request *http.Request) (*http.Response, error) {
				if request.URL.Path != "/internal/v1/documents/document_apply/apply" {
					t.Fatalf("Apply path=%s", request.URL.Path)
				}
				return &http.Response{
					StatusCode: test.status, Body: io.NopCloser(strings.NewReader(test.body)),
					Header: make(http.Header), Request: request,
				}, nil
			})}
			runtime, err := NewHTTPRuntime("https://runtime.example.test", "runtime-secret", client)
			if err != nil {
				t.Fatal(err)
			}
			result, err := runtime.Apply(context.Background(), semantic)
			if !test.check(result, err) {
				t.Fatalf("Apply result=%+v error=%v", result, err)
			}
		})
	}
}

func TestNewHTTPRuntimeDisablesRedirectsForCustomClientAndBoundsApplyInputs(t *testing.T) {
	// 1. Custom http.Client must still block redirects so Bearer tokens are never forwarded.
	var redirectTargetHit atomic.Bool
	targetSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirectTargetHit.Store(true)
		w.WriteHeader(http.StatusOK)
	}))
	defer targetSrv.Close()
	redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, targetSrv.URL+"/steal", http.StatusTemporaryRedirect)
	}))
	defer redirectSrv.Close()

	rt, err := NewHTTPRuntime(redirectSrv.URL, "runtime-secret", &http.Client{Timeout: 2 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rt.Import(context.Background(), document.ImportRequest{
		OperationID: "op_redirect", SourceKind: "blank",
	}); !errors.Is(err, ErrRuntimeUnavailable) {
		t.Fatalf("Import on redirect err=%v, want ErrRuntimeUnavailable", err)
	}
	if redirectTargetHit.Load() {
		t.Fatal("custom http.Client followed redirect and contacted redirect target")
	}

	// 2. Apply rejects invalid semantic metadata and oversized/NUL comment anchor fields before RPC.
	noCallClient := &http.Client{Transport: roundTripFunc(func(request *http.Request) (*http.Response, error) {
		t.Fatalf("unexpected transport call for invalid apply input: %s", request.URL.Path)
		return nil, nil
	})}
	noCallRT, err := NewHTTPRuntime("https://runtime.example.test", "runtime-secret", noCallClient)
	if err != nil {
		t.Fatal(err)
	}
	for name, req := range map[string]document.ApplyRequest{
		"empty schema version": {
			DocumentID: "doc_1", OperationID: "op_1", ActorID: "actor_1",
			Semantic: &document.SemanticChange{
				SchemaVersion: "", CurrentTitle: "Valid", AllowedAssetIDs: []string{},
				Operations: []byte(`[{"kind":"set_title","title":"After"}]`),
			},
		},
		"invalid current title": {
			DocumentID: "doc_1", OperationID: "op_1", ActorID: "actor_1",
			Semantic: &document.SemanticChange{
				SchemaVersion: "blocknote-semantic-v1", CurrentTitle: strings.Repeat("a", 256), AllowedAssetIDs: []string{},
				Operations: []byte(`[{"kind":"set_title","title":"After"}]`),
			},
		},
		"nul byte in comment anchor": {
			DocumentID: "doc_1", OperationID: "op_1", ActorID: "actor_1",
			CommentAnchor: &document.CommentAnchorChange{ThreadID: "thread_1", QuotedText: "hello\x00world"},
		},
		"oversized comment anchor context": {
			DocumentID: "doc_1", OperationID: "op_1", ActorID: "actor_1",
			CommentAnchor: &document.CommentAnchorChange{
				ThreadID: "thread_1", QuotedText: "hello", ContextBefore: strings.Repeat("x", maxCommentAnchorContextRunes+1),
			},
		},
	} {
		if _, err := noCallRT.Apply(context.Background(), req); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("Apply(%s) err=%v, want ErrInvalidState", name, err)
		}
	}

	// 3. decodeRuntimeError sanitizes control characters and caps error message length.
	resp := &http.Response{
		StatusCode: http.StatusUnprocessableEntity,
		Body: io.NopCloser(strings.NewReader(
			`{"code":"validation_failed","message":"bad\r\nline ` + strings.Repeat("x", 1500) + `","retryable":false}`,
		)),
	}
	decoded := decodeRuntimeError(resp)
	if strings.ContainsAny(decoded.Message, "\r\n") || len([]rune(decoded.Message)) > 1024 {
		t.Fatalf("unsanitized runtime error message: len=%d msg=%q", len([]rune(decoded.Message)), decoded.Message)
	}
}
