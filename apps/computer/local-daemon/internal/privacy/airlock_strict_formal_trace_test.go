//go:build formal_trace

package privacy

import (
	"fmt"
	"math/rand/v2"
	"os"
	"testing"
	"time"
)

func TestPrivacyAirlockStrictFormalTrace(t *testing.T) {
	outDir := os.Getenv("PRIVACY_AIRLOCK_FORMAL_TRACE_DIR")
	if outDir == "" {
		outDir = t.TempDir()
	}
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", outDir, err)
	}

	curated := []struct {
		name string
		fn   func(*testing.T) []airlockTraceStep
	}{
		{"01_readonly_passthrough_clean", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "readonly"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "readonly", useHandler: true})
			h.record("Quiescent")
			return h.steps
		}},
		{"02_boundary_reject_upgrade_and_declared_trailer", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "boundary_transport", defectVariant: "upgrade"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "boundary_transport", defectVariant: "declared_trailer", useHandler: true})
			h.runRequest(airlockReqPlan{session: "s2", kind: "readonly", defect: "boundary_transport", defectVariant: "readonly_body"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "readonly", defect: "boundary_transport", defectVariant: "readonly_encoding"})
			return h.steps
		}},
		{"03_boundary_reject_method_and_meta_vectors", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "boundary_transport", defectVariant: "method_not_allowed"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "readonly", defect: "boundary_meta", defectVariant: "sensitive_path"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "readonly", defect: "boundary_meta", defectVariant: "query_depth"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "readonly", defect: "boundary_meta", defectVariant: "query_dup_base64"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "readonly", defect: "boundary_meta", defectVariant: "readonly_dup_ct"})
			return h.steps
		}},
		{"04_boundary_reject_sensitive_header_and_query", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "boundary_meta", defectVariant: "sensitive_header"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", defect: "boundary_meta", defectVariant: "sensitive_query", useHandler: true})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "boundary_meta", defectVariant: "origin_secret"})
			return h.steps
		}},
		{"05_unsupported_protocol_gemini_fail_closed", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "unsupported_proto"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "unsupported_proto", useHandler: true})
			return h.steps
		}},
		{"06_framing_reject_encoding_ct_oversized_malformed", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "framing_reject", defectVariant: "content_encoding"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "framing_reject", defectVariant: "dup_content_type"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", defect: "framing_reject", defectVariant: "disallowed_ct_param"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", defect: "framing_reject", defectVariant: "oversized"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "framing_reject", defectVariant: "malformed_json"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", defect: "framing_reject", defectVariant: "nil_body", useHandler: true})
			return h.steps
		}},
		{"07_post_drain_undeclared_chunked_and_h2_trailers", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "post_drain_trailer", defectVariant: "chunked_trailer"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", defect: "post_drain_trailer", defectVariant: "inbound_h2_trailer"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "post_drain_trailer", useHandler: true})
			return h.steps
		}},
		{"08_clean_inference_json_all_protocols", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolOpenAIChat, upstreamMode: "json_clean"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolOpenAIResponses, upstreamMode: "json_clean"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", protocol: ProtocolAnthropicMessages, upstreamMode: "json_clean", useHandler: true})
			return h.steps
		}},
		{"09_medium_secret_pseudonymize_and_self_rehydrate", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", protocol: ProtocolOpenAIChat, upstreamMode: "json_echo_self"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", secret: "mutable_med", protocol: ProtocolAnthropicMessages, upstreamMode: "json_echo_self", useHandler: true})
			return h.steps
		}},
		{"10_high_risk_secret_blocked_strict_default_and_fallback", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_high", spoofHeaders: true})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_high", decisionChoice: DecisionAbort})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", secret: "mutable_high", decisionChoice: DecisionFallbackLocal, useHandler: true})
			return h.steps
		}},
		{"11_high_risk_owner_override_masks_and_rehydrates", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:        "s1",
				kind:           "inference",
				secret:         "mutable_high",
				protocol:       ProtocolOpenAIResponses,
				decisionChoice: DecisionPseudonymizeAndSend,
				upstreamMode:   "json_echo_self",
			})
			return h.steps
		}},
		{"12_org_disallow_cloud_override_blocks_high_risk", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, true)
			h.runRequest(airlockReqPlan{
				session:        "s1",
				kind:           "inference",
				secret:         "mutable_high",
				decisionChoice: DecisionPseudonymizeAndSend,
			})
			h.runRequest(airlockReqPlan{
				session:        "s2",
				kind:           "inference",
				secret:         "mutable_high",
				decisionChoice: DecisionPseudonymizeAndSend,
				useHandler:     true,
			})
			return h.steps
		}},
		{"13_unrewritable_base64_email_blocked_fail_closed", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "unrewritable"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", secret: "unrewritable", decisionChoice: DecisionPseudonymizeAndSend, useHandler: true})
			return h.steps
		}},
		{"14_strict_reject_opaque_multimodal_variants", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", opaque: "opaque_payload", opaqueVariant: "image"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", opaque: "opaque_payload", opaqueVariant: "binary_pdf"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", opaque: "opaque_payload", opaqueVariant: "image_gen_result"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", opaque: "opaque_payload", opaqueVariant: "nested_depth"})
			return h.steps
		}},
		{"15_medium_secret_plus_opaque_payload_rejects_after_mask", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			// Verifies exact real-code ordering (airlock_proxy.go:496-508): pseudonymize runs, then Strict opaque check rejects with 0 upstream dispatch.
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", opaque: "opaque_payload", opaqueVariant: "image"})
			return h.steps
		}},
		{"16_cross_session_vault_isolation_and_spoofed_headers", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", upstreamMode: "json_clean"})
			// s2 sends spoofed X-Linger-Privacy-Session: s1 and receives {{EMAIL_1}} -> MUST remain opaque!
			h.runRequest(airlockReqPlan{
				session:         "s2",
				kind:            "inference",
				spoofHeaders:    true,
				upstreamMode:    "json_echo_forged",
				echoPlaceholder: "{{EMAIL_1}}",
			})
			// Now s2 mints its own {{EMAIL_1}} -> MUST restore ONLY s2's secret, never s1's!
			h.runRequest(airlockReqPlan{
				session:         "s2",
				kind:            "inference",
				secret:          "mutable_med",
				spoofHeaders:    true,
				upstreamMode:    "json_echo_self",
				echoPlaceholder: "{{EMAIL_1}}",
			})
			return h.steps
		}},
		{"17_forged_unknown_placeholder_stays_opaque", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", upstreamMode: "json_echo_forged", echoPlaceholder: "{{EMAIL_99}}"})
			return h.steps
		}},
		{"18_inflight_vault_purge_blocks_rehydration", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				upstreamMode: "json_echo_self",
				inFlightHook: func(h *airlockTraceHarness) { h.vaultPurge("s1") },
			})
			return h.steps
		}},
		{"19_inflight_vault_expire_blocks_rehydration_then_sweep", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				upstreamMode: "json_echo_self",
				inFlightHook: func(h *airlockTraceHarness) { h.vaultExpire("s1", "secret") },
			})
			h.vaultSweep()
			return h.steps
		}},
		{"20_opaque_token_capture_self_echo_and_cross_session_reject", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			// Turn 1: s1 captures upstream 2xx Anthropic redacted_thinking token.
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolAnthropicMessages, upstreamMode: "json_clean", captureToken: true})
			// Turn 2: s1 echoes its own captured token -> allowed!
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolAnthropicMessages, opaque: "tok_self", upstreamMode: "json_clean"})
			// Turn 3: s2 tries to echo s1's token (with spoofed session header) -> 403 rejected!
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", protocol: ProtocolAnthropicMessages, opaque: "tok_other", spoofHeaders: true})
			return h.steps
		}},
		{"21_opaque_token_purged_then_echo_rejected", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolOpenAIResponses, upstreamMode: "json_clean", captureToken: true})
			h.vaultPurge("s1")
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolOpenAIResponses, opaque: "tok_self"})
			return h.steps
		}},
		{"22_opaque_token_expired_then_echo_rejected_lazy_evict", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolOpenAIChat, upstreamMode: "json_clean", captureToken: true})
			h.vaultExpire("s1", "opaque")
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolOpenAIChat, opaque: "tok_self"})
			return h.steps
		}},
		{"23_opaque_token_and_secret_both_expire_together", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", upstreamMode: "json_clean", captureToken: true})
			h.vaultExpire("s1", "both")
			h.vaultSweep()
			return h.steps
		}},
		{"24_upstream_error_500_never_captures_opaque_token", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", upstreamMode: "error"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", opaque: "tok_self"})
			return h.steps
		}},
		{"25_upstream_json_oversized_streams_raw_no_capture_no_rehydrate", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", upstreamMode: "json_oversized"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", opaque: "tok_self"})
			return h.steps
		}},
		{"26_sse_chunk_split_placeholder_rehydrates_cleanly", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				protocol:     ProtocolOpenAIChat,
				upstreamMode: "sse",
				sseOps:       []sseScriptOp{{kind: sseOpPartial}, {kind: sseOpCompleteSelf}},
				sseCleanEOF:  true,
			})
			return h.steps
		}},
		{"27_sse_chunk_split_forged_placeholder_stays_opaque", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				protocol:     ProtocolOpenAIChat,
				upstreamMode: "sse",
				sseOps:       []sseScriptOp{{kind: sseOpPartial}, {kind: sseOpCompleteForged}},
				sseCleanEOF:  true,
			})
			return h.steps
		}},
		{"28_sse_midstream_vault_purge_blocks_rehydration", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				protocol:     ProtocolOpenAIChat,
				upstreamMode: "sse",
				sseOps: []sseScriptOp{
					{kind: sseOpPartial},
					{kind: sseOpPurgeSelf},
					{kind: sseOpCompleteSelf},
				},
				sseCleanEOF: true,
			})
			return h.steps
		}},
		{"29_sse_midstream_vault_expire_blocks_rehydration", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				protocol:     ProtocolOpenAIChat,
				upstreamMode: "sse",
				sseOps: []sseScriptOp{
					{kind: sseOpPartial},
					{kind: sseOpExpireSecret},
					{kind: sseOpCompleteSelf},
				},
				sseCleanEOF: true,
			})
			return h.steps
		}},
		{"30_sse_truncated_partial_flushes_verbatim_on_eof", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				protocol:     ProtocolOpenAIChat,
				upstreamMode: "sse",
				sseOps:       []sseScriptOp{{kind: sseOpPartial}},
				sseCleanEOF:  true,
			})
			return h.steps
		}},
		{"31_sse_anthropic_opaque_signature_commit_then_echo", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				protocol:     ProtocolAnthropicMessages,
				upstreamMode: "sse",
				sseOps:       []sseScriptOp{{kind: sseOpOpaqueBuffer}, {kind: sseOpOpaqueStop}},
				sseCleanEOF:  true,
			})
			h.runRequest(airlockReqPlan{
				session:       "s1",
				kind:          "inference",
				protocol:      ProtocolAnthropicMessages,
				opaque:        "tok_self",
				opaqueVariant: "signature",
				upstreamMode:  "json_clean",
			})
			return h.steps
		}},
		{"32_sse_anthropic_tainted_block_never_commits", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				protocol:     ProtocolAnthropicMessages,
				upstreamMode: "sse",
				sseOps: []sseScriptOp{
					{kind: sseOpOpaqueBuffer},
					{kind: sseOpOpaqueTaint},
					{kind: sseOpOpaqueStop},
				},
				sseCleanEOF: true,
			})
			h.runRequest(airlockReqPlan{
				session:       "s1",
				kind:          "inference",
				protocol:      ProtocolAnthropicMessages,
				opaque:        "tok_self",
				opaqueVariant: "signature",
			})
			return h.steps
		}},
		{"33_sse_aborted_uncommitted_opaque_block_discarded", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				protocol:     ProtocolAnthropicMessages,
				upstreamMode: "sse",
				sseOps:       []sseScriptOp{{kind: sseOpOpaqueBuffer}},
				sseCleanEOF:  false,
			})
			h.runRequest(airlockReqPlan{
				session:       "s1",
				kind:          "inference",
				protocol:      ProtocolAnthropicMessages,
				opaque:        "tok_self",
				opaqueVariant: "signature",
			})
			return h.steps
		}},
		{"34_org_locked_downgrade_attempt_rejected", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, true)
			h.policyDowngradeAttempt()
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", opaque: "opaque_payload", opaqueVariant: "image"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_high", decisionChoice: DecisionPseudonymizeAndSend})
			return h.steps
		}},
		{"35_independent_session_expiry_s1_vs_s2", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", upstreamMode: "json_clean"})
			h.advanceClock(10 * time.Minute)
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", secret: "mutable_med", upstreamMode: "json_clean"})
			// Advancing 21m puts s1 at 31m (expired) and s2 at 21m (still live).
			h.vaultExpireWithDelta("s1", "secret", 21*time.Minute)
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", upstreamMode: "json_echo_self", echoPlaceholder: "{{EMAIL_1}}"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", upstreamMode: "json_echo_self", echoPlaceholder: "{{EMAIL_1}}"})
			return h.steps
		}},
		{"36_json_echo_self_and_capture_token_combined", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				protocol:     ProtocolAnthropicMessages,
				upstreamMode: "json_echo_self",
				captureToken: true,
			})
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				protocol:     ProtocolAnthropicMessages,
				opaque:       "tok_self",
				upstreamMode: "json_echo_forged",
				captureToken: true,
			})
			return h.steps
		}},
		{"37_handler_path_high_override_and_sse_combined", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:        "s2",
				kind:           "inference",
				secret:         "mutable_high",
				decisionChoice: DecisionPseudonymizeAndSend,
				upstreamMode:   "json_echo_self",
				useHandler:     true,
			})
			h.vaultPurge("s2")
			h.runRequest(airlockReqPlan{
				session:         "s2",
				kind:            "inference",
				upstreamMode:    "json_echo_self",
				echoPlaceholder: "{{SECRET_1}}",
				useHandler:      true,
			})
			return h.steps
		}},
		{"38_get_or_create_sweeps_other_expired_secret", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", upstreamMode: "json_clean"})
			h.vaultExpire("s1", "secret")
			// s2 minting a placeholder triggers Vault.sweepExpiredLocked (vault.go:121), sweeping expired s1 to empty.
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", secret: "mutable_med", upstreamMode: "json_clean"})
			return h.steps
		}},
		{"39_record_opaque_sweeps_other_expired_token", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", upstreamMode: "json_clean", captureToken: true})
			h.vaultExpire("s1", "opaque")
			// s2 recording an opaque token triggers opaqueTokenStore.sweepExpiredLocked (airlock_opaque_tokens.go:118).
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", upstreamMode: "json_clean", captureToken: true})
			return h.steps
		}},
		{"40_sse_combined_rehydrate_and_opaque_capture", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				protocol:     ProtocolAnthropicMessages,
				upstreamMode: "sse",
				sseOps: []sseScriptOp{
					{kind: sseOpOpaqueBuffer},
					{kind: sseOpPartial},
					{kind: sseOpCompleteSelf},
					{kind: sseOpOpaqueStop},
				},
				sseCleanEOF: true,
			})
			h.runRequest(airlockReqPlan{
				session:       "s1",
				kind:          "inference",
				protocol:      ProtocolAnthropicMessages,
				opaque:        "tok_self",
				opaqueVariant: "signature",
				upstreamMode:  "json_clean",
			})
			h.record("Quiescent")
			return h.steps
		}},
	}

	for _, tc := range curated {
		t.Run(tc.name, func(t *testing.T) {
			steps := tc.fn(t)
			h := &airlockTraceHarness{t: t, steps: steps}
			h.writeJSONL(outDir, tc.name)
		})
	}

	// Deterministic seeded randomized multi-request traces exercising interleaved
	// sessions, defects, secrets, opaque tokens, vault purges/expiries, and SSE.
	for seedIdx := range 10 {
		name := fmt.Sprintf("41_rand_%02d", seedIdx+1)
		t.Run(name, func(t *testing.T) {
			rng := rand.New(rand.NewPCG(uint64(20261230+seedIdx), uint64(seedIdx*97+13)))
			h := newAirlockTraceHarness(t, seedIdx%2 == 1)
			if rng.IntN(2) == 0 {
				h.policyDowngradeAttempt()
			}
			nReqs := 3 + rng.IntN(4) // 3..6 requests within MaxRequests=6
			for range nReqs {
				snap := h.captureSnapshot()
				s := "s1"
				if rng.IntN(2) == 1 {
					s = "s2"
				}
				if rng.IntN(5) == 0 && (snap.vaultSecret[s] != "empty" || snap.opaqueToken[s] != "none") {
					h.vaultPurge(s)
					continue
				}
				switch rng.IntN(10) {
				case 0:
					h.runRequest(airlockReqPlan{session: s, kind: "readonly"})
				case 1:
					h.runRequest(airlockReqPlan{session: s, kind: "unsupported_proto"})
				case 2:
					h.runRequest(airlockReqPlan{session: s, kind: "inference", defect: "boundary_transport", defectVariant: "upgrade"})
				case 3:
					h.runRequest(airlockReqPlan{session: s, kind: "inference", defect: "post_drain_trailer"})
				case 4:
					h.runRequest(airlockReqPlan{session: s, kind: "inference", defect: "framing_reject", defectVariant: "dup_content_type"})
				case 5:
					h.runRequest(airlockReqPlan{session: s, kind: "inference", secret: "unrewritable"})
				case 6:
					h.runRequest(airlockReqPlan{session: s, kind: "inference", secret: "mutable_high", decisionChoice: DecisionPseudonymizeAndSend, upstreamMode: "json_echo_self"})
				case 7:
					h.runRequest(airlockReqPlan{session: s, kind: "inference", opaque: "opaque_payload", opaqueVariant: "binary_pdf"})
				case 8:
					h.runRequest(airlockReqPlan{session: s, kind: "inference", secret: "mutable_med", upstreamMode: "json_echo_self", captureToken: rng.IntN(2) == 0})
				default:
					h.runRequest(airlockReqPlan{session: s, kind: "inference", opaque: "tok_self", upstreamMode: "json_clean", captureToken: true})
				}
			}
			h.record("Quiescent")
			h.writeJSONL(outDir, name)
		})
	}
}
