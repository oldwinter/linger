// Guard 73 — Part A: Strict Privacy Airlock Fail-Closed & Scanner Integrity
// Anti-Regression Checks (#3372, #3385, #3422, #3440, #3459, #3487, #3591, #3633).
// Verifies structural invariants across apps/computer/local-daemon/internal/privacy/
// and localmodels proxy wiring using comment-, literal-, and dead-branch-aware Go
// static analysis. Pure Node.js built-ins only; English-only ASCII source.

import fs from "node:fs";

import { findGoFn } from "./wave6-git-rce-skills-confinement-go-helpers.mjs";
import { findBalanced } from "./wave6-web-voice-logout-glossary-helpers.mjs";
import {
  findBalancedBlockAfter,
  findLiveGoCallIndices,
  firstLiveMatchIndex,
  hasGuardedControlBeforeIndex,
  listProdGoFiles,
  runGoFileSpecs,
  scanGoAirlockRegexUsage,
} from "./wave7-strict-airlock-offload-ssrf-helpers.mjs";

const PRIV = "apps/computer/local-daemon/internal/privacy";
const LM = "apps/computer/local-daemon/internal/localmodels";

/**
 * Verifies the exact fail-closed control-flow ordering inside
 * AirlockRoundTripper.RoundTrip and AirlockHandler.ServeHTTP:
 *  - Any early passthrough before guardHTTPBoundary() must be gated by PolicyModeOff.
 *  - guardHTTPBoundary() and guarded boundary.rej != nil rejection precede resolveWireProtocol().
 *  - Unknown non-read-only methods reject via rejectUnsupportedProtocol().
 *  - inspectAndRewriteRequest(), guarded rej != nil rejection, and guarded ActionBlock
 *    rejection precede cloneRewrittenRequest() and the final next call.
 */
function checkAirlockEntryControlFlow(
  file,
  fnName,
  recvRe,
  nextCall,
  tag,
  fail,
) {
  const fn = findGoFn(file.fns, fnName, recvRe);
  if (!fn) {
    fail(file.relPath, `Missing ${fnName}() (${tag}).`);
    return;
  }
  const code = fn.liveCodeBody;
  const guardIdx = firstLiveMatchIndex(fn, "guardHTTPBoundary");
  const protoIdx = firstLiveMatchIndex(fn, "resolveWireProtocol");
  const inspectIdx = firstLiveMatchIndex(fn, "inspectAndRewriteRequest");
  const cloneIdx = firstLiveMatchIndex(fn, "cloneRewrittenRequest");
  const nextCalls = findLiveGoCallIndices(fn, nextCall);

  if (
    guardIdx < 0 ||
    protoIdx < 0 ||
    inspectIdx < 0 ||
    cloneIdx < 0 ||
    nextCalls.length === 0
  ) {
    fail(
      file.relPath,
      `${fnName}() missing core Airlock dispatch pipeline (guardHTTPBoundary/resolveWireProtocol/inspectAndRewriteRequest/cloneRewrittenRequest/${nextCall}) (${tag}).`,
    );
    return;
  }
  if (
    !(guardIdx < protoIdx && protoIdx < inspectIdx && inspectIdx < cloneIdx)
  ) {
    fail(
      file.relPath,
      `${fnName}() broke fail-closed ordering: guardHTTPBoundary -> resolveWireProtocol -> inspectAndRewriteRequest -> cloneRewrittenRequest (${tag}).`,
    );
  }

  // Verify boundary.rej != nil rejects before resolveWireProtocol.
  const hasBoundaryReturn = hasGuardedControlBeforeIndex(
    fn,
    /\bif\s+[A-Za-z_]\w*\.rej\s*!=\s*nil\s*\{/g,
    protoIdx,
  );
  if (!hasBoundaryReturn) {
    fail(
      file.relPath,
      `${fnName}() must return fail-closed when boundary.rej != nil before resolveWireProtocol() (${tag}).`,
    );
  }

  // Every nextCall before guardHTTPBoundary must sit inside a balanced
  // PolicyModeOff block that exits via return.
  const offIfMatches = [
    ...code.matchAll(
      /\bif\s+[A-Za-z_]\w*(?:\.[A-Za-z_]\w*(?:\(\s*\))?)*\s*==\s*PolicyModeOff\s*\{/g,
    ),
  ];
  const offRanges = offIfMatches
    .map((m) => {
      if (m.index >= guardIdx) return null;
      const open = m.index + m[0].length - 1;
      const close = findBalanced(code, open, "{", "}");
      if (close <= open || close >= guardIdx) return null;
      if (!/\breturn\b/.test(code.slice(open + 1, close))) return null;
      return [open, close];
    })
    .filter(Boolean);

  // Unknown-protocol branch between resolveWireProtocol and
  // inspectAndRewriteRequest must gate read-only passthrough strictly inside
  // `if isSafeReadOnlyMethod(...) { ... return }` and fail closed outside that
  // read-only block via rejectUnsupportedProtocol() + return.
  const unknownBlock = findBalancedBlockAfter(
    code,
    /\bif\s+[A-Za-z_]\w*\s*==\s*ProtocolUnknown\s*\{/g,
    protoIdx,
    inspectIdx,
  );
  const readOnlyRanges = [];
  if (!unknownBlock) {
    fail(
      file.relPath,
      `${fnName}() missing balanced unknown-protocol guard between resolveWireProtocol() and inspectAndRewriteRequest() (${tag}).`,
    );
  } else {
    let unknownOutsideReadOnly = unknownBlock.body;
    const roRe = /\bif\s+isSafeReadOnlyMethod\s*\([^)]*\)\s*\{/g;
    for (const m of unknownBlock.body.matchAll(roRe)) {
      const relOpen = m.index + m[0].length - 1;
      const relClose = findBalanced(unknownBlock.body, relOpen, "{", "}");
      if (relClose <= relOpen) continue;
      const roBody = unknownBlock.body.slice(relOpen + 1, relClose);
      if (/\breturn\b/.test(roBody)) {
        readOnlyRanges.push([
          unknownBlock.open + 1 + relOpen,
          unknownBlock.open + 1 + relClose,
        ]);
      }
      unknownOutsideReadOnly =
        unknownOutsideReadOnly.slice(0, relOpen + 1) +
        " ".repeat(relClose - relOpen - 1) +
        unknownOutsideReadOnly.slice(relClose);
    }
    if (
      readOnlyRanges.length === 0 ||
      !/\brejectUnsupportedProtocol\s*\(/.test(unknownOutsideReadOnly) ||
      !/\breturn\b/.test(unknownOutsideReadOnly)
    ) {
      fail(
        file.relPath,
        `${fnName}() must gate unknown-protocol passthrough with isSafeReadOnlyMethod() + return and fail closed via rejectUnsupportedProtocol() + return (${tag}).`,
      );
    }
  }

  // After inspectAndRewriteRequest and before cloneRewrittenRequest:
  // must fail closed inside balanced `if rej != nil { ... return }` and
  // `if inspected.action == ActionBlock { ... buildBlockedResponse ... return }`.
  const rejBlock = findBalancedBlockAfter(
    code,
    /\bif\s+rej\s*!=\s*nil\s*\{/g,
    inspectIdx,
    cloneIdx,
  );
  const blockGuard = findBalancedBlockAfter(
    code,
    /\bif\s+inspected\.action\s*==\s*ActionBlock\s*\{/g,
    inspectIdx,
    cloneIdx,
  );
  const hasRejGuard = Boolean(rejBlock && /\breturn\b/.test(rejBlock.body));
  const hasBlockGuard = Boolean(
    blockGuard &&
    /\bbuildBlockedResponse\s*\(/.test(blockGuard.body) &&
    /\breturn\b/.test(blockGuard.body),
  );
  if (!hasRejGuard || !hasBlockGuard) {
    fail(
      file.relPath,
      `${fnName}() must fail closed on rej != nil and inspected.action == ActionBlock (buildBlockedResponse + return) before cloneRewrittenRequest() (${tag}).`,
    );
  }

  // Constrain EVERY nextCall: each call must be inside PolicyModeOff (before
  // guardHTTPBoundary), inside ProtocolUnknown -> isSafeReadOnlyMethod (between
  // resolveWireProtocol and inspectAndRewriteRequest), or strictly after
  // cloneRewrittenRequest (which itself follows rej != nil and ActionBlock).
  let hasPostCloneNextCall = false;
  for (const callIdx of nextCalls) {
    if (callIdx < guardIdx) {
      const insideOff = offRanges.some(([a, b]) => callIdx > a && callIdx < b);
      if (!insideOff) {
        fail(
          file.relPath,
          `${fnName}() invokes ${nextCall}() before guardHTTPBoundary() outside PolicyModeOff (${tag}).`,
        );
      }
    } else if (callIdx < cloneIdx) {
      const insideReadOnlyUnknown = readOnlyRanges.some(
        ([a, b]) => callIdx > a && callIdx < b,
      );
      if (!insideReadOnlyUnknown) {
        fail(
          file.relPath,
          `${fnName}() invokes ${nextCall}() inside [guardHTTPBoundary, cloneRewrittenRequest) outside unknown-protocol isSafeReadOnlyMethod() (${tag}).`,
        );
      }
    } else {
      hasPostCloneNextCall = true;
    }
  }

  if (!hasPostCloneNextCall) {
    fail(
      file.relPath,
      `${fnName}() must forward rewritten request via ${nextCall}() after cloneRewrittenRequest() (${tag}).`,
    );
  }
}

function checkAirlockProxyFailClosedBoundary(repoRoot, err) {
  let ok = true;
  const fail = (rel, msg) => {
    ok = false;
    err("airlock-proxy-fail-closed-boundary", rel, msg);
  };
  const g = (rel, tag, specs) =>
    runGoFileSpecs(repoRoot, rel, tag, fail, specs);

  const proxyFile = g(`${PRIV}/airlock_proxy.go`, "#3372/#3385/#3633", {
    resolveSessionID: {
      ban: [/\bHeaderSessionID\b/],
      banRaw: [/X-Linger-Privacy-Session/],
    },
    inspectAndRewriteRequest: {
      c: "hasNonEmptyContentEncoding isJSONContentType hasDisallowedJSONContentTypeParams hasRequestTrailers hasInboundTrailers decodeStrictJSONObject collectPromptSlots appendReadOnlyInspectionSlots",
      l: "PRIVACY_AIRLOCK_UNSUPPORTED_ENCODING PRIVACY_AIRLOCK_HEADER_BLOCKED PRIVACY_AIRLOCK_UNSUPPORTED_MEDIA_TYPE PRIVACY_AIRLOCK_INVALID_JSON PRIVACY_AIRLOCK_TRAILER_NOT_ALLOWED PRIVACY_AIRLOCK_PAYLOAD_TOO_LARGE PRIVACY_AIRLOCK_OPAQUE_MULTIMODAL unrewritable_sensitive_content",
      s: "PolicyModeStrict ActionBlock maxPayloadBytes",
      code: [/\bsanitizeNonStrictDataURIs\s*\(/, /\bencodeCanonicalJSON\s*\(/],
      ban: [/\bjson\.Unmarshal\s*\(\s*rawBody\b/, /\bHeaderDecisionChoice\b/],
      banRaw: [/X-Linger-Privacy-Decision/],
      before: [
        ["decodeStrictJSONObject", "collectPromptSlots"],
        ["findOpaqueMultimodalField", "encodeCanonicalJSON"],
        ["sanitizeNonStrictDataURIs", "encodeCanonicalJSON"],
      ],
    },
    RoundTrip: {
      recv: /AirlockRoundTripper/,
      c: "guardHTTPBoundary resolveWireProtocol rejectUnsupportedProtocol inspectAndRewriteRequest hasRequestTrailers hasInboundTrailers roundTripLocalFallback buildBlockedResponse cloneRewrittenRequest NewRehydratingSSEReader newOpaqueTokenSSEObserver captureOpaqueTokensFromJSON rehydrateJSONBody",
      s: "ActionBlock PolicyModeOff",
    },
    ServeHTTP: {
      recv: /AirlockHandler/,
      c: "guardHTTPBoundary resolveWireProtocol rejectUnsupportedProtocol inspectAndRewriteRequest writeBadPayloadRejection writeRequestRejection serveLocalFallbackHTTP buildBlockedResponse cloneRewrittenRequest",
      s: "ActionBlock PolicyModeOff airlockResponseWriter",
      code: [/\bsw\.finish\s*\(\s*\)/],
    },
  });
  if (proxyFile) {
    const inspectFn = findGoFn(proxyFile.fns, "inspectAndRewriteRequest");
    if (inspectFn) {
      const encIdx = firstLiveMatchIndex(inspectFn, "encodeCanonicalJSON");
      const slotBlock = findBalancedBlockAfter(
        inspectFn.liveCodeBody,
        /\bif\s+slot\.set\s*==\s*nil\s*\{/g,
        0,
        encIdx > 0 ? encIdx : inspectFn.liveCodeBody.length,
      );
      if (
        !slotBlock ||
        !/\bActionBlock\b/.test(slotBlock.body) ||
        !/\breturn\b/.test(slotBlock.body)
      ) {
        fail(
          proxyFile.relPath,
          "inspectAndRewriteRequest() must fail closed with ActionBlock + return inside `if slot.set == nil` (#3372/#3633).",
        );
      }
      const strictBlock = findBalancedBlockAfter(
        inspectFn.liveCodeBody,
        /\bif\s+[^\n{]*\bMode\s*==\s*PolicyModeStrict[^\n{]*\{/g,
        0,
        encIdx > 0 ? encIdx : inspectFn.liveCodeBody.length,
      );
      if (
        !strictBlock ||
        !/\bfindOpaqueMultimodalField\s*\(/.test(strictBlock.body) ||
        !/\breturn\s+reject\s*\(/.test(strictBlock.body)
      ) {
        fail(
          proxyFile.relPath,
          "inspectAndRewriteRequest() must gate PolicyModeStrict with findOpaqueMultimodalField() + return reject(...) before encodeCanonicalJSON() (#3372/#3633).",
        );
      }
    }
    checkAirlockEntryControlFlow(
      proxyFile,
      "RoundTrip",
      /AirlockRoundTripper/,
      "t.next.RoundTrip",
      "#3372/#3633",
      fail,
    );
    checkAirlockEntryControlFlow(
      proxyFile,
      "ServeHTTP",
      /AirlockHandler/,
      "h.next.ServeHTTP",
      "#3372/#3633",
      fail,
    );
  }

  g(`${PRIV}/airlock_proxy_response_lingerx.go`, "#3372", {
    WriteHeader: {
      recv: /airlockResponseWriter/,
      c: "NewSSERehydrator newOpaqueTokenSSEObserver",
    },
    Write: {
      recv: /airlockResponseWriter/,
      c: "maxBufferBytes spillRawToDest",
    },
    finish: {
      recv: /airlockResponseWriter/,
      c: "captureOpaqueTokensFromJSON rehydrateJSONBody emitAudit",
    },
    collectResponseSlots: {
      c: "collectAllStrings",
      s: "ProtocolOpenAIChat ProtocolOpenAIResponses ProtocolAnthropicMessages",
    },
  });

  g(`${PRIV}/airlock_http_boundary.go`, "#3372/#3385/#3422", {
    PrepareServerRequest: {
      recv: /AirlockRoundTripper/,
      c: "hasRequestTrailers inspectPreProxyBoundaryHeaders PrepareServerReadOnlyRequest withInboundTrailerCheck DetachServerProxyRequestBody",
      l: "PRIVACY_AIRLOCK_UPGRADE_NOT_ALLOWED PRIVACY_AIRLOCK_TRAILER_NOT_ALLOWED Upgrade",
    },
    guardHTTPBoundary: {
      c: "hasRequestTrailers inspectRequestPath isKnownInferenceRequest checkReadOnlyBody hasNonEmptyContentEncoding inspectQueryString inspectRequestHeaders",
      l: "PRIVACY_AIRLOCK_UPGRADE_NOT_ALLOWED PRIVACY_AIRLOCK_TRAILER_NOT_ALLOWED PRIVACY_AIRLOCK_METHOD_NOT_ALLOWED PRIVACY_AIRLOCK_BODY_NOT_ALLOWED PRIVACY_AIRLOCK_UNSUPPORTED_ENCODING",
    },
    inspectRequestPath: {
      c: "newStrictOpaqueTracker stringHasStrictOpaqueDataURI exceedsStandaloneBase64InspectBudget appendCompactTokenSubScans appendStringEncodedInspectionSlots evaluateReadOnlySlots",
      l: "PRIVACY_AIRLOCK_PATH_BLOCKED PRIVACY_AIRLOCK_INVALID_PATH PRIVACY_AIRLOCK_PAYLOAD_TOO_LARGE",
      s: "PolicyModeStrict",
      code: [
        /\bif\s+!\s*strictOpaque\s*&&\s*decision\.Action\s*==\s*ActionAllow\b/,
      ],
    },
    inspectRequestHeaders: {
      c: "newStrictOpaqueTracker stringHasStrictOpaqueDataURI exceedsStandaloneBase64InspectBudget appendCompactTokenSubScans appendCompactShiftedBase64Slots3378 appendStringEncodedInspectionSlots evaluateReadOnlySlots",
      l: "PRIVACY_AIRLOCK_HEADER_BLOCKED PRIVACY_AIRLOCK_PAYLOAD_TOO_LARGE",
      s: "PolicyModeStrict",
      code: [
        /\bif\s+!\s*strictOpaque\s*&&\s*decision\.Action\s*==\s*ActionAllow\b/,
      ],
    },
  });

  g(`${PRIV}/airlock_query_guard.go`, "#3372/#3385", {
    inspectQueryString: {
      c: "collectQueryInspectionCandidates newStrictOpaqueTracker stringHasStrictOpaqueDataURI hasStrictMalformedQueryDataURI exceedsStandaloneBase64InspectBudget appendCompactTokenSubScans appendStringEncodedInspectionSlots evaluateReadOnlySlots",
      l: "PRIVACY_AIRLOCK_QUERY_BLOCKED PRIVACY_AIRLOCK_INVALID_QUERY PRIVACY_AIRLOCK_PAYLOAD_TOO_LARGE",
      s: "PolicyModeStrict",
      code: [
        /\bif\s+!\s*strictOpaque\s*&&\s*decision\.Action\s*==\s*ActionAllow\b/,
      ],
    },
    collectQueryInspectionCandidates: {
      s: "maxBase64DecodeDepth",
      c: "appendNestedQueryPercentDecodes",
    },
  });

  g(`${PRIV}/airlock_3187_helpers.go`, "#3372/#3385", {
    newStrictOpaqueTracker: {
      s: "strictDataURIRecordKind strictOversizedBase64RecordKind strictNestedDepthRecordKind strictEncodingDepthRecordKind strictBinaryBase64RecordKind",
      code: [/\*\s*flag\s*=\s*true/],
    },
  });

  g(`${PRIV}/airlock_opaque_tokens.go`, "#3372/#3385/#3422", {
    opaqueTokenCheckerForSession: {
      s: "PolicyModeStrict strictModeQueryKind3386 strictFastAbortEligibleQueryKind strictDoSAbortedRecordKind strictDoSAbortedQueryKind strictDataURIRecordKind strictDataURIQueryKind strictOversizedBase64RecordKind strictOversizedBase64QueryKind strictNestedDepthRecordKind strictNestedDepthQueryKind strictEncodingDepthRecordKind strictEncodingDepthQueryKind strictBinaryBase64RecordKind strictBinaryBase64QueryKind",
    },
  });

  // Proxy caller wiring in localmodels: ensure PrepareServerRequest and
  // DetachServerProxyRequestBody stay wired before ReverseProxy.ServeHTTP,
  // and dynamicExternalGatewayTransport stays fail-closed on unavailable config.
  g(`${LM}/byok_proxy.go`, "#3372/#3385", {
    startByokPathProxyWithAirlock: {
      c: "privacy.NewAirlockRoundTripper PrepareServerRequest privacy.DetachServerProxyRequestBody",
      before: [
        ["PrepareServerRequest", "proxy.ServeHTTP"],
        ["privacy.DetachServerProxyRequestBody", "proxy.ServeHTTP"],
      ],
    },
  });

  g(`${LM}/external_gateway_proxy.go`, "#3372/#3385", {
    serveHTTP: {
      recv: /ExternalGatewayProxy/,
      c: "PrepareServerRequest privacy.DetachServerProxyRequestBody",
      s: "ExternalGatewayErrAirlockUnavailable",
      before: [
        ["PrepareServerRequest", "revProxy.ServeHTTP"],
        ["privacy.DetachServerProxyRequestBody", "revProxy.ServeHTTP"],
      ],
    },
    resolveAirlockRoundTripper: {
      recv: /dynamicExternalGatewayTransport/,
      c: "privacy.NewAirlockRoundTripper",
      s: "privacy.ProtocolUnknown",
    },
    RoundTrip: {
      recv: /dynamicExternalGatewayTransport/,
      s: "ExternalGatewayErrAirlockUnavailable privacy.ActionBlock",
      before: [[/\bif\s+unavailable\s*\{/, "airlockRT.RoundTrip"]],
    },
  });

  return ok;
}

function checkAirlockDeepAndEncodedWiring(repoRoot, err) {
  let ok = true;
  const fail = (rel, msg) => {
    ok = false;
    err("airlock-strict-deep-and-encoded-wiring", rel, msg);
  };
  const g = (rel, tag, specs) =>
    runGoFileSpecs(repoRoot, rel, tag, fail, specs);

  g(`${PRIV}/airlock_json_strict.go`, "#3372/#3385/#3422/#3633", {
    decodeStrictJSONObject: {
      c: "decodeStrictJSONObjectFast3338 dec.UseNumber decodeStrictJSONObjectBody",
      s: "io.EOF",
    },
    decodeStrictJSONObjectBody: {
      s: "maxStrictJSONDepth",
      c: "meta.recordDuplicateEntry",
    },
    decodeStrictJSONArrayBody: {
      s: "maxStrictJSONDepth",
    },
    registerJSONEncodedStringSlots: {
      c: "scanFlatJSONStringArray3595 decodeStrictJSONStream appendReadOnlyInspectionSlots collectPromptAllStrings",
    },
    registerPromptStringValue: {
      s: "maxNestedJSONStringDepth strictNestedDepthRecordKind",
      l: "nested_json_depth_exceeded",
      c: "appendStringEncodedInspectionSlots",
    },
    appendScalarInspectionSlots: {
      c: "scanFlatJSONStringArray3595 appendStringEncodedInspectionSlots appendNestedJSONReadOnlySlots",
    },
    appendNestedJSONReadOnlySlots: {
      s: "maxNestedJSONStringDepth strictNestedDepthRecordKind strictJSONNumberCapOverflowMarker3386 strictOversizedBase64RecordKind",
      c: "scanFlatJSONStringArray3595 harvestEmbeddedStringSecrets appendStringEncodedInspectionSlots",
    },
    collectPromptAllStrings: {
      c: "inspectJSONStringMap3595 inspectJSONStringSlice3595 appendJSONNumberInspectionSlotWithTracker registerMapKeyRenameSlot",
    },
    appendReadOnlyInspectionSlots: {
      s: "strictJSONNumberCapOverflowMarker3386 strictOversizedBase64RecordKind strictDataURIRecordKind",
      c: "appendStringEncodedInspectionSlots appendNestedJSONReadOnlySlots recordStrictOpaqueDataURIs",
    },
  });

  g(`${PRIV}/airlock_content_slots.go`, "#3372/#3440/#3633", {
    collectPromptSlots: {
      c: "scanFlatJSONStringArray3595 inspectJSONContentSlice3595 collectContentMultimodalSlots collectContentMetadataSlots collectExtraContentObjectSlots collectTopLevelProtocolSlots recordStrictOpaqueDataURIs",
      s: "strictDoSAbortedQueryKind ProtocolOpenAIChat ProtocolOpenAIResponses ProtocolAnthropicMessages",
    },
  });

  g(`${PRIV}/airlock_strict_deep_scan.go`, "#3372/#3385/#3422/#3633", {
    collectTopLevelProtocolSlots: {
      c: "collectCompactTopLevelIDField collectDeepPromptStrings registerMapKeyRenameSlot",
    },
    appendCompactTokenSubScans: {
      c: "normalizeInvisibleAndFullwidth appendCompactSecretPrefixTailScans visitProviderIDShiftedCandidates3366",
      s: "strictOversizedBase64RecordKind",
    },
    appendJSONNumberInspectionSlotWithTracker: {
      c: "emitJSONNumberInspectionStringsWithOverflow3378",
      s: "strictOversizedBase64RecordKind",
    },
    collectDeepPromptStrings: {
      s: "maxStrictJSONDepth",
      c: "appendScalarInspectionSlots appendJSONNumberInspectionSlotWithTracker inspectJSONStringMap3595 inspectJSONContentSlice3595",
    },
  });

  g(`${PRIV}/airlock_multimodal_strict.go`, "#3372", {
    findOpaqueMultimodalField: {
      c: "findOpaqueMultimodalFieldDeep findStrictOpaqueDataURI",
    },
    exceedsStandaloneBase64InspectBudget: {
      s: "maxMultimodalBase64InspectBytes",
    },
  });

  g(`${PRIV}/airlock_strict_opaque_tree.go`, "#3372", {
    scanOpaqueTreeValue: {
      s: "maxStrictJSONDepth",
      l: "nesting_depth_exceeded",
      c: "checkObjectOpaqueMultimodalDeep scanJSONSchemaPropertyDict",
    },
    scanJSONSchemaPropertyDict: {
      s: "maxStrictJSONDepth",
      l: "nesting_depth_exceeded",
      c: "isLikelyJSONSchemaNode checkObjectOpaqueMultimodalDeep",
    },
  });

  g(`${PRIV}/airlock_data_uri_sanitize.go`, "#3372", {
    recordStrictOpaqueDataURIs: {
      c: "stringHasStrictOpaqueDataURI",
      s: "strictDataURIRecordKind strictDataURIQueryKind strictOversizedBase64QueryKind strictNestedDepthQueryKind strictEncodingDepthQueryKind strictBinaryBase64QueryKind",
    },
    findStrictOpaqueDataURI: {
      c: "findStrictOpaqueStringTree",
      s: "strictDataURIQueryKind strictOversizedBase64QueryKind strictNestedDepthQueryKind strictEncodingDepthQueryKind strictBinaryBase64QueryKind",
    },
  });

  g(`${PRIV}/airlock_strict_encoded_scan.go`, "#3372/#3385/#3422/#3440/#3633", {
    appendStringEncodedInspectionSlotsDepth: {
      s: "strictDoSAbortedQueryKind maxBase64DecodeDepth",
      c: "hasZeroWidthFormatRune normalizeInvisibleAndFullwidthTracked3595 normalizeUnicodeLineSeparatorsToNewline3305 appendStringEncodedInspectionSlotsNormalized",
    },
    appendStringEncodedInspectionSlotsNormalized: {
      c: "findInspectionDataURICandidates exceedsDoublePercentAmplification3338 inspectSingleDataURISlotDepthMode3464 inspectSpacedPlainDataURICandidates3386 appendStandaloneBase64InspectionSlotsDepth appendEmbeddedBase64InspectionSlots appendMultilineWrappedBase64Slots appendSpaceSplitBase64Slots3366 appendDelimitedOrQuotedBase64Slots3378 scanMixedAlnumShortChunkRuns3502",
      s: "strictOversizedBase64RecordKind strictEncodingDepthRecordKind strictDoSAbortedRecordKind",
    },
    appendEmbeddedBase64InspectionSlots: {
      s: "maxEmbeddedBase64Candidates maxMultimodalBase64InspectBytes strictOversizedBase64RecordKind strictDoSAbortedQueryKind",
      c: "recordStrictFastAbort3464 probeDelimitedShortSegSecretsFast3502 visitProviderIDShiftedCandidates3366 probeGluedEmbeddedBase64Budgeted3464 probeEmbeddedSlashBase64WithHint3502",
    },
    findStrictOpaqueStringTree: {
      s: "maxStrictJSONDepth maxNestedJSONStringDepth",
      l: "data_uri oversized_base64 nested_json_depth_exceeded",
      c: "stringHasStrictOpaqueDataURI exceedsStandaloneBase64InspectBudget",
    },
    findInspectionDataURICandidates: {
      s: "maxDataURICandidatesPerString3338",
      code: [/\boversizedBase64\s*:\s*true\b/],
    },
  });

  return ok;
}

function checkAirlockCrossBlockColumnHtmlAndCpu(repoRoot, err, metrics) {
  let ok = true;
  const fail = (rel, msg) => {
    ok = false;
    err("airlock-3440-3633-crossblock-column-html-cpu", rel, msg);
  };
  const g = (rel, tag, specs) =>
    runGoFileSpecs(repoRoot, rel, tag, fail, specs);

  // Cross-block & multi-element JSON reassembly (#3633 / #3595).
  g(`${PRIV}/airlock_3595_json_join_lingerx.go`, "#3633/#3595", {
    inspectJSONContentSlice3595: {
      c: "isStrictMode3595 extractContentTextBlockString3595 inspectJSONStringGroup3595",
      s: "strictDoSAbortedQueryKind",
    },
    inspectJSONStringSlice3595: {
      c: "isStrictMode3595 inspectJSONStringGroup3595",
      s: "strictDoSAbortedQueryKind",
    },
    inspectJSONStringMap3595: {
      c: "isStrictMode3595 slices.SortFunc inspectJSONStringGroup3595 inspectJSONStringGroupBase643595",
      s: "strictDoSAbortedQueryKind compareNaturalKey3595",
    },
    inspectJSONStringGroup3595: {
      s: "maxJSONJoinPlaintextBytes3595 maxJSONJoinSeamHalfBytes3595 maxJSONJoinBase64Parts3595",
      c: "inspectSimpleLowerWordDigitStream3595 inspectJSONStringGroupBase643595",
    },
  });

  // Mixed-delim probe exhaustion defense (#3591 / #3633).
  g(`${PRIV}/airlock_3502_mixed_delim_lingerx.go`, "#3591/#3633", {
    maybeFlushMixedChecked3595: {
      c: "isMixedWindowSuspicious3595 maybeFlushMixedWindow3502",
      s: "maxMixedDelimBenignProbes3502",
    },
    scanMixedAlnumShortChunkRuns3502: {
      c: "isMixedWindowSuspicious3595 maybeFlushMixedWindow3502",
      s: "strictDoSAbortedQueryKind",
    },
  });

  g(`${PRIV}/airlock_3595_perf_stream_lingerx.go`, "#3633/#3595", {
    isMixedWindowSuspicious3595: {
      c: "bits.OnesCount64",
    },
  });

  // Multi-column vertical table scanners (#3464 / #3591 / #3633).
  g(`${PRIV}/airlock_3502_multiline_lingerx.go`, "#3464/#3591/#3633", {
    scanMultilineWrappedBase64Pass3502: {
      c: "splitMultilineTableCells3464 splitMultilineUnicodeBoxCells3595 splitMultilineTSVCells3502 splitMultilineDelimTableCells3595 splitMultilineSpaceAlignedCells3595 isASCIIGridBorderLine3502 isUnicodeBoxBorderLine3595 recordStrictFastAbort3464",
      s: "strictOversizedBase64RecordKind",
      raw: [/','/, /';'/],
    },
  });

  g(`${PRIV}/airlock_3464_table_lingerx.go`, "#3464/#3633", {
    feedRow: {
      recv: /multilineTableTracker3464/,
      code: [/\bif\s+overflowHasB64\s*\{[\s\S]*?\bonOverflow\s*\(\s*\)/],
    },
  });

  // HTML tag, non-ASCII paired wrappers, Unicode punctuation & space-split (#3440/#3459/#3487/#3591/#3633).
  g(`${PRIV}/airlock_3378_encoding_lingerx.go`, "#3385/#3487/#3633", {
    appendDelimitedOrQuotedBase64Slots3378: {
      c: "hasNonASCIIWrapOrPunctByte3595 scanUnifiedWrappedRuns3464 scanUnifiedDelimitedRuns3464 recordStrictFastAbort3464",
      s: "maxSpaceSplitB64Runs3366 strictOversizedBase64RecordKind strictEncodingDepthRecordKind strictDoSAbortedQueryKind",
    },
  });

  g(`${PRIV}/airlock_3464_wrap_scan_lingerx.go`, "#3487/#3591/#3633", {
    scanUnifiedWrappedRuns3464: {
      c: "matchSelfClosingHTMLTag3595 parseHTMLTagWrappedToken3502",
      s: "simpleLowerWordDigitStream3595 periodicCollapse3502",
    },
  });

  g(`${PRIV}/airlock_3445_wrap_lingerx.go`, "#3459/#3633", {
    matchWrapOpen3432: { c: "matchNonASCIIWrapOpen3595" },
    matchWrapClose3432: { c: "matchNonASCIIWrapClose3595" },
  });

  g(`${PRIV}/airlock_3502_delim_wrap_lingerx.go`, "#3591/#3633", {
    matchUnifiedDelim3502: {
      c: "matchSelfClosingHTMLTag3595 matchUnicodeDelimPunct3595",
      s: "delimHTMLSep3595 delimUnicodePunct3595",
    },
  });

  g(`${PRIV}/airlock_3366_encoding_lingerx.go`, "#3372/#3487", {
    appendSpaceSplitBase64Slots3366: {
      c: "appendSpaceSplitBase64Slots3464",
    },
  });

  g(`${PRIV}/airlock_3464_space_split_lingerx.go`, "#3487/#3633", {
    appendSpaceSplitBase64Slots3464: {
      c: "recordStrictFastAbort3464",
      s: "maxSpaceSplitB64Runs3366 strictOversizedBase64RecordKind strictBinaryBase64RecordKind",
    },
  });

  // Zero-regex bounded-scanner invariant across ALL production airlock_*.go files.
  const airlockFiles = listProdGoFiles(repoRoot, PRIV, (name) =>
    name.startsWith("airlock_"),
  );
  metrics.airlockProdGoFilesScanned = airlockFiles.length;
  if (airlockFiles.length === 0) {
    fail(PRIV, "No airlock_*.go production files discovered.");
  }
  for (const entry of airlockFiles) {
    const raw = fs.readFileSync(entry.absPath, "utf8");
    const regexHits = scanGoAirlockRegexUsage(raw);
    for (const hit of regexHits) {
      fail(
        entry.relPath,
        `Line ${hit.line}: forbidden regexp usage (${hit.detail}) inside hot-path airlock_*.go scanner; keep scanners bounded O(N) state machines (#3633).`,
      );
    }
  }

  return ok;
}

export function checkPartAStrictAirlock(repoRoot, err, metrics) {
  const proxyBoundaryOk = checkAirlockProxyFailClosedBoundary(repoRoot, err);
  const deepEncodedOk = checkAirlockDeepAndEncodedWiring(repoRoot, err);
  const crossBlockCpuOk = checkAirlockCrossBlockColumnHtmlAndCpu(
    repoRoot,
    err,
    metrics,
  );
  metrics.airlockProxyFailClosedOk = proxyBoundaryOk;
  metrics.airlockDeepEncodedWiringOk = deepEncodedOk;
  metrics.airlockCrossBlockHtmlCpuOk = crossBlockCpuOk;
  return proxyBoundaryOk && deepEncodedOk && crossBlockCpuOk;
}
