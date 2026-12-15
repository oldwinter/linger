// @vitest-environment node

import { describe, expect, it } from "vitest";

import {
  buildAuditExportCsv,
  buildComplianceHtmlCertificate,
  buildOfflineAuditVerifyCommand,
  evaluateAuditCompliance,
  GENESIS_PREV_HASH,
  parseLicenseEnvelopeText,
  sanitizeCsvCell,
  validateRe2RegexRule,
  verifyAuditEventChain,
} from "./enterprise-audit-utils";
import {
  canEditEnterpriseOrganization,
  canInstallEnterpriseLicense,
  canMutateEnterpriseConsole,
  canViewEnterpriseConsole,
  extractEffectivePrivacyPolicyLock,
  isEnterpriseOwner,
  isPrivacyModeAllowedByOrgFloor,
  type EnterpriseAuditEvent,
  type EnterpriseAuditExportReport,
  type EnterpriseSecurityPolicy,
  type EnterpriseStatusResponse,
} from "./enterprise-discovery";

function hexHash(ch: string): string {
  return ch.repeat(64);
}

function makeAuditEvent(
  overrides: Partial<EnterpriseAuditEvent> & { chain_seq: number },
): EnterpriseAuditEvent {
  return {
    id: `evt-${String(overrides.chain_seq)}`,
    org_id: "org-1",
    tenant_id: "tenant-1",
    occurred_at: "2026-12-13T10:00:00Z",
    category: "inference",
    action: "inference.complete",
    outcome: "success",
    severity: "info",
    actor_email: "alice@corp.internal",
    actor_role: "member",
    prev_hash: GENESIS_PREV_HASH,
    event_hash: hexHash("a"),
    metadata: {
      domain_class: "private_lan",
      bytes_sent: 0,
      local_tokens: 1200,
      pool_tokens: 800,
      cloud_tokens: 0,
      airgap_locked: true,
    },
    ...overrides,
  };
}

describe("enterprise-audit-utils", () => {
  it("verifies an intact SHA-256 chain and detects tampering or gaps", () => {
    const e1 = makeAuditEvent({
      chain_seq: 1,
      prev_hash: GENESIS_PREV_HASH,
      event_hash: hexHash("1"),
    });
    const e2 = makeAuditEvent({
      chain_seq: 2,
      prev_hash: hexHash("1"),
      event_hash: hexHash("2"),
    });

    const ok = verifyAuditEventChain([e2, e1], { requireGenesis: true });
    expect(ok.valid).toBe(true);
    expect(ok.checkedEvents).toBe(2);
    expect(ok.headHash).toBe(hexHash("2"));

    const tampered = verifyAuditEventChain(
      [e1, { ...e2, prev_hash: hexHash("f") }],
      { requireGenesis: true },
    );
    expect(tampered.valid).toBe(false);
    expect(tampered.firstInvalidSeq).toBe(2);
    expect(tampered.reason).toBe("prev_hash_mismatch");

    const gap = verifyAuditEventChain(
      [e1, { ...e2, chain_seq: 3, prev_hash: hexHash("1") }],
      { requireGenesis: true },
    );
    expect(gap.valid).toBe(false);
    expect(gap.firstInvalidSeq).toBe(3);
    expect(gap.reason).toBe("sequence_gap");
  });

  it("evaluates ZERO_EXFILTRATION_VERIFIED, CONTROLLED_EGRESS_COMPLIANT, and CHAIN_INTEGRITY_VIOLATION", () => {
    const cleanEvents = [
      makeAuditEvent({
        chain_seq: 1,
        prev_hash: GENESIS_PREV_HASH,
        event_hash: hexHash("1"),
      }),
    ];
    const cleanChain = verifyAuditEventChain(cleanEvents, {
      requireGenesis: true,
    });
    const zeroExfil = evaluateAuditCompliance(cleanEvents, cleanChain, true);
    expect(zeroExfil.verdict).toBe("ZERO_EXFILTRATION_VERIFIED");
    expect(zeroExfil.localTokens).toBe(1200);
    expect(zeroExfil.poolTokens).toBe(800);
    expect(zeroExfil.cloudTokens).toBe(0);
    expect(zeroExfil.internetBytesSent).toBe(0);

    const cloudEvents = [
      makeAuditEvent({
        chain_seq: 1,
        prev_hash: GENESIS_PREV_HASH,
        event_hash: hexHash("1"),
        metadata: {
          domain_class: "allowlisted",
          bytes_sent: 512,
          cloud_tokens: 450,
          airgap_locked: true,
        },
      }),
    ];
    const controlled = evaluateAuditCompliance(
      cloudEvents,
      verifyAuditEventChain(cloudEvents),
      true,
    );
    expect(controlled.verdict).toBe("CONTROLLED_EGRESS_COMPLIANT");
    expect(controlled.cloudTokens).toBe(450);

    const broken = evaluateAuditCompliance(
      cleanEvents,
      {
        valid: false,
        checkedEvents: 0,
        firstSeq: 1,
        lastSeq: 1,
        headHash: "",
        firstInvalidSeq: 1,
        reason: "prev_hash_mismatch",
      },
      true,
    );
    expect(broken.verdict).toBe("CHAIN_INTEGRITY_VIOLATION");
  });

  it("sanitizes spreadsheet formula injection in CSV export and escapes HTML certificate", () => {
    expect(sanitizeCsvCell("=CMD|' /C calc'!A0")).toBe("'=CMD|' /C calc'!A0");
    expect(sanitizeCsvCell("  +SUM(A1:A2)")).toBe("'  +SUM(A1:A2)");
    expect(sanitizeCsvCell("normal.action")).toBe("normal.action");

    const ev = makeAuditEvent({
      chain_seq: 1,
      action: '=HYPERLINK("http://evil")',
      actor_email: "<script>alert(1)</script>@corp.internal",
    });
    const csv = buildAuditExportCsv([ev]);
    expect(csv).toContain("'=HYPERLINK");
    expect(csv.endsWith("\r\n")).toBe(true);

    const report: EnterpriseAuditExportReport = {
      schema: "lingerx.audit.export/v1",
      org_id: "org-1",
      tenant_id: "tenant-1",
      exported_at: "2026-12-13T10:05:00Z",
      from_seq: 1,
      to_seq: 1,
      event_count: 1,
      start_prev_hash: GENESIS_PREV_HASH,
      head_event_hash: ev.event_hash,
      report_sha256: hexHash("c"),
      events: [ev],
    };
    const html = buildComplianceHtmlCertificate({
      organizationName: "Acme <Corp> & Labs",
      report,
      summary: evaluateAuditCompliance([ev], verifyAuditEventChain([ev]), true),
      jsonFilename: "lingerx-audit-tenant-1.json",
    });
    expect(html).toContain("ZERO_EXFILTRATION_VERIFIED");
    expect(html).toContain("Acme &lt;Corp&gt; &amp; Labs");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain(
      buildOfflineAuditVerifyCommand("lingerx-audit-tenant-1.json"),
    );
  });

  it("validates Go RE2 constraints and returns live sample matches", () => {
    const ok = validateRe2RegexRule(
      "CNTR-[0-9]{4}-[A-Z]{3}",
      "Signed CNTR-2026-ABC and CNTR-2027-XYZ today.",
    );
    expect(ok.valid).toBe(true);
    expect(ok.matches).toEqual(["CNTR-2026-ABC", "CNTR-2027-XYZ"]);

    expect(validateRe2RegexRule("(?=secret)", "secret").errorCode).toBe(
      "unsupported_re2",
    );
    expect(validateRe2RegexRule("(a)\\1", "aa").errorCode).toBe(
      "unsupported_re2",
    );
    expect(validateRe2RegexRule("a*", "abc").errorCode).toBe("matches_empty");
    expect(validateRe2RegexRule("a{1,200}", "aaa").errorCode).toBe(
      "repeat_too_large",
    );
    expect(validateRe2RegexRule("a".repeat(260), "a").errorCode).toBe(
      "too_long",
    );
  });

  it("parses valid lingerx.license/v1 envelopes and decodes preview payload", () => {
    const payloadJson = JSON.stringify({
      license_id: "lic-2026-01",
      customer_name: "Northstar Defense",
      edition: "airgap_enterprise",
      seat_cap: 100,
    });
    const raw = JSON.stringify({
      envelope_version: "lingerx.license/v1",
      key_id: "ed25519-2026-prod",
      payload_b64: Buffer.from(payloadJson, "utf8").toString("base64"),
      signature_b64: "c2lnbmF0dXJl",
    });

    const parsed = parseLicenseEnvelopeText(raw);
    expect(parsed?.envelope.key_id).toBe("ed25519-2026-prod");
    expect(parsed?.payloadPreview?.customer_name).toBe("Northstar Defense");
    expect(parsed?.payloadPreview?.edition).toBe("airgap_enterprise");

    expect(parseLicenseEnvelopeText('{"envelope_version":"wrong"}')).toBeNull();
    expect(parseLicenseEnvelopeText("not-json")).toBeNull();
  });

  it("handles null audit entries, null action, and missing report_sha256 without throwing (#1465)", () => {
    const evWithNullAction = makeAuditEvent({
      chain_seq: 1,
      action: null as unknown as string,
    });
    const events = [null as unknown as EnterpriseAuditEvent, evWithNullAction];
    const chain = verifyAuditEventChain(events);
    expect(chain.valid).toBe(true);
    expect(chain.checkedEvents).toBe(1);

    const summary = evaluateAuditCompliance(events, chain, true);
    expect(summary.totalEvents).toBe(1);
    expect(summary.verdict).toBe("ZERO_EXFILTRATION_VERIFIED");

    const csv = buildAuditExportCsv(events);
    expect(csv.split("\r\n").length).toBeGreaterThanOrEqual(2);

    const html = buildComplianceHtmlCertificate({
      organizationName: "Northstar",
      report: {
        schema: "lingerx.audit.export/v1",
        org_id: "org-1",
        tenant_id: "tenant-1",
        exported_at: "2026-12-15T00:00:00Z",
        from_seq: 1,
        to_seq: 1,
        event_count: 1,
        start_prev_hash: GENESIS_PREV_HASH,
        head_event_hash: evWithNullAction.event_hash,
        report_sha256: undefined as unknown as string,
        events,
      },
      summary,
      jsonFilename: "audit.json",
    });
    expect(html).toContain("Northstar");
  });

  it("evaluates role visibility, write permissions, and privacy policy lock floors", () => {
    const baseStatus: EnterpriseStatusResponse = {
      enterprise_mode: true,
      strict_airgap: true,
      caller_role: "auditor",
      occupied_seats: 10,
      license: {
        state: "active",
        edition: "enterprise",
        effective_seat_cap: 50,
        effective_max_inference_nodes: 5,
        effective_modules: {
          sso: true,
          rbac: true,
          policy_lock: true,
          audit_export: true,
          shared_inference_pool: true,
          ldap: false,
        },
        grace_days_remaining: 0,
        allow_historical_read: true,
        allow_admin_write: true,
        allow_shared_inference: true,
        allow_audit_export: true,
        enforce_security_policy_lock: true,
        allow_license_install: true,
        observed_at: "2026-12-13T00:00:00Z",
        next_high_water_mark: "2026-12-13T00:00:00Z",
        clock_rollback_detected: false,
        clock_rollback_seconds: 0,
        warnings: [],
      },
    };

    expect(canViewEnterpriseConsole(baseStatus)).toBe(true);
    expect(isEnterpriseOwner(baseStatus)).toBe(false);
    expect(canMutateEnterpriseConsole(baseStatus)).toBe(false);
    expect(canEditEnterpriseOrganization(baseStatus)).toBe(false);
    expect(canInstallEnterpriseLicense(baseStatus)).toBe(false);

    for (const nonOwnerRole of ["admin", "security_admin"] as const) {
      const nonOwnerAdmin: EnterpriseStatusResponse = {
        ...baseStatus,
        caller_role: nonOwnerRole,
      };
      expect(isEnterpriseOwner(nonOwnerAdmin)).toBe(false);
      expect(canViewEnterpriseConsole(nonOwnerAdmin)).toBe(true);
      expect(canMutateEnterpriseConsole(nonOwnerAdmin)).toBe(true);
      expect(canEditEnterpriseOrganization(nonOwnerAdmin)).toBe(false);
      expect(canInstallEnterpriseLicense(nonOwnerAdmin)).toBe(false);
    }

    const activeOwner: EnterpriseStatusResponse = {
      ...baseStatus,
      caller_role: "owner",
    };
    expect(isEnterpriseOwner(activeOwner)).toBe(true);
    expect(canMutateEnterpriseConsole(activeOwner)).toBe(true);
    expect(canEditEnterpriseOrganization(activeOwner)).toBe(true);
    expect(canInstallEnterpriseLicense(activeOwner)).toBe(true);

    expect(
      canViewEnterpriseConsole({ ...baseStatus, caller_role: "member" }),
    ).toBe(false);
    expect(
      canViewEnterpriseConsole({ ...baseStatus, enterprise_mode: false }),
    ).toBe(false);

    const expiredOwner: EnterpriseStatusResponse = {
      ...baseStatus,
      caller_role: "owner",
      license: {
        ...baseStatus.license,
        state: "expired_readonly",
        allow_admin_write: false,
        allow_license_install: true,
      },
    };
    expect(canMutateEnterpriseConsole(expiredOwner)).toBe(false);
    expect(canEditEnterpriseOrganization(expiredOwner)).toBe(false);
    expect(canInstallEnterpriseLicense(expiredOwner)).toBe(true);

    const policy: EnterpriseSecurityPolicy = {
      org_id: "org-1",
      tenant_id: "tenant-1",
      policy_version: 4,
      airgap_zero_egress: true,
      block_public_cloud_models: true,
      allowed_model_providers: ["omlx"],
      allowed_egress_cidrs: [],
      allow_external_mcp: false,
      allowed_mcp_servers: [],
      allow_web_search: false,
      allow_mobile_relay: false,
      allow_skill_external_install: false,
      require_sso_login: true,
      max_session_ttl_hours: 24,
      audit_retention_days: 365,
      dlp_redact_secrets: true,
      locked_fields: ["privacy_mode", "airgap_zero_egress"],
      custom_rules: {
        privacy_airlock_locked: true,
        privacy_min_mode: "strict",
        privacy_required_block_categories: ["PRIVATE_KEY", "CONTRACT"],
        privacy_org_glossary: [{ term: "Project Titan", category: "COMPANY" }],
        privacy_disallow_cloud_override: true,
      },
      updated_at: "2026-12-13T00:00:00Z",
    };

    const lock = extractEffectivePrivacyPolicyLock(policy);
    expect(lock?.active).toBe(true);
    expect(lock?.minMode).toBe("strict");
    expect(lock?.orgGlossary).toHaveLength(1);
    expect(isPrivacyModeAllowedByOrgFloor("standard", "strict")).toBe(false);
    expect(isPrivacyModeAllowedByOrgFloor("strict", "strict")).toBe(true);
  });
});
