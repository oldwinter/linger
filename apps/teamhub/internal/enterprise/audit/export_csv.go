package audit

import (
	"bytes"
	"encoding/csv"
	"fmt"
	"sort"
	"strconv"
	"strings"
)

// CSVHeaders defines the exact column order emitted by ExportCSV.
var CSVHeaders = []string{
	"seq",
	"tenant_id",
	"event_id",
	"event_type",
	"occurred_at",
	"actor_id",
	"actor_role",
	"computer_id",
	"action",
	"outcome",
	"policy_version",
	"network_mode",
	"domain_class",
	"target_host",
	"model_source",
	"model_id",
	"bytes_sent",
	"bytes_received",
	"local_tokens",
	"pool_tokens",
	"cloud_tokens",
	"redacted_total",
	"redacted_categories",
	"airgap_locked",
	"prev_hash",
	"event_hash",
}

// SanitizeCSVCell neutralizes spreadsheet formula injection (CSV Injection /
// DDE attacks in Excel, LibreOffice Calc, and Google Sheets). Any cell
// beginning with '=', '+', '-', '@', '\t', '\r', or '\n' (or leading spaces
// followed by '=', '+', '-', or '@') is prefixed with a single quote "'".
func SanitizeCSVCell(cell string) string {
	if cell == "" {
		return ""
	}
	switch cell[0] {
	case '=', '+', '-', '@', '\t', '\r', '\n':
		return "'" + cell
	}
	trimmedLeft := strings.TrimLeft(cell, " ")
	if trimmedLeft != "" {
		switch trimmedLeft[0] {
		case '=', '+', '-', '@':
			return "'" + cell
		}
	}
	return cell
}

// ExportCSV renders events as RFC 4180 CSV (CRLF line endings) with Excel
// formula-injection sanitization applied to every cell.
func ExportCSV(events []AuditEvent) ([]byte, error) {
	var buf bytes.Buffer
	w := csv.NewWriter(&buf)
	w.UseCRLF = true

	if err := w.Write(CSVHeaders); err != nil {
		return nil, fmt.Errorf("write CSV header: %w", err)
	}

	for _, ev := range events {
		row := []string{
			SanitizeCSVCell(strconv.FormatInt(ev.Seq, 10)),
			SanitizeCSVCell(ev.TenantID),
			SanitizeCSVCell(ev.EventID),
			SanitizeCSVCell(string(ev.EventType)),
			SanitizeCSVCell(formatTimestampUTC(ev.OccurredAt)),
			SanitizeCSVCell(ev.ActorID),
			SanitizeCSVCell(ev.ActorRole),
			SanitizeCSVCell(ev.ComputerID),
			SanitizeCSVCell(ev.Action),
			SanitizeCSVCell(ev.Outcome),
			SanitizeCSVCell(ev.PolicyVersion),
			SanitizeCSVCell(ev.NetworkMode),
			SanitizeCSVCell(string(ev.DomainClass)),
			SanitizeCSVCell(ev.TargetHost),
			SanitizeCSVCell(ev.ModelSource),
			SanitizeCSVCell(ev.ModelID),
			SanitizeCSVCell(strconv.FormatInt(ev.BytesSent, 10)),
			SanitizeCSVCell(strconv.FormatInt(ev.BytesReceived, 10)),
			SanitizeCSVCell(strconv.FormatInt(ev.LocalTokens, 10)),
			SanitizeCSVCell(strconv.FormatInt(ev.PoolTokens, 10)),
			SanitizeCSVCell(strconv.FormatInt(ev.CloudTokens, 10)),
			SanitizeCSVCell(strconv.Itoa(ev.RedactedTotal)),
			SanitizeCSVCell(formatCategoryCounts(ev.RedactedCategoryCounts)),
			SanitizeCSVCell(strconv.FormatBool(ev.AirgapLocked)),
			SanitizeCSVCell(ev.PrevHash),
			SanitizeCSVCell(ev.EventHash),
		}
		if err := w.Write(row); err != nil {
			return nil, fmt.Errorf("write CSV row seq=%d: %w", ev.Seq, err)
		}
	}

	w.Flush()
	if err := w.Error(); err != nil {
		return nil, fmt.Errorf("flush CSV writer: %w", err)
	}
	return buf.Bytes(), nil
}

func formatCategoryCounts(counts map[string]int) string {
	if len(counts) == 0 {
		return ""
	}
	keys := make([]string, 0, len(counts))
	for k := range counts {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, fmt.Sprintf("%s=%d", k, counts[k]))
	}
	return strings.Join(parts, ";")
}
