import type {
  EnterpriseAuditEvent,
  EnterpriseAuditExportReport,
  EnterpriseLicenseEnvelope,
} from "./enterprise-discovery";

export const GENESIS_PREV_HASH = "0".repeat(64);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
const MAX_REGEX_PATTERN_LEN = 256;
const MAX_REPEAT_BOUND = 100;
const EMPTY_MATCH_PROBES = ["", "a", "1", "a1 ", "\n", "a\nb"] as const;

export type ComplianceVerdict =
  | "ZERO_EXFILTRATION_VERIFIED"
  | "CONTROLLED_EGRESS_COMPLIANT"
  | "CHAIN_INTEGRITY_VIOLATION";

export interface AuditChainVerification {
  valid: boolean;
  checkedEvents: number;
  firstSeq: number;
  lastSeq: number;
  headHash: string;
  firstInvalidSeq: number | null;
  reason: string | null;
}

export interface AuditComplianceSummary {
  verdict: ComplianceVerdict;
  chainVerified: boolean;
  totalEvents: number;
  localTokens: number;
  poolTokens: number;
  cloudTokens: number;
  internetBytesSent: number;
  allowlistedBytesSent: number;
  privateLanBytesSent: number;
  blockedEgressCount: number;
  totalRedacted: number;
  airgapLockContinuous: boolean;
  verdictReasons: string[];
}

export interface RegexValidationResult {
  valid: boolean;
  errorCode:
    | "empty"
    | "too_long"
    | "unsupported_re2"
    | "invalid_syntax"
    | "matches_empty"
    | "repeat_too_large"
    | null;
  matches: string[];
}

export interface ParsedLicenseEnvelopePreview {
  envelope: EnterpriseLicenseEnvelope;
  payloadPreview: {
    license_id?: string;
    customer_name?: string;
    edition?: string;
    seat_cap?: number;
    expires_at?: string;
  } | null;
}

function readMetaNumber(
  metadata: Record<string, unknown> | undefined,
  key: string,
): number {
  const value = metadata?.[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function readMetaString(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string {
  const value = metadata?.[key];
  return typeof value === "string" ? value : "";
}

function readMetaBoolean(
  metadata: Record<string, unknown> | undefined,
  key: string,
  fallback: boolean,
): boolean {
  const value = metadata?.[key];
  return typeof value === "boolean" ? value : fallback;
}

/**
 * Verifies sequence contiguity, SHA-256 hex formatting, and prev_hash linkage
 * across a slice of EnterpriseAuditEvent records sorted by chain_seq ascending.
 */
export function verifyAuditEventChain(
  events: readonly (EnterpriseAuditEvent | null | undefined)[],
  options: { requireGenesis?: boolean; expectedStartPrevHash?: string } = {},
): AuditChainVerification {
  const validEvents = Array.isArray(events)
    ? events.filter(
        (entry): entry is EnterpriseAuditEvent =>
          Boolean(entry) && typeof entry === "object",
      )
    : [];
  if (validEvents.length === 0) {
    return {
      valid: true,
      checkedEvents: 0,
      firstSeq: 0,
      lastSeq: 0,
      headHash: options.expectedStartPrevHash ?? GENESIS_PREV_HASH,
      firstInvalidSeq: null,
      reason: null,
    };
  }

  const ordered = [...validEvents].sort((a, b) => a.chain_seq - b.chain_seq);
  const first = ordered[0]!;

  if (options.requireGenesis) {
    if (first.chain_seq !== 1) {
      return {
        valid: false,
        checkedEvents: 0,
        firstSeq: first.chain_seq,
        lastSeq: ordered[ordered.length - 1]!.chain_seq,
        headHash: "",
        firstInvalidSeq: first.chain_seq,
        reason: "genesis_seq_mismatch",
      };
    }
    if (first.prev_hash !== GENESIS_PREV_HASH) {
      return {
        valid: false,
        checkedEvents: 0,
        firstSeq: first.chain_seq,
        lastSeq: ordered[ordered.length - 1]!.chain_seq,
        headHash: "",
        firstInvalidSeq: first.chain_seq,
        reason: "genesis_prev_hash_mismatch",
      };
    }
  } else if (
    options.expectedStartPrevHash &&
    first.prev_hash !== options.expectedStartPrevHash
  ) {
    return {
      valid: false,
      checkedEvents: 0,
      firstSeq: first.chain_seq,
      lastSeq: ordered[ordered.length - 1]!.chain_seq,
      headHash: "",
      firstInvalidSeq: first.chain_seq,
      reason: "anchor_prev_hash_mismatch",
    };
  }

  for (let i = 0; i < ordered.length; i += 1) {
    const ev = ordered[i]!;
    if (
      typeof ev.prev_hash !== "string" ||
      typeof ev.event_hash !== "string" ||
      !SHA256_HEX_RE.test(ev.prev_hash) ||
      !SHA256_HEX_RE.test(ev.event_hash)
    ) {
      return {
        valid: false,
        checkedEvents: i,
        firstSeq: first.chain_seq,
        lastSeq: ordered[ordered.length - 1]!.chain_seq,
        headHash: i > 0 ? ordered[i - 1]!.event_hash : "",
        firstInvalidSeq: ev.chain_seq,
        reason: "invalid_hash_format",
      };
    }
    if (i > 0) {
      const prev = ordered[i - 1]!;
      if (ev.chain_seq !== prev.chain_seq + 1) {
        return {
          valid: false,
          checkedEvents: i,
          firstSeq: first.chain_seq,
          lastSeq: ordered[ordered.length - 1]!.chain_seq,
          headHash: prev.event_hash,
          firstInvalidSeq: ev.chain_seq,
          reason: "sequence_gap",
        };
      }
      if (ev.prev_hash !== prev.event_hash) {
        return {
          valid: false,
          checkedEvents: i,
          firstSeq: first.chain_seq,
          lastSeq: ordered[ordered.length - 1]!.chain_seq,
          headHash: prev.event_hash,
          firstInvalidSeq: ev.chain_seq,
          reason: "prev_hash_mismatch",
        };
      }
    }
  }

  const last = ordered[ordered.length - 1]!;
  return {
    valid: true,
    checkedEvents: ordered.length,
    firstSeq: first.chain_seq,
    lastSeq: last.chain_seq,
    headHash: last.event_hash,
    firstInvalidSeq: null,
    reason: null,
  };
}

/**
 * Evaluates zero-exfiltration compliance metrics and formal verdict over audit
 * events, mirroring TeamHub's audit.EvaluateCompliance rules.
 */
export function evaluateAuditCompliance(
  events: readonly (EnterpriseAuditEvent | null | undefined)[],
  chain: AuditChainVerification,
  airgapLockedBaseline: boolean,
): AuditComplianceSummary {
  const validEvents = Array.isArray(events)
    ? events.filter(
        (entry): entry is EnterpriseAuditEvent =>
          Boolean(entry) && typeof entry === "object",
      )
    : [];
  let localTokens = 0;
  let poolTokens = 0;
  let cloudTokens = 0;
  let internetBytesSent = 0;
  let allowlistedBytesSent = 0;
  let privateLanBytesSent = 0;
  let blockedEgressCount = 0;
  let totalRedacted = 0;
  let airgapLockContinuous =
    validEvents.length === 0 ? airgapLockedBaseline : true;

  for (const ev of validEvents) {
    const meta = ev.metadata;
    const airgapLocked = readMetaBoolean(
      meta,
      "airgap_locked",
      airgapLockedBaseline,
    );
    if (!airgapLocked) {
      airgapLockContinuous = false;
    }
    const lowerAction =
      typeof ev.action === "string" ? ev.action.toLowerCase() : "";
    if (lowerAction === "airgap.disable" || lowerAction === "airgap.unlock") {
      airgapLockContinuous = false;
    }

    const domainClass = readMetaString(meta, "domain_class");
    const bytesSent = readMetaNumber(meta, "bytes_sent");
    const isBlocked =
      ev.outcome === "denied" ||
      readMetaString(meta, "egress_outcome").toLowerCase() === "blocked";

    if (domainClass === "internet" || domainClass === "metadata_blocked") {
      internetBytesSent += bytesSent;
      if (isBlocked) blockedEgressCount += 1;
    } else if (domainClass === "allowlisted") {
      allowlistedBytesSent += bytesSent;
      if (isBlocked) blockedEgressCount += 1;
    } else if (domainClass === "private_lan") {
      privateLanBytesSent += bytesSent;
      if (isBlocked) blockedEgressCount += 1;
    }

    localTokens += readMetaNumber(meta, "local_tokens");
    poolTokens += readMetaNumber(meta, "pool_tokens");
    cloudTokens += readMetaNumber(meta, "cloud_tokens");
    totalRedacted += readMetaNumber(meta, "redacted_total");
  }

  if (!chain.valid) {
    return {
      verdict: "CHAIN_INTEGRITY_VIOLATION",
      chainVerified: false,
      totalEvents: validEvents.length,
      localTokens,
      poolTokens,
      cloudTokens,
      internetBytesSent,
      allowlistedBytesSent,
      privateLanBytesSent,
      blockedEgressCount,
      totalRedacted,
      airgapLockContinuous,
      verdictReasons: [
        `chain_integrity_violation:${chain.reason ?? "invalid"}`,
      ],
    };
  }

  const reasons: string[] = [];
  if (internetBytesSent > 0) reasons.push("internet_bytes_sent_nonzero");
  if (allowlistedBytesSent > 0)
    reasons.push("allowlisted_egress_bytes_nonzero");
  if (cloudTokens > 0) reasons.push("cloud_tokens_nonzero");
  if (!airgapLockContinuous) reasons.push("airgap_lock_not_continuous");

  const verdict: ComplianceVerdict =
    reasons.length === 0
      ? "ZERO_EXFILTRATION_VERIFIED"
      : "CONTROLLED_EGRESS_COMPLIANT";

  return {
    verdict,
    chainVerified: true,
    totalEvents: validEvents.length,
    localTokens,
    poolTokens,
    cloudTokens,
    internetBytesSent,
    allowlistedBytesSent,
    privateLanBytesSent,
    blockedEgressCount,
    totalRedacted,
    airgapLockContinuous,
    verdictReasons:
      reasons.length === 0
        ? ["zero_internet_egress_zero_cloud_tokens_continuous_airgap"]
        : reasons,
  };
}

/**
 * Neutralizes spreadsheet formula injection (CSV Injection / DDE) matching
 * TeamHub audit.SanitizeCSVCell.
 */
export function sanitizeCsvCell(cell: string): string {
  if (!cell) return "";
  const first = cell[0]!;
  if (
    first === "=" ||
    first === "+" ||
    first === "-" ||
    first === "@" ||
    first === "\t" ||
    first === "\r" ||
    first === "\n"
  ) {
    return `'${cell}`;
  }
  const trimmedLeft = cell.replace(/^ +/u, "");
  if (trimmedLeft.length > 0) {
    const lead = trimmedLeft[0]!;
    if (lead === "=" || lead === "+" || lead === "-" || lead === "@") {
      return `'${cell}`;
    }
  }
  return cell;
}

function escapeCsvField(raw: string): string {
  const safe = sanitizeCsvCell(raw);
  if (/[",\r\n]/u.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export function buildAuditExportCsv(
  events: readonly (EnterpriseAuditEvent | null | undefined)[],
): string {
  const headers = [
    "chain_seq",
    "occurred_at",
    "category",
    "action",
    "outcome",
    "severity",
    "actor_email",
    "actor_role",
    "target_type",
    "target_id",
    "domain_class",
    "bytes_sent",
    "local_tokens",
    "pool_tokens",
    "cloud_tokens",
    "redacted_total",
    "prev_hash",
    "event_hash",
  ];
  const rows: string[] = [headers.join(",")];
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || typeof ev !== "object") continue;
    const meta = ev.metadata;
    const cols = [
      String(ev.chain_seq ?? ""),
      ev.occurred_at ?? "",
      ev.category ?? "",
      ev.action ?? "",
      ev.outcome ?? "",
      ev.severity ?? "",
      ev.actor_email ?? ev.actor_account_id ?? "",
      ev.actor_role ?? "",
      ev.target_type ?? "",
      ev.target_id ?? "",
      readMetaString(meta, "domain_class"),
      String(readMetaNumber(meta, "bytes_sent")),
      String(readMetaNumber(meta, "local_tokens")),
      String(readMetaNumber(meta, "pool_tokens")),
      String(readMetaNumber(meta, "cloud_tokens")),
      String(readMetaNumber(meta, "redacted_total")),
      ev.prev_hash ?? "",
      ev.event_hash ?? "",
    ];
    rows.push(cols.map(escapeCsvField).join(","));
  }
  return `${rows.join("\r\n")}\r\n`;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function buildOfflineAuditVerifyCommand(filename: string): string {
  return `lingerx-license-tool verify-audit --file ${filename}`;
}

export function buildComplianceHtmlCertificate(input: {
  organizationName: string;
  report: EnterpriseAuditExportReport;
  summary: AuditComplianceSummary;
  jsonFilename: string;
}): string {
  const { organizationName, report, summary, jsonFilename } = input;
  const sealClass =
    summary.verdict === "ZERO_EXFILTRATION_VERIFIED"
      ? "seal-ok"
      : summary.verdict === "CONTROLLED_EGRESS_COMPLIANT"
        ? "seal-warn"
        : "seal-bad";
  const verifyCmd = buildOfflineAuditVerifyCommand(jsonFilename);
  const safeEvents = Array.isArray(report.events)
    ? report.events.filter(
        (entry): entry is EnterpriseAuditEvent =>
          Boolean(entry) && typeof entry === "object",
      )
    : [];
  const rowsHtml = safeEvents
    .map(
      (ev) => `<tr>
<td>${escapeHtml(String(ev.chain_seq ?? ""))}</td>
<td>${escapeHtml(ev.occurred_at ?? "")}</td>
<td>${escapeHtml(ev.category ?? "")}</td>
<td>${escapeHtml(ev.action ?? "")}</td>
<td>${escapeHtml(ev.outcome ?? "")}</td>
<td>${escapeHtml(ev.actor_email ?? ev.actor_account_id ?? "-")}</td>
<td><code>${escapeHtml((ev.event_hash ?? "").slice(0, 16))}</code></td>
</tr>`,
    )
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LingerX Enterprise Compliance Certificate</title>
<style>
* { box-sizing: border-box; }
body { margin: 0; padding: 24px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #111827; background: #ffffff; font-size: 13px; line-height: 1.5; }
.certificate { max-width: 1040px; margin: 0 auto; border: 2px solid #111827; padding: 28px 32px; }
.header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 2px solid #111827; padding-bottom: 16px; margin-bottom: 18px; }
.seal { border: 3px double currentColor; border-radius: 6px; padding: 10px 14px; text-align: center; min-width: 240px; max-width: 100%; font-family: ui-monospace, monospace; font-weight: 700; }
.seal-ok { background: #ecfdf5; color: #065f46; border-color: #10b981; }
.seal-warn { background: #fffbeb; color: #92400e; border-color: #f59e0b; }
.seal-bad { background: #fef2f2; color: #991b1b; border-color: #ef4444; }
.grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin: 16px 0; }
.kpi { border: 1px solid #d1d5db; padding: 10px 12px; min-width: 0; }
.kpi-label { font-size: 11px; color: #4b5563; text-transform: uppercase; }
.kpi-val { font-size: 16px; font-weight: 700; font-family: ui-monospace, monospace; overflow-wrap: anywhere; }
.table-wrap { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; margin-top: 12px; }
table { width: 100%; border-collapse: collapse; font-size: 12px; }
th, td { border: 1px solid #d1d5db; padding: 6px 8px; text-align: left; }
th { background: #f9fafb; }
.footer { margin-top: 20px; padding-top: 12px; border-top: 1px solid #d1d5db; font-size: 12px; color: #4b5563; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; word-break: break-all; }
@media (max-width: 720px) { body { padding: 12px; } .certificate { padding: 16px; } .seal { min-width: 0; width: 100%; } .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media print { body { padding: 0; } .certificate { border-width: 1px; } .table-wrap { overflow: visible; } }
</style>
</head>
<body>
<div class="certificate">
  <div class="header">
    <div>
      <h1 style="margin:0 0 4px 0;font-size:20px;">LingerX Enterprise Compliance Certificate</h1>
      <p style="margin:0;color:#4b5563;">Organization: <strong>${escapeHtml(organizationName)}</strong> &middot; Exported ${escapeHtml(report.exported_at)}</p>
      <p style="margin:4px 0 0 0;color:#4b5563;">Schema: <code>${escapeHtml(report.schema)}</code> &middot; Seq ${escapeHtml(String(report.from_seq))}..${escapeHtml(String(report.to_seq))} (${escapeHtml(String(report.event_count))} events)</p>
    </div>
    <div class="seal ${sealClass}">
      <div style="font-size:10px;letter-spacing:0.08em;">COMPLIANCE VERDICT</div>
      <div style="margin-top:4px;font-size:12px;">${escapeHtml(summary.verdict)}</div>
    </div>
  </div>
  <div class="grid">
    <div class="kpi"><div class="kpi-label">Local + Pool Tokens</div><div class="kpi-val">${escapeHtml(String(summary.localTokens + summary.poolTokens))}</div></div>
    <div class="kpi"><div class="kpi-label">Cloud Tokens</div><div class="kpi-val">${escapeHtml(String(summary.cloudTokens))}</div></div>
    <div class="kpi"><div class="kpi-label">Internet Egress Bytes</div><div class="kpi-val">${escapeHtml(String(summary.internetBytesSent))}</div></div>
    <div class="kpi"><div class="kpi-label">SHA-256 Chain</div><div class="kpi-val">${summary.chainVerified ? "VERIFIED" : "VIOLATION"}</div></div>
  </div>
  <p><strong>Report SHA-256:</strong> <code>${escapeHtml(report.report_sha256 ?? "")}</code><br>
  <strong>Head Event Hash:</strong> <code>${escapeHtml(report.head_event_hash ?? "")}</code></p>
  <div class="table-wrap">
  <table>
    <thead><tr><th>Seq</th><th>Timestamp (UTC)</th><th>Category</th><th>Action</th><th>Outcome</th><th>Actor</th><th>Event Hash</th></tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table>
  </div>
  <div class="footer">
    <strong>Offline cryptographic verification:</strong> <code>${escapeHtml(verifyCmd)}</code>
  </div>
</div>
</body>
</html>`;
}

/**
 * Validates a custom regex pattern against Go RE2 linear-time constraints and
 * tests it against an optional sample text.
 */
export function validateRe2RegexRule(
  pattern: string,
  sampleText: string,
): RegexValidationResult {
  if (!pattern.trim()) {
    return { valid: false, errorCode: "empty", matches: [] };
  }
  if (pattern.length > MAX_REGEX_PATTERN_LEN) {
    return { valid: false, errorCode: "too_long", matches: [] };
  }
  // Go RE2 rejects lookarounds and backreferences to guarantee linear time.
  if (/\(\?[=!<]|\\[1-9]\b/u.test(pattern)) {
    return { valid: false, errorCode: "unsupported_re2", matches: [] };
  }
  for (const repeatMatch of pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/gu)) {
    const min = Number(repeatMatch[1]);
    const max = repeatMatch[2] ? Number(repeatMatch[2]) : min;
    if (min > MAX_REPEAT_BOUND || max > MAX_REPEAT_BOUND) {
      return { valid: false, errorCode: "repeat_too_large", matches: [] };
    }
  }
  let compiled: RegExp;
  try {
    compiled = new RegExp(pattern, "gu");
  } catch {
    return { valid: false, errorCode: "invalid_syntax", matches: [] };
  }

  for (const probe of EMPTY_MATCH_PROBES) {
    compiled.lastIndex = 0;
    const hit = compiled.exec(probe);
    if (hit && hit[0].length === 0) {
      return { valid: false, errorCode: "matches_empty", matches: [] };
    }
  }

  const matches: string[] = [];
  if (sampleText) {
    compiled.lastIndex = 0;
    let hit: RegExpExecArray | null;
    while ((hit = compiled.exec(sampleText)) !== null && matches.length < 25) {
      if (hit[0].length === 0) break;
      matches.push(hit[0]);
    }
  }

  return { valid: true, errorCode: null, matches };
}

/**
 * Parses a raw `.lingerx-license` JSON envelope string and extracts a safe
 * metadata preview from its base64 payload.
 */
export function parseLicenseEnvelopeText(
  rawText: string,
): ParsedLicenseEnvelopePreview | null {
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    const candidate =
      parsed.envelope && typeof parsed.envelope === "object"
        ? (parsed.envelope as Record<string, unknown>)
        : parsed;
    if (
      candidate.envelope_version !== "lingerx.license/v1" ||
      typeof candidate.key_id !== "string" ||
      !candidate.key_id.trim() ||
      typeof candidate.payload_b64 !== "string" ||
      !candidate.payload_b64.trim() ||
      typeof candidate.signature_b64 !== "string" ||
      !candidate.signature_b64.trim()
    ) {
      return null;
    }

    const envelope: EnterpriseLicenseEnvelope = {
      envelope_version: "lingerx.license/v1",
      key_id: candidate.key_id.trim(),
      payload_b64: candidate.payload_b64.trim(),
      signature_b64: candidate.signature_b64.trim(),
    };

    let payloadPreview: ParsedLicenseEnvelopePreview["payloadPreview"] = null;
    try {
      const normalized = envelope.payload_b64
        .replaceAll("-", "+")
        .replaceAll("_", "/");
      const decoded = atob(normalized);
      const payload = JSON.parse(decoded) as Record<string, unknown>;
      payloadPreview = {
        license_id:
          typeof payload.license_id === "string"
            ? payload.license_id
            : undefined,
        customer_name:
          typeof payload.customer_name === "string"
            ? payload.customer_name
            : undefined,
        edition:
          typeof payload.edition === "string" ? payload.edition : undefined,
        seat_cap:
          typeof payload.seat_cap === "number" ? payload.seat_cap : undefined,
        expires_at:
          typeof payload.expires_at === "string"
            ? payload.expires_at
            : undefined,
      };
    } catch {
      payloadPreview = null;
    }

    return { envelope, payloadPreview };
  } catch {
    return null;
  }
}

export function triggerEnterpriseFileDownload(
  filename: string,
  content: string,
  mimeType: string,
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1_000);
}
