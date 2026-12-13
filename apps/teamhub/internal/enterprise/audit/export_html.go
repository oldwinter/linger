package audit

import (
	"bytes"
	"fmt"
	"html/template"
	"sort"
	"strings"
)

// HTMLExportOptions configures ExportHTML.
type HTMLExportOptions struct {
	// ReportFilename overrides the filename placeholder shown in the offline
	// verification footer command ("lingerx-license-tool verify-audit --file <file>").
	// Defaults to "<report.json>" when empty.
	ReportFilename string
}

type htmlCategoryRow struct {
	Category string
	Count    int
}

type htmlEventRow struct {
	Seq                int64
	OccurredAt         string
	EventType          string
	ActorID            string
	Action             string
	Outcome            string
	DomainClass        string
	TargetHost         string
	BytesSent          int64
	CloudTokens        int64
	RedactedTotal      int
	RedactedCategories string
	AirgapLocked       bool
	EventHashShort     string
}

type htmlTemplateData struct {
	Report            ComplianceReport
	GeneratedAt       string
	WindowStart       string
	WindowEnd         string
	VerdictLabel      string
	VerdictClass      string
	ChainStatusLabel  string
	AirgapStatusLabel string
	VerifierCommand   string
	CategoryRows      []htmlCategoryRow
	EventRows         []htmlEventRow
}

var complianceHTMLTemplate = template.Must(template.New("compliance-certificate").Parse(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LingerX Enterprise Compliance Certificate - {{.Report.ReportMeta.ReportID}}</title>
<style>
:root {
  --ink: #111827;
  --muted: #4b5563;
  --border: #d1d5db;
  --surface: #f9fafb;
  --ok-bg: #ecfdf5;
  --ok-fg: #065f46;
  --ok-bd: #10b981;
  --warn-bg: #fffbeb;
  --warn-fg: #92400e;
  --warn-bd: #f59e0b;
  --bad-bg: #fef2f2;
  --bad-fg: #991b1b;
  --bad-bd: #ef4444;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 24px;
  color: var(--ink);
  background: #ffffff;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  font-size: 13px;
  line-height: 1.5;
}
.certificate {
  max-width: 1080px;
  margin: 0 auto;
  border: 2px solid var(--ink);
  padding: 28px 32px;
}
.header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 20px;
  border-bottom: 2px solid var(--ink);
  padding-bottom: 18px;
  margin-bottom: 20px;
}
.title {
  margin: 0 0 6px 0;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: -0.01em;
}
.subtitle {
  margin: 0;
  color: var(--muted);
  font-size: 13px;
}
.seal {
  flex-shrink: 0;
  border: 3px double currentColor;
  border-radius: 6px;
  padding: 10px 16px;
  text-align: center;
  min-width: 240px;
}
.seal-ok { background: var(--ok-bg); color: var(--ok-fg); border-color: var(--ok-bd); }
.seal-warn { background: var(--warn-bg); color: var(--warn-fg); border-color: var(--warn-bd); }
.seal-bad { background: var(--bad-bg); color: var(--bad-fg); border-color: var(--bad-bd); }
.seal-label {
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
}
.seal-verdict {
  font-size: 13px;
  font-weight: 800;
  margin-top: 4px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
.meta-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  padding: 12px 16px;
  margin-bottom: 20px;
}
.meta-item dt {
  font-size: 11px;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.meta-item dd {
  margin: 2px 0 0 0;
  font-weight: 600;
  word-break: break-word;
}
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 20px;
}
.kpi-card {
  border: 1px solid var(--border);
  padding: 12px;
  background: #ffffff;
}
.kpi-label {
  font-size: 11px;
  color: var(--muted);
  text-transform: uppercase;
}
.kpi-value {
  font-size: 18px;
  font-weight: 700;
  margin-top: 4px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
h2 {
  font-size: 15px;
  margin: 20px 0 8px 0;
  border-bottom: 1px solid var(--border);
  padding-bottom: 4px;
}
.proof-box {
  background: var(--surface);
  border: 1px solid var(--border);
  padding: 12px 16px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  word-break: break-all;
}
.proof-row { margin: 4px 0; }
.proof-key { color: var(--muted); display: inline-block; min-width: 140px; }
.table-wrap {
  width: 100%;
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  margin-top: 8px;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11.5px;
}
th, td {
  border: 1px solid var(--border);
  padding: 6px 8px;
  text-align: left;
  vertical-align: top;
  word-break: break-word;
}
th {
  background: var(--surface);
  font-weight: 700;
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
.signoff {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 20px;
  margin-top: 24px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}
.signoff-line {
  border-bottom: 1px solid var(--ink);
  height: 28px;
  margin-bottom: 4px;
}
.signoff-caption {
  font-size: 11px;
  color: var(--muted);
}
.footer {
  margin-top: 24px;
  padding: 12px 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  font-size: 12px;
}
.footer code {
  display: block;
  margin-top: 6px;
  padding: 8px 10px;
  background: #ffffff;
  border: 1px solid var(--border);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  word-break: break-all;
}
@media (max-width: 720px) {
  body { padding: 12px; }
  .certificate { padding: 16px; }
  .seal { min-width: 0; width: 100%; }
  .meta-grid, .kpi-grid, .signoff { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media print {
  @page { size: A4 landscape; margin: 12mm; }
  body { padding: 0; font-size: 11px; }
  .certificate { border-width: 1.5px; padding: 16px 20px; max-width: none; }
  .table-wrap { overflow: visible; }
  .seal, .meta-grid, .kpi-card, .proof-box, .signoff, .footer {
    break-inside: avoid;
    page-break-inside: avoid;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  thead { display: table-header-group; }
  tr { break-inside: avoid; page-break-inside: avoid; }
}
</style>
</head>
<body>
<main class="certificate">
  <header class="header">
    <div>
      <h1 class="title">LingerX Enterprise Compliance &amp; Zero-Exfiltration Certificate</h1>
      <p class="subtitle">Tamper-Evident SHA-256 Audit Ledger Attestation (Zero-Plaintext Compliance Record)</p>
    </div>
    <div class="seal {{.VerdictClass}}" role="status" aria-label="Compliance Verdict">
      <div class="seal-label">Official Compliance Verdict</div>
      <div class="seal-verdict">{{.Report.Summary.Verdict}}</div>
      <div class="seal-label">{{.VerdictLabel}}</div>
    </div>
  </header>

  <dl class="meta-grid">
    <div class="meta-item"><dt>Report ID</dt><dd class="mono">{{.Report.ReportMeta.ReportID}}</dd></div>
    <div class="meta-item"><dt>Organization</dt><dd>{{if .Report.ReportMeta.OrganizationName}}{{.Report.ReportMeta.OrganizationName}}{{else}}{{.Report.ReportMeta.TenantID}}{{end}}</dd></div>
    <div class="meta-item"><dt>Tenant ID</dt><dd class="mono">{{.Report.ReportMeta.TenantID}}</dd></div>
    <div class="meta-item"><dt>Window Start (UTC)</dt><dd class="mono">{{.WindowStart}}</dd></div>
    <div class="meta-item"><dt>Window End (UTC)</dt><dd class="mono">{{.WindowEnd}}</dd></div>
    <div class="meta-item"><dt>Generated At (UTC)</dt><dd class="mono">{{.GeneratedAt}}</dd></div>
    <div class="meta-item"><dt>Policy Version</dt><dd class="mono">{{.Report.ReportMeta.PolicyVersion}}</dd></div>
    <div class="meta-item"><dt>Chain Integrity</dt><dd class="mono">{{.ChainStatusLabel}}</dd></div>
    <div class="meta-item"><dt>Airgap Continuity</dt><dd class="mono">{{.AirgapStatusLabel}}</dd></div>
  </dl>

  <section class="kpi-grid" aria-label="Executive Summary">
    <div class="kpi-card">
      <div class="kpi-label">Internet Bytes Sent</div>
      <div class="kpi-value">{{.Report.Summary.InternetBytesSent}}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Cloud Tokens Consumed</div>
      <div class="kpi-value">{{.Report.Summary.CloudTokens}}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Private LAN / Loopback Bytes</div>
      <div class="kpi-value">{{.Report.Summary.PrivateLANBytesSent}} / {{.Report.Summary.LoopbackBytesSent}}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Local / Pool Tokens</div>
      <div class="kpi-value">{{.Report.Summary.LocalTokens}} / {{.Report.Summary.PoolTokens}}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Audited Events</div>
      <div class="kpi-value">{{.Report.Summary.TotalEvents}}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Blocked Egress Attempts</div>
      <div class="kpi-value">{{.Report.Summary.BlockedEgressCount}}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Allowlisted Egress Bytes</div>
      <div class="kpi-value">{{.Report.Summary.AllowlistedBytesSent}}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Entities Redacted</div>
      <div class="kpi-value">{{.Report.Summary.TotalRedacted}}</div>
    </div>
  </section>

  {{if not .Report.Summary.ChainVerified}}
  <section class="proof-box" aria-label="Integrity Violation">
    <div class="proof-row"><span class="proof-key">First Invalid Seq:</span> {{.Report.Summary.FirstInvalidSeq}}</div>
    <div class="proof-row"><span class="proof-key">Verification Error:</span> {{.Report.Summary.VerificationError}}</div>
  </section>
  {{end}}

  <h2>Cryptographic Integrity Proof</h2>
  <section class="proof-box" aria-label="Cryptographic Integrity Proof">
    <div class="proof-row"><span class="proof-key">Hash Algorithm:</span> {{.Report.IntegrityProof.HashAlgorithm}}</div>
    <div class="proof-row"><span class="proof-key">Sequence Range:</span> {{.Report.IntegrityProof.FirstSeq}} .. {{.Report.IntegrityProof.LastSeq}} ({{.Report.IntegrityProof.EventCount}} events)</div>
    <div class="proof-row"><span class="proof-key">First Prev Hash:</span> {{.Report.IntegrityProof.FirstPrevHash}}</div>
    <div class="proof-row"><span class="proof-key">Head Hash:</span> {{.Report.IntegrityProof.HeadHash}}</div>
  </section>

  {{if .CategoryRows}}
  <h2>Sensitive Entity Redaction Breakdown (Counts Only)</h2>
  <div class="table-wrap">
  <table>
    <thead>
      <tr><th>Category</th><th>Redacted Count</th></tr>
    </thead>
    <tbody>
      {{range .CategoryRows}}
      <tr><td class="mono">{{.Category}}</td><td class="mono">{{.Count}}</td></tr>
      {{end}}
    </tbody>
  </table>
  </div>
  {{end}}

  <h2>Audited Event Ledger</h2>
  <div class="table-wrap">
  <table>
    <thead>
      <tr>
        <th>Seq</th>
        <th>Occurred At (UTC)</th>
        <th>Type</th>
        <th>Actor</th>
        <th>Action / Outcome</th>
        <th>Domain Class</th>
        <th>Target Host</th>
        <th>Bytes Sent</th>
        <th>Cloud Tokens</th>
        <th>Redacted</th>
        <th>Airgap</th>
        <th>Event SHA-256</th>
      </tr>
    </thead>
    <tbody>
      {{if .EventRows}}
      {{range .EventRows}}
      <tr>
        <td class="mono">{{.Seq}}</td>
        <td class="mono">{{.OccurredAt}}</td>
        <td class="mono">{{.EventType}}</td>
        <td>{{.ActorID}}</td>
        <td>{{.Action}} ({{.Outcome}})</td>
        <td class="mono">{{.DomainClass}}</td>
        <td class="mono">{{.TargetHost}}</td>
        <td class="mono">{{.BytesSent}}</td>
        <td class="mono">{{.CloudTokens}}</td>
        <td class="mono">{{.RedactedTotal}}{{if .RedactedCategories}} [{{.RedactedCategories}}]{{end}}</td>
        <td class="mono">{{if .AirgapLocked}}LOCKED{{else}}OPEN{{end}}</td>
        <td class="mono">{{.EventHashShort}}</td>
      </tr>
      {{end}}
      {{else}}
      <tr><td colspan="12">No audit events recorded in this reporting window.</td></tr>
      {{end}}
    </tbody>
  </table>
  </div>

  <section class="signoff" aria-label="Compliance Sign-Off">
    <div>
      <div class="signoff-line"></div>
      <div class="signoff-caption">Compliance Officer Signature</div>
    </div>
    <div>
      <div class="signoff-line"></div>
      <div class="signoff-caption">Security Administrator Signature</div>
    </div>
    <div>
      <div class="signoff-line"></div>
      <div class="signoff-caption">Attestation Date (UTC)</div>
    </div>
  </section>

  <footer class="footer">
    <strong>Offline Cryptographic Verification Instructions:</strong>
    Verify the companion JSON audit export offline without network access using the LingerX license &amp; audit verifier CLI:
    <code>{{.VerifierCommand}}</code>
  </footer>
</main>
</body>
</html>
`))

// ExportHTML renders a self-contained, zero-external-resource printable HTML
// compliance certificate with embedded @media print seal styling, automatic
// html/template XSS escaping, and offline verification instructions.
func ExportHTML(report ComplianceReport, opts HTMLExportOptions) ([]byte, error) {
	if report.IntegrityProof.HashAlgorithm == "" {
		report.IntegrityProof.HashAlgorithm = HashAlgorithmSHA256
	}

	verdictClass := "seal-warn"
	verdictLabel := "Controlled Egress"
	switch report.Summary.Verdict {
	case VerdictZeroExfiltrationVerified:
		verdictClass = "seal-ok"
		verdictLabel = "Zero Data Exfiltration Verified"
	case VerdictChainIntegrityViolation:
		verdictClass = "seal-bad"
		verdictLabel = "Tamper / Chain Integrity Violation"
	}

	chainStatus := "VERIFIED"
	if !report.Summary.ChainVerified {
		chainStatus = fmt.Sprintf("VIOLATION (seq %d)", report.Summary.FirstInvalidSeq)
	}
	airgapStatus := "CONTINUOUS"
	if !report.Summary.AirgapLockContinuous {
		airgapStatus = "NOT_CONTINUOUS"
	}

	filename := strings.TrimSpace(opts.ReportFilename)
	if filename == "" {
		filename = "<report.json>"
	}
	verifierCmd := fmt.Sprintf("lingerx-license-tool verify-audit --file %s", filename)

	catKeys := make([]string, 0, len(report.Summary.RedactedCategoryCounts))
	for k := range report.Summary.RedactedCategoryCounts {
		catKeys = append(catKeys, k)
	}
	sort.Strings(catKeys)
	catRows := make([]htmlCategoryRow, 0, len(catKeys))
	for _, k := range catKeys {
		catRows = append(catRows, htmlCategoryRow{
			Category: k,
			Count:    report.Summary.RedactedCategoryCounts[k],
		})
	}

	evRows := make([]htmlEventRow, 0, len(report.Events))
	for _, ev := range report.Events {
		shortHash := ev.EventHash
		if len(shortHash) > 16 {
			shortHash = shortHash[:16] + "..."
		}
		evRows = append(evRows, htmlEventRow{
			Seq:                ev.Seq,
			OccurredAt:         formatTimestampUTC(ev.OccurredAt),
			EventType:          string(ev.EventType),
			ActorID:            ev.ActorID,
			Action:             ev.Action,
			Outcome:            ev.Outcome,
			DomainClass:        string(ev.DomainClass),
			TargetHost:         ev.TargetHost,
			BytesSent:          ev.BytesSent,
			CloudTokens:        ev.CloudTokens,
			RedactedTotal:      ev.RedactedTotal,
			RedactedCategories: formatCategoryCounts(ev.RedactedCategoryCounts),
			AirgapLocked:       ev.AirgapLocked,
			EventHashShort:     shortHash,
		})
	}

	data := htmlTemplateData{
		Report:            report,
		GeneratedAt:       formatTimestampUTC(report.ReportMeta.GeneratedAt),
		WindowStart:       formatTimestampUTC(report.ReportMeta.WindowStart),
		WindowEnd:         formatTimestampUTC(report.ReportMeta.WindowEnd),
		VerdictLabel:      verdictLabel,
		VerdictClass:      verdictClass,
		ChainStatusLabel:  chainStatus,
		AirgapStatusLabel: airgapStatus,
		VerifierCommand:   verifierCmd,
		CategoryRows:      catRows,
		EventRows:         evRows,
	}

	var buf bytes.Buffer
	if err := complianceHTMLTemplate.Execute(&buf, data); err != nil {
		return nil, fmt.Errorf("render compliance HTML certificate: %w", err)
	}
	return buf.Bytes(), nil
}
