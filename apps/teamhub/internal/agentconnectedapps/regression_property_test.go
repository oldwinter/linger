package agentconnectedapps

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"pgregory.net/rapid"
)

func propRandomCase(t *rapid.T, s, label string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i, r := range s {
		if r >= 'A' && r <= 'Z' {
			r += 'a' - 'A'
		}
		if r >= 'a' && r <= 'z' && rapid.Bool().Draw(t, fmt.Sprintf("%s_%d", label, i)) {
			r -= 'a' - 'A'
		}
		b.WriteRune(r)
	}
	return b.String()
}

// Regression commits: 20437f691
func TestPropertyVirtualNativeGrantPolicyPrecedence(t *testing.T) {
	t.Parallel()
	policyPool := []string{
		externalsource.WritePolicyAlwaysAsk,
		externalsource.WritePolicyAuto,
		externalsource.WritePolicyAlwaysAllow,
		" " + externalsource.WritePolicyAlwaysAsk + " ",
		" " + externalsource.WritePolicyAuto + " ",
		" " + externalsource.WritePolicyAlwaysAllow + " ",
		"",
		"   ",
		"unknown_policy",
		"ALWAYS_ALLOW",
	}

	rapid.Check(t, func(t *rapid.T) {
		// 1. virtualNativeEligibleForAgent accepts ONLY "anotherme" (case-insensitive, trimmed).
		var agentType string
		if rapid.Bool().Draw(t, "isAnotherMe") {
			padL := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(t, "padL")
			padR := rapid.SampledFrom([]string{"", " ", "\n"}).Draw(t, "padR")
			agentType = padL + propRandomCase(t, "anotherme", "am") + padR
		} else {
			agentType = rapid.SampledFrom([]string{
				"",
				"   ",
				"general",
				"General",
				"specialist",
				"owner",
				"anotherme2",
				"another_me",
				rapid.StringMatching(`[a-z]{1,12}`).Draw(t, "randType"),
			}).Draw(t, "nonAnotherMe")
		}
		wantEligible := strings.EqualFold(strings.TrimSpace(agentType), "anotherme")
		if got := virtualNativeEligibleForAgent(agentType); got != wantEligible {
			t.Fatalf("virtualNativeEligibleForAgent(%q) = %v, want %v", agentType, got, wantEligible)
		}

		// 2. strictestWritePolicy is permutation-invariant with precedence always_ask > auto > always_allow
		// and fail-closed default WritePolicyAlwaysAsk.
		policies := rapid.SliceOfN(rapid.SampledFrom(policyPool), 0, 10).Draw(t, "policies")
		gotStrict := strictestWritePolicy(policies)

		hasAsk := false
		hasAuto := false
		hasAllow := false
		for _, p := range policies {
			switch strings.TrimSpace(p) {
			case externalsource.WritePolicyAlwaysAsk:
				hasAsk = true
			case externalsource.WritePolicyAuto:
				hasAuto = true
			case externalsource.WritePolicyAlwaysAllow:
				hasAllow = true
			}
		}
		wantStrict := externalsource.WritePolicyAlwaysAsk
		switch {
		case hasAsk:
			wantStrict = externalsource.WritePolicyAlwaysAsk
		case hasAuto:
			wantStrict = externalsource.WritePolicyAuto
		case hasAllow:
			wantStrict = externalsource.WritePolicyAlwaysAllow
		}
		if gotStrict != wantStrict {
			t.Fatalf("strictestWritePolicy(%v) = %q, want %q", policies, gotStrict, wantStrict)
		}

		// Check permutation invariance via Fisher-Yates shuffle driven by rapid.
		perm := slices.Clone(policies)
		for i := len(perm) - 1; i > 0; i-- {
			j := rapid.IntRange(0, i).Draw(t, fmt.Sprintf("swap_%d", i))
			perm[i], perm[j] = perm[j], perm[i]
		}
		if permStrict := strictestWritePolicy(perm); permStrict != gotStrict {
			t.Fatalf("strictestWritePolicy not permutation-invariant: orig=%q perm=%q", gotStrict, permStrict)
		}

		// 3. resolveVirtualNativeGrantPolicy enforces agentType eligibility, revocation, and strictest active policy.
		state := virtualAppGrantState{
			HasActiveGrant:      rapid.Bool().Draw(t, "hasActive"),
			HasRevokedGrant:     rapid.Bool().Draw(t, "hasRevoked"),
			ActiveWritePolicies: policies,
		}
		allowed, resolvedPolicy := resolveVirtualNativeGrantPolicy(agentType, state)
		switch {
		case !wantEligible:
			if allowed || resolvedPolicy != "" {
				t.Fatalf("non-AnotherMe (%q) must be denied, got (%v, %q)", agentType, allowed, resolvedPolicy)
			}
		case state.HasActiveGrant:
			if !allowed || resolvedPolicy != wantStrict {
				t.Fatalf("active grant for AnotherMe: got (%v, %q), want (true, %q)", allowed, resolvedPolicy, wantStrict)
			}
		case state.HasRevokedGrant:
			if allowed || resolvedPolicy != "" {
				t.Fatalf("revoked grant without active grant must deny fallback: got (%v, %q)", allowed, resolvedPolicy)
			}
		default:
			if !allowed || resolvedPolicy != externalsource.WritePolicyAlwaysAsk {
				t.Fatalf("default AnotherMe fallback must use WritePolicyAlwaysAsk: got (%v, %q)", allowed, resolvedPolicy)
			}
		}
	})
}

type propDirectGoogleResolver struct {
	target directgoogle.ComputerTarget
}

func (r propDirectGoogleResolver) ResolveOnlineComputer(context.Context, string, string, string) (directgoogle.ComputerTarget, error) {
	return r.target, nil
}

type propDirectGoogleTransport struct {
	calls atomic.Int32
}

func (tr *propDirectGoogleTransport) Execute(_ context.Context, req directgoogle.RPCRequest) (directgoogle.RPCResponse, error) {
	tr.calls.Add(1)
	return directgoogle.RPCResponse{
		Action: req.Action,
		Result: map[string]any{"ok": true, "action": req.Action},
	}, nil
}

// Regression commits: ecfa39026
func TestPropertyDirectGoogleWritePolicyFailClosed(t *testing.T) {
	t.Parallel()

	// Build a configured in-memory Direct Google service + RPC bridge once.
	repo := directgoogle.NewMemoryRepository()
	repo.GrantMember("tenant_prop", "acct_prop")
	box, err := secretbox.New(base64.StdEncoding.EncodeToString([]byte("0123456789abcdef0123456789abcdef")))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}
	dgSvc := directgoogle.NewWithRepository(repo, box, nil, slog.New(slog.DiscardHandler))
	statusConnected := httpapi.GoogleDirectOAuthStatusConnected
	if _, err := dgSvc.SaveConfig(t.Context(), "tenant_prop", "acct_prop", httpapi.GoogleDirectOAuthConfigPutRequest{
		ClientId: "client-prop-1.apps.googleusercontent.com",
		Scopes: []httpapi.GoogleDirectOAuthScope{
			httpapi.GoogleDirectOAuthScopeGmailReadonly,
			httpapi.GoogleDirectOAuthScopeGmailCompose,
		},
		Status: &statusConnected,
	}); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}
	transport := &propDirectGoogleTransport{}
	bridge := directgoogle.NewRPCBridge(
		dgSvc,
		propDirectGoogleResolver{target: directgoogle.ComputerTarget{
			TenantID:     "tenant_prop",
			OwnerActorID: "actor_owner",
			ComputerID:   "comp_1",
		}},
		transport,
		slog.New(slog.DiscardHandler),
	)
	dgSvc.SetRPCBridge(bridge)

	gmailDesc, ok := directGoogleAppByKey("gmail")
	if !ok {
		t.Fatal("missing gmail directGoogleAppDescriptor")
	}
	tk := &directGoogleToolkit{
		service:   dgSvc,
		logger:    slog.New(slog.DiscardHandler),
		tenantID:  "tenant_prop",
		accountID: "acct_prop",
		desc:      gmailDesc,
		active:    true,
	}

	rapid.Check(t, func(t *rapid.T) {
		// 1. virtualDirectGoogleConnection ALWAYS sets WritePolicyAlwaysAsk for any descriptor/actor/email.
		desc := rapid.SampledFrom(directGoogleApps).Draw(t, "desc")
		actorID := "actor_" + rapid.StringMatching(`[a-z0-9]{2,10}`).Draw(t, "actorID")
		accountID := "acct_" + rapid.StringMatching(`[a-z0-9]{2,10}`).Draw(t, "accountID")
		email := rapid.StringMatching(`[a-z]{2,8}`).Draw(t, "emailUser") + "@example.test"

		conn := virtualDirectGoogleConnection(desc, actorID, accountID, email)
		if conn.WritePolicy != externalsource.WritePolicyAlwaysAsk {
			t.Fatalf("virtualDirectGoogleConnection(%s) WritePolicy=%q, want %q", desc.appKey, conn.WritePolicy, externalsource.WritePolicyAlwaysAsk)
		}
		if conn.ID != desc.virtualConnID || conn.AppKey != desc.appKey || conn.ToolkitSlug != desc.toolkitSlug {
			t.Fatalf("virtualDirectGoogleConnection metadata mismatch: %+v", conn)
		}

		// 2. directGoogleToolkit.ExecuteTool fails closed to WritePolicyAlwaysAsk when context policy is absent/empty,
		// and forwards explicit non-empty routeWritePolicy(ctx).
		draftSlug := rapid.SampledFrom([]string{"GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_UPDATE_DRAFT"}).Draw(t, "draftSlug")
		policyMode := rapid.IntRange(0, 4).Draw(t, "policyMode")
		ctx := context.Background()
		wantExecute := false
		switch policyMode {
		case 0:
			// No write policy in ctx -> must fail closed (hold -> ErrInvalid).
		case 1:
			ctx = withRouteWritePolicy(ctx, "")
		case 2:
			ctx = withRouteWritePolicy(ctx, "   \t ")
		case 3:
			ctx = withRouteWritePolicy(ctx, externalsource.WritePolicyAlwaysAsk)
		case 4:
			explicit := rapid.SampledFrom([]string{externalsource.WritePolicyAuto, externalsource.WritePolicyAlwaysAllow}).Draw(t, "explicitPolicy")
			ctx = withRouteWritePolicy(ctx, explicit)
			wantExecute = true
		}

		beforeCalls := transport.calls.Load()
		exec, execErr := tk.ExecuteTool(ctx, DirectGoogleGmailConnectionID, draftSlug, gmailDesc.defaultVersion, map[string]any{
			"draft_id": "d_1",
			"subject":  "Hello",
			"body":     "Draft content",
		})
		afterCalls := transport.calls.Load()

		if wantExecute {
			if execErr != nil || !exec.Successful {
				t.Fatalf("ExecuteTool(%s, mode=%d) failed: exec=%+v err=%v", draftSlug, policyMode, exec, execErr)
			}
			if afterCalls != beforeCalls+1 {
				t.Fatalf("expected 1 RPC call, got %d", afterCalls-beforeCalls)
			}
		} else {
			if !errors.Is(execErr, externalsource.ErrInvalid) {
				t.Fatalf("ExecuteTool(%s, mode=%d) err=%v, want externalsource.ErrInvalid (held)", draftSlug, policyMode, execErr)
			}
			if afterCalls != beforeCalls {
				t.Fatalf("held draft call dispatched %d RPCs, want 0", afterCalls-beforeCalls)
			}
		}

		// 3. Strict confirmation tools NEVER bypass hold even under WritePolicyAlwaysAllow.
		strictSlug := rapid.SampledFrom([]string{"GMAIL_SEND_EMAIL", "GMAIL_SEND_DRAFT", "GMAIL_REPLY_TO_THREAD"}).Draw(t, "strictSlug")
		allowCtx := withRouteWritePolicy(context.Background(), externalsource.WritePolicyAlwaysAllow)
		beforeStrict := transport.calls.Load()
		if _, err := tk.ExecuteTool(allowCtx, DirectGoogleGmailConnectionID, strictSlug, gmailDesc.defaultVersion, map[string]any{"draft_id": "d_1"}); !errors.Is(err, externalsource.ErrInvalid) {
			t.Fatalf("strict tool %s under always_allow err=%v, want externalsource.ErrInvalid", strictSlug, err)
		}
		if transport.calls.Load() != beforeStrict {
			t.Fatalf("strict tool %s dispatched an unconfirmed RPC", strictSlug)
		}
	})
}

// Regression commits: f5e41fbde
func TestPropertyUploadURLSSRFValidation(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		// 1. Unsafe / SSRF URLs must ALWAYS be rejected.
		var bad string
		switch rapid.IntRange(0, 10).Draw(t, "badKind") {
		case 0:
			// Non-HTTPS scheme.
			scheme := rapid.SampledFrom([]string{"http", "ftp", "file", "gopher", "javascript", "data"}).Draw(t, "scheme")
			bad = scheme + "://s3.amazonaws.com/bucket/object"
		case 1:
			// Loopback IPv4/IPv6/localhost.
			host := rapid.SampledFrom([]string{
				fmt.Sprintf("127.%d.%d.%d", rapid.IntRange(0, 255).Draw(t, "lb1"), rapid.IntRange(0, 255).Draw(t, "lb2"), rapid.IntRange(0, 255).Draw(t, "lb3")),
				"[::1]",
				"localhost",
				"sub.localhost",
				"[::ffff:127.0.0.1]",
			}).Draw(t, "lbHost")
			bad = "https://" + host + "/upload"
		case 2:
			// RFC1918 10.0.0.0/8.
			bad = fmt.Sprintf("https://10.%d.%d.%d/upload",
				rapid.IntRange(0, 255).Draw(t, "p10a"),
				rapid.IntRange(0, 255).Draw(t, "p10b"),
				rapid.IntRange(0, 255).Draw(t, "p10c"))
		case 3:
			// RFC1918 172.16.0.0/12.
			bad = fmt.Sprintf("https://172.%d.%d.%d/upload",
				rapid.IntRange(16, 31).Draw(t, "p172a"),
				rapid.IntRange(0, 255).Draw(t, "p172b"),
				rapid.IntRange(0, 255).Draw(t, "p172c"))
		case 4:
			// RFC1918 192.168.0.0/16.
			bad = fmt.Sprintf("https://192.168.%d.%d/upload",
				rapid.IntRange(0, 255).Draw(t, "p192a"),
				rapid.IntRange(0, 255).Draw(t, "p192b"))
		case 5:
			// Link-local / Cloud metadata 169.254.0.0/16 & fe80::/10.
			host := rapid.SampledFrom([]string{
				fmt.Sprintf("169.254.%d.%d", rapid.IntRange(0, 255).Draw(t, "ll1"), rapid.IntRange(0, 255).Draw(t, "ll2")),
				"169.254.169.254",
				"[fe80::1]",
				"[::ffff:169.254.169.254]",
			}).Draw(t, "llHost")
			bad = "https://" + host + "/latest/meta-data/"
		case 6:
			// CGNAT 100.64.0.0/10.
			bad = fmt.Sprintf("https://100.%d.%d.%d/upload",
				rapid.IntRange(64, 127).Draw(t, "cg1"),
				rapid.IntRange(0, 255).Draw(t, "cg2"),
				rapid.IntRange(0, 255).Draw(t, "cg3"))
		case 7:
			// Internal / reserved domains & single-label hosts.
			host := rapid.SampledFrom([]string{
				"metadata.google.internal",
				"service.internal",
				"printer.local",
				"db.corp.lan",
				"intranet",
				"redis",
			}).Draw(t, "intHost")
			bad = "https://" + host + "/upload"
		case 8:
			// Embedded credentials.
			bad = "https://" + rapid.StringMatching(`[a-z]{2,8}`).Draw(t, "u") + ":secret@s3.amazonaws.com/bucket/key"
		case 9:
			// Fragment or authority backslash confusion.
			bad = rapid.SampledFrom([]string{
				"https://s3.amazonaws.com/bucket/key#frag",
				`https://127.0.0.1\@s3.amazonaws.com/bucket/key`,
				"https://0.0.0.0/upload",
				"https://[::]/upload",
			}).Draw(t, "miscBad")
		default:
			// Control characters or whitespace.
			ctrl := rapid.SampledFrom([]string{"\r", "\n", "\x00", "\t", " "}).Draw(t, "ctrl")
			bad = "https://s3.amazonaws.com/bucket" + ctrl + "/key"
		}
		if got, err := validateFileUploadTargetURL(bad); err == nil {
			t.Fatalf("validateFileUploadTargetURL accepted unsafe URL %q -> %q", bad, got)
		}

		// 2. Valid credential-free public HTTPS URLs must be accepted.
		sub := rapid.StringMatching(`[a-z][a-z0-9-]{1,10}[a-z0-9]`).Draw(t, "sub")
		dom := rapid.StringMatching(`[a-z][a-z0-9]{1,10}`).Draw(t, "dom")
		tld := rapid.SampledFrom([]string{"com", "net", "org", "io", "dev"}).Draw(t, "tld")
		pathSeg := rapid.StringMatching(`[a-zA-Z0-9._-]{1,20}`).Draw(t, "pathSeg")
		queryVal := rapid.StringMatching(`[a-zA-Z0-9]{4,16}`).Draw(t, "queryVal")
		good := fmt.Sprintf("https://%s.%s.%s/uploads/%s?sig=%s", sub, dom, tld, pathSeg, queryVal)
		validated, err := validateFileUploadTargetURL(good)
		if err != nil {
			t.Fatalf("validateFileUploadTargetURL rejected valid public HTTPS URL %q: %v", good, err)
		}
		parsed, parseErr := url.Parse(validated)
		if parseErr != nil || parsed.Scheme != "https" || parsed.User != nil {
			t.Fatalf("validated URL unexpected: %q (err=%v)", validated, parseErr)
		}
	})
}

// Regression commits: f5e41fbde
func TestPropertyDirectMailDraftPolicyAndConstantTimeDigest(t *testing.T) {
	t.Parallel()

	t.Run("can_directly_save_mail_draft_policy", func(t *testing.T) {
		policies := []string{
			externalsource.WritePolicyAlwaysAsk,
			externalsource.WritePolicyAuto,
			externalsource.WritePolicyAlwaysAllow,
			"",
			"custom",
		}
		rapid.Check(t, func(t *rapid.T) {
			conn := externalsource.AgentToolConnection{
				ID:          "conn_" + rapid.StringMatching(`[a-z0-9]{3,10}`).Draw(t, "connID"),
				AppKey:      rapid.SampledFrom([]string{"gmail", "outlook", "feishu_mail"}).Draw(t, "appKey"),
				WritePolicy: rapid.SampledFrom(policies).Draw(t, "writePolicy"),
			}
			attr := ExternalAttribution{
				ExternalNonOwner: rapid.Bool().Draw(t, "externalNonOwner"),
				AskerDisplayName: rapid.StringMatching(`[A-Za-z0-9 ]{0,16}`).Draw(t, "asker"),
				AgentDisplayName: rapid.StringMatching(`[A-Za-z0-9 ]{0,16}`).Draw(t, "agent"),
			}

			err := canDirectlySaveMailDraft(conn, attr)
			wantForbidden := attr.ExternalNonOwner || conn.WritePolicy == externalsource.WritePolicyAlwaysAsk
			if wantForbidden {
				if !errors.Is(err, agentauth.ErrForbidden) {
					t.Fatalf("canDirectlySaveMailDraft(policy=%q, extNonOwner=%v) = %v, want agentauth.ErrForbidden",
						conn.WritePolicy, attr.ExternalNonOwner, err)
				}
			} else if err != nil {
				t.Fatalf("canDirectlySaveMailDraft(policy=%q, extNonOwner=%v) unexpected err=%v",
					conn.WritePolicy, attr.ExternalNonOwner, err)
			}
		})
	})

	t.Run("digests_equal_reflexive_symmetric_and_exact", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			a := rapid.String().Draw(t, "a")
			b := rapid.String().Draw(t, "b")

			if !digestsEqual(a, a) {
				t.Fatalf("digestsEqual(%q, %q) = false, want true (reflexivity)", a, a)
			}
			if digestsEqual(a, b) != digestsEqual(b, a) {
				t.Fatalf("digestsEqual not symmetric for %q and %q", a, b)
			}
			if digestsEqual(a, b) != (a == b) {
				t.Fatalf("digestsEqual(%q, %q) = %v, want %v", a, b, digestsEqual(a, b), a == b)
			}

			// Single-byte mutation on an actual sha256 digest must fail digestsEqual.
			d := digestOf(map[string]any{"k": a})
			if !digestsEqual(d, d) {
				t.Fatalf("digestsEqual failed on identical digestOf output %q", d)
			}
			idx := rapid.IntRange(0, len(d)-1).Draw(t, "mutIdx")
			mutBytes := []byte(d)
			if mutBytes[idx] == '0' {
				mutBytes[idx] = '1'
			} else {
				mutBytes[idx] = '0'
			}
			if digestsEqual(d, string(mutBytes)) {
				t.Fatalf("digestsEqual matched single-byte mutated digest %q vs %q", d, string(mutBytes))
			}
		})
	})
}

type propAttributionResolver struct {
	called    atomic.Bool
	gotTenant string
	gotAgent  string
	gotRoom   string
	gotTask   string
	result    ExternalAttribution
	err       error
}

func (r *propAttributionResolver) ResolveExternalAttribution(_ context.Context, tenantID, agentActorID, roomID, taskID string) (ExternalAttribution, error) {
	r.called.Store(true)
	r.gotTenant = tenantID
	r.gotAgent = agentActorID
	r.gotRoom = roomID
	r.gotTask = taskID
	return r.result, r.err
}

func (r *propAttributionResolver) ApplyToolWatermark(_ string, arguments map[string]any, _, _ string) map[string]any {
	return arguments
}

// Regression commits: 1ca578d95
func TestPropertyConnectedAppsImmutableTaintAttribution(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		tenantID := "t_" + rapid.StringMatching(`[a-z0-9]{2,10}`).Draw(t, "tenantID")
		agentActorID := "a_" + rapid.StringMatching(`[a-z0-9]{2,10}`).Draw(t, "agentActorID")
		roomID := "r_" + rapid.StringMatching(`[a-z0-9]{2,10}`).Draw(t, "roomID")
		taskID := rapid.StringMatching(`[a-z0-9_]{0,10}`).Draw(t, "taskID")
		askerName := rapid.StringMatching(`[A-Za-z0-9 ]{0,20}`).Draw(t, "askerName")
		agentName := rapid.StringMatching(`[A-Za-z0-9 ]{0,20}`).Draw(t, "agentName")
		tokenTainted := rapid.Bool().Draw(t, "tokenTainted")

		resolverMode := rapid.IntRange(0, 3).Draw(t, "resolverMode") // 0=nil, 1=untainted, 2=tainted, 3=error
		resolverErr := errors.New("resolver_db_down")
		var resolver *propAttributionResolver
		svc := &Service{logger: slog.New(slog.DiscardHandler)}
		if resolverMode != 0 {
			resolver = &propAttributionResolver{}
			switch resolverMode {
			case 1:
				resolver.result = ExternalAttribution{ExternalNonOwner: false}
			case 2:
				resolver.result = ExternalAttribution{
					ExternalNonOwner: true,
					AskerDisplayName: "LiveAsker",
					AgentDisplayName: "LiveAgent",
				}
			case 3:
				resolver.err = resolverErr
			}
			svc.SetExternalAttributionResolver(resolver)
		}

		auth := agentauth.Authorization{
			Principal: &agentcredential.Principal{
				TenantID:     tenantID,
				AgentActorID: agentActorID,
			},
			RoomID:            roomID,
			ParticipantTaskID: taskID,
			ExternalAttribution: agentauth.ExternalAttribution{
				ExternalNonOwner: tokenTainted,
				AskerDisplayName: askerName,
				AgentDisplayName: agentName,
			},
		}

		got, err := svc.resolveExecutionAttribution(context.Background(), auth)

		if tokenTainted {
			if err != nil {
				t.Fatalf("immutable tainted token returned error %v, want nil", err)
			}
			want := ExternalAttribution{
				ExternalNonOwner: true,
				AskerDisplayName: askerName,
				AgentDisplayName: agentName,
			}
			if got != want {
				t.Fatalf("immutable tainted attribution = %+v, want %+v", got, want)
			}
			if resolver != nil && resolver.called.Load() {
				t.Fatal("immutable ExternalNonOwner taint must never consult mutable externalAttribution resolver")
			}
			return
		}

		// When token is NOT tainted:
		switch resolverMode {
		case 0:
			if err != nil || got != (ExternalAttribution{}) {
				t.Fatalf("nil resolver: got (%+v, %v), want zero value and nil err", got, err)
			}
		case 1, 2:
			if err != nil || !resolver.called.Load() {
				t.Fatalf("delegation failed: called=%v err=%v", resolver.called.Load(), err)
			}
			if resolver.gotTenant != tenantID || resolver.gotAgent != agentActorID || resolver.gotRoom != roomID || resolver.gotTask != taskID {
				t.Fatalf("resolver received wrong coordinates: (%q,%q,%q,%q)", resolver.gotTenant, resolver.gotAgent, resolver.gotRoom, resolver.gotTask)
			}
			if got != resolver.result {
				t.Fatalf("resolved attribution = %+v, want %+v", got, resolver.result)
			}
		case 3:
			if !resolver.called.Load() {
				t.Fatal("resolver was not called for untainted token")
			}
			var appErr *Error
			if !errors.As(err, &appErr) || appErr.Code != "provider_unavailable" || !errors.Is(err, resolverErr) {
				t.Fatalf("resolver error not wrapped as provider_unavailable: err=%v", err)
			}
		}
	})
}

// Regression commits: dfd232a14
func TestPropertyConnectedAppsSearchInputValidation(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		var query string
		switch rapid.IntRange(0, 4).Draw(t, "queryKind") {
		case 0:
			query = rapid.SampledFrom([]string{"", "   ", "\t\n"}).Draw(t, "blankQ")
		case 1:
			// Valid 1..200 runes (including multi-byte Unicode).
			n := rapid.IntRange(1, 200).Draw(t, "qLen")
			ch := rapid.SampledFrom([]string{"a", "\u00e9", "\u4e2d", "\U0001f680"}).Draw(t, "qCh")
			pad := rapid.SampledFrom([]string{"", "  ", "\t"}).Draw(t, "qPad")
			query = pad + strings.Repeat(ch, n) + pad
		case 2:
			// Oversized >200 runes.
			n := rapid.IntRange(201, 250).Draw(t, "qOver")
			ch := rapid.SampledFrom([]string{"a", "\u4e2d"}).Draw(t, "qOverCh")
			query = strings.Repeat(ch, n)
		case 3:
			query = rapid.StringMatching(`[A-Za-z0-9 _.-]{1,40}`).Draw(t, "qWord")
		default:
			query = rapid.String().Draw(t, "qAny")
		}

		var limit int
		switch rapid.IntRange(0, 3).Draw(t, "limitKind") {
		case 0:
			limit = 0
		case 1:
			limit = rapid.IntRange(1, maxSearchLimit).Draw(t, "limValid")
		case 2:
			limit = rapid.IntRange(-50, -1).Draw(t, "limNeg")
		default:
			limit = rapid.IntRange(maxSearchLimit+1, maxSearchLimit+100).Draw(t, "limOver")
		}

		var connID string
		switch rapid.IntRange(0, 3).Draw(t, "connKind") {
		case 0:
			connID = rapid.SampledFrom([]string{"", "  "}).Draw(t, "emptyConn")
		case 1:
			connID = " " + rapid.StringMatching(`[A-Za-z0-9][A-Za-z0-9_-]{0,30}`).Draw(t, "validConn") + " "
		case 2:
			connID = rapid.SampledFrom([]string{"-leading", "_leading", "has space", "bad/slash", "bad:colon", strings.Repeat("a", 129)}).Draw(t, "badConn")
		default:
			connID = rapid.StringMatching(`.{0,20}`).Draw(t, "anyConn")
		}

		var appKey string
		switch rapid.IntRange(0, 3).Draw(t, "appKind") {
		case 0:
			appKey = rapid.SampledFrom([]string{"", "  "}).Draw(t, "emptyApp")
		case 1:
			appKey = " " + rapid.StringMatching(`[a-z0-9][a-z0-9_-]{0,24}`).Draw(t, "validApp") + " "
		case 2:
			appKey = rapid.SampledFrom([]string{"Gmail", "-gmail", "_gmail", "bad/app", "bad.app", strings.Repeat("a", 121)}).Draw(t, "badApp")
		default:
			appKey = rapid.StringMatching(`.{0,20}`).Draw(t, "anyApp")
		}

		input := SearchInput{
			Query:        query,
			ConnectionID: connID,
			AppKey:       appKey,
			Limit:        limit,
		}

		trimmedQ := strings.TrimSpace(query)
		trimmedConn := strings.TrimSpace(connID)
		trimmedApp := strings.TrimSpace(appKey)
		effLimit := limit
		if effLimit == 0 {
			effLimit = 20
		}
		wantValid := trimmedQ != "" &&
			utf8.RuneCountInString(trimmedQ) <= 200 &&
			effLimit >= 1 && effLimit <= maxSearchLimit &&
			(trimmedConn == "" || connectionIDPattern.MatchString(trimmedConn)) &&
			(trimmedApp == "" || composio.ValidAppKey(trimmedApp))

		err := ValidateSearchInput(input)
		if wantValid {
			if err != nil {
				t.Fatalf("ValidateSearchInput(%+v) = %v, want nil", input, err)
			}
		} else {
			if !errors.Is(err, ErrInvalid) {
				t.Fatalf("ValidateSearchInput(%+v) = %v, want ErrInvalid", input, err)
			}
		}
	})
}
