// Command lingerx-license-tool signs and offline-verifies LingerX enterprise
// Ed25519 licenses and tamper-evident compliance audit JSON exports.
package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/audit"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

type cliIO struct {
	stdin  io.Reader
	stdout io.Writer
	stderr io.Writer
	now    func() time.Time
}

type keyBundleFile struct {
	KeyID         string `json:"key_id"`
	PublicKeyB64  string `json:"public_key_b64"`
	PrivateKeyB64 string `json:"private_key_b64,omitempty"`
}

type keygenOutput struct {
	KeyID          string `json:"key_id"`
	PublicKeyB64   string `json:"public_key_b64"`
	PrivateKeyB64  string `json:"private_key_b64,omitempty"`
	PrivateKeyPath string `json:"private_key_path,omitempty"`
	PublicKeyPath  string `json:"public_key_path,omitempty"`
}

type verifyOutput struct {
	Valid         bool              `json:"valid"`
	PayloadSHA256 string            `json:"payload_sha256,omitempty"`
	Envelope      *license.Envelope `json:"envelope,omitempty"`
	Payload       *license.Payload  `json:"payload,omitempty"`
	Decision      *license.Decision `json:"decision,omitempty"`
	Error         string            `json:"error,omitempty"`
}

func main() {
	code := run(os.Args[1:], cliIO{
		stdin:  os.Stdin,
		stdout: os.Stdout,
		stderr: os.Stderr,
		now:    func() time.Time { return time.Now().UTC() },
	})
	os.Exit(code)
}

func run(args []string, ioCfg cliIO) int {
	if len(args) == 0 {
		printUsage(ioCfg.stderr)
		return 1
	}
	switch args[0] {
	case "keygen":
		return runKeygen(args[1:], ioCfg)
	case "issue":
		return runIssue(args[1:], ioCfg)
	case "verify":
		return runVerify(args[1:], ioCfg)
	case "verify-audit":
		return runVerifyAudit(args[1:], ioCfg)
	case "help", "-h", "--help":
		printUsage(ioCfg.stdout)
		return 0
	default:
		writeErrf(ioCfg.stderr, "unknown subcommand %q\n", args[0])
		printUsage(ioCfg.stderr)
		return 1
	}
}

func writeErrf(w io.Writer, format string, args ...any) {
	_, _ = fmt.Fprintf(w, format+"\n", args...)
}

func printUsage(w io.Writer) {
	_, _ = io.WriteString(w, "Usage: lingerx-license-tool <subcommand> [flags]\n\n"+
		"Subcommands:\n"+
		"  keygen        Generate a new Ed25519 license signing keypair\n"+
		"  issue         Sign an offline lingerx.license/v1 .lingerx-license envelope\n"+
		"  verify        Offline-verify a .lingerx-license envelope and evaluate state\n"+
		"  verify-audit  Offline-verify a compliance audit JSON report SHA-256 hash chain\n")
}

func runKeygen(args []string, ioCfg cliIO) int {
	fs := flag.NewFlagSet("keygen", flag.ContinueOnError)
	fs.SetOutput(ioCfg.stderr)
	defaultKeyID := "lingerx-key-" + ioCfg.now().UTC().Format("20060102")
	keyID := fs.String("key-id", defaultKeyID, "signing key identifier")
	outPrivate := fs.String("out-private", "", "optional path to write private key JSON (mode 0600)")
	outPublic := fs.String("out-public", "", "optional path to write base64 public key (mode 0600)")
	if err := fs.Parse(args); err != nil {
		return 1
	}
	trimmedID := strings.TrimSpace(*keyID)
	if trimmedID == "" || len(trimmedID) > 128 {
		writeErrf(ioCfg.stderr, "--key-id must be 1..128 characters")
		return 1
	}
	pub, priv, err := license.GenerateKeyPair()
	if err != nil {
		writeErrf(ioCfg.stderr, "generate keypair: %v", err)
		return 1
	}
	pubB64 := license.EncodePublicKey(pub)
	privB64 := license.EncodePrivateKey(priv)

	out := keygenOutput{
		KeyID:        trimmedID,
		PublicKeyB64: pubB64,
	}
	if strings.TrimSpace(*outPrivate) != "" {
		bundleBytes, err := json.MarshalIndent(keyBundleFile{
			KeyID:         trimmedID,
			PublicKeyB64:  pubB64,
			PrivateKeyB64: privB64,
		}, "", "  ")
		if err != nil {
			writeErrf(ioCfg.stderr, "marshal private key bundle: %v", err)
			return 1
		}
		bundleBytes = append(bundleBytes, '\n')
		if err := os.WriteFile(*outPrivate, bundleBytes, 0o600); err != nil {
			writeErrf(ioCfg.stderr, "write private key: %v", err)
			return 1
		}
		out.PrivateKeyPath = *outPrivate
	} else {
		out.PrivateKeyB64 = privB64
	}
	if strings.TrimSpace(*outPublic) != "" {
		if err := os.WriteFile(*outPublic, []byte(pubB64+"\n"), 0o600); err != nil {
			writeErrf(ioCfg.stderr, "write public key: %v", err)
			return 1
		}
		out.PublicKeyPath = *outPublic
	}
	return writeJSON(ioCfg.stdout, ioCfg.stderr, out)
}

func runIssue(args []string, ioCfg cliIO) int {
	fs := flag.NewFlagSet("issue", flag.ContinueOnError)
	fs.SetOutput(ioCfg.stderr)
	keyID := fs.String("key-id", "", "signing key_id (optional when reading a JSON key bundle)")
	privateKeyPath := fs.String("private-key", "", "path to Ed25519 private key file (JSON bundle or base64/hex)")
	privateKeyB64 := fs.String("private-key-b64", "", "inline Ed25519 private key in base64 or hex")
	licenseID := fs.String("license-id", "", "unique license_id (auto-generated if omitted)")
	customerName := fs.String("customer-name", "", "customer display name (required)")
	customerOrgID := fs.String("customer-org-id", "", "customer organization identifier (required)")
	edition := fs.String("edition", string(license.EditionEnterprise), "edition: community|team|enterprise|airgap_enterprise")
	seatCap := fs.Int("seat-cap", 25, "maximum occupied seats")
	maxNodes := fs.Int("max-inference-nodes", 4, "maximum shared inference pool nodes")
	notBeforeStr := fs.String("not-before", "", "RFC3339 effective start timestamp (defaults to now)")
	expiresAtStr := fs.String("expires-at", "", "RFC3339 expiration timestamp (overrides --valid-days)")
	validDays := fs.Int("valid-days", 365, "license validity duration in days when --expires-at is omitted")
	graceDays := fs.Int("grace-period-days", license.DefaultGracePeriodDays, "grace period days after expiration")
	modulesSpec := fs.String("modules", "sso,rbac,policy_lock,audit_export,shared_inference_pool", "comma-separated modules, 'all', or 'none'")
	fingerprint := fs.String("deployment-fingerprint", "", "optional deployment binding fingerprint")
	outPath := fs.String("out", "", "optional output path for .lingerx-license (stdout if omitted)")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	priv, inferredKeyID, err := loadPrivateKey(*privateKeyPath, *privateKeyB64)
	if err != nil {
		writeErrf(ioCfg.stderr, "load private key: %v", err)
		return 1
	}
	resolvedKeyID := strings.TrimSpace(*keyID)
	if resolvedKeyID == "" {
		resolvedKeyID = inferredKeyID
	}
	if resolvedKeyID == "" {
		writeErrf(ioCfg.stderr, "--key-id is required")
		return 1
	}

	now := ioCfg.now().UTC().Truncate(time.Second)
	notBefore := now
	if strings.TrimSpace(*notBeforeStr) != "" {
		parsed, err := time.Parse(time.RFC3339, strings.TrimSpace(*notBeforeStr))
		if err != nil {
			writeErrf(ioCfg.stderr, "invalid --not-before: %v", err)
			return 1
		}
		notBefore = parsed.UTC()
	}
	var expiresAt time.Time
	if strings.TrimSpace(*expiresAtStr) != "" {
		parsed, err := time.Parse(time.RFC3339, strings.TrimSpace(*expiresAtStr))
		if err != nil {
			writeErrf(ioCfg.stderr, "invalid --expires-at: %v", err)
			return 1
		}
		expiresAt = parsed.UTC()
	} else {
		if *validDays < 1 {
			writeErrf(ioCfg.stderr, "--valid-days must be at least 1")
			return 1
		}
		expiresAt = notBefore.Add(time.Duration(*validDays) * 24 * time.Hour)
	}

	mods, err := license.ParseModules(*modulesSpec)
	if err != nil {
		writeErrf(ioCfg.stderr, "invalid --modules: %v", err)
		return 1
	}
	resolvedLicenseID := strings.TrimSpace(*licenseID)
	if resolvedLicenseID == "" {
		resolvedLicenseID = ids.New("lic")
	}

	payload := license.Payload{
		Schema:                license.PayloadSchemaV1,
		LicenseID:             resolvedLicenseID,
		CustomerName:          strings.TrimSpace(*customerName),
		CustomerOrgID:         strings.TrimSpace(*customerOrgID),
		Edition:               license.Edition(strings.TrimSpace(*edition)),
		SeatCap:               *seatCap,
		MaxInferenceNodes:     *maxNodes,
		IssuedAt:              now,
		NotBefore:             notBefore,
		ExpiresAt:             expiresAt,
		GracePeriodDays:       *graceDays,
		Modules:               mods,
		DeploymentFingerprint: strings.TrimSpace(*fingerprint),
	}
	_, encoded, err := license.SignPayload(resolvedKeyID, priv, payload)
	if err != nil {
		writeErrf(ioCfg.stderr, "sign license: %v", err)
		return 1
	}

	if strings.TrimSpace(*outPath) != "" {
		if err := os.WriteFile(*outPath, encoded, 0o600); err != nil {
			writeErrf(ioCfg.stderr, "write license file: %v", err)
			return 1
		}
		return writeJSON(ioCfg.stdout, ioCfg.stderr, map[string]any{
			"license_id": resolvedLicenseID,
			"key_id":     resolvedKeyID,
			"out":        *outPath,
			"expires_at": expiresAt.Format(time.RFC3339),
		})
	}
	if _, err := ioCfg.stdout.Write(encoded); err != nil {
		writeErrf(ioCfg.stderr, "write stdout: %v", err)
		return 1
	}
	return 0
}

func runVerify(args []string, ioCfg cliIO) int {
	fs := flag.NewFlagSet("verify", flag.ContinueOnError)
	fs.SetOutput(ioCfg.stderr)
	filePath := fs.String("file", "", "path to .lingerx-license file, or '-' for stdin (required)")
	publicKeyPath := fs.String("public-key", "", "optional path to Ed25519 public key file (JSON or base64/hex)")
	publicKeyB64 := fs.String("public-key-b64", "", "optional inline Ed25519 public key or comma-separated key_id=key spec")
	fingerprint := fs.String("fingerprint", "", "optional expected deployment fingerprint")
	nowStr := fs.String("now", "", "optional RFC3339 evaluation timestamp (defaults to current UTC time)")
	hwmStr := fs.String("high-water-mark", "", "optional RFC3339 previous monotonic high-water mark")
	communityCap := fs.Int("community-seat-cap", license.DefaultCommunitySeatCap, "community seat cap fallback")
	allowExpired := fs.Bool("allow-expired", false, "exit 0 even when license is in expired_readonly state")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	raw, err := readInputFile(*filePath, ioCfg.stdin)
	if err != nil {
		_ = writeJSON(ioCfg.stdout, ioCfg.stderr, verifyOutput{Valid: false, Error: err.Error()})
		return 1
	}
	ring, err := loadPublicKeyRing(*publicKeyPath, *publicKeyB64)
	if err != nil {
		_ = writeJSON(ioCfg.stdout, ioCfg.stderr, verifyOutput{Valid: false, Error: err.Error()})
		return 1
	}

	evalNow := ioCfg.now().UTC()
	if strings.TrimSpace(*nowStr) != "" {
		parsed, err := time.Parse(time.RFC3339, strings.TrimSpace(*nowStr))
		if err != nil {
			_ = writeJSON(ioCfg.stdout, ioCfg.stderr, verifyOutput{Valid: false, Error: fmt.Sprintf("invalid --now: %v", err)})
			return 1
		}
		evalNow = parsed.UTC()
	}
	var hwm time.Time
	if strings.TrimSpace(*hwmStr) != "" {
		parsed, err := time.Parse(time.RFC3339, strings.TrimSpace(*hwmStr))
		if err != nil {
			_ = writeJSON(ioCfg.stdout, ioCfg.stderr, verifyOutput{Valid: false, Error: fmt.Sprintf("invalid --high-water-mark: %v", err)})
			return 1
		}
		hwm = parsed.UTC()
	}

	verified, err := license.VerifyEnvelope(raw, ring, *fingerprint)
	if err != nil {
		_ = writeJSON(ioCfg.stdout, ioCfg.stderr, verifyOutput{Valid: false, Error: err.Error()})
		return 1
	}
	decision, err := license.Evaluate(&verified, license.EvaluateOptions{
		Now:              evalNow,
		HighWaterMark:    hwm,
		CommunitySeatCap: *communityCap,
	})
	if err != nil {
		_ = writeJSON(ioCfg.stdout, ioCfg.stderr, verifyOutput{
			Valid:         false,
			PayloadSHA256: verified.PayloadSHA256,
			Envelope:      &verified.Envelope,
			Payload:       &verified.Payload,
			Error:         err.Error(),
		})
		return 1
	}
	out := verifyOutput{
		Valid:         true,
		PayloadSHA256: verified.PayloadSHA256,
		Envelope:      &verified.Envelope,
		Payload:       &verified.Payload,
		Decision:      &decision,
	}
	if code := writeJSON(ioCfg.stdout, ioCfg.stderr, out); code != 0 {
		return code
	}
	if decision.State == license.StateExpiredReadOnly && !*allowExpired {
		return 2
	}
	return 0
}

func runVerifyAudit(args []string, ioCfg cliIO) int {
	fs := flag.NewFlagSet("verify-audit", flag.ContinueOnError)
	fs.SetOutput(ioCfg.stderr)
	filePath := fs.String("file", "", "path to exported compliance audit JSON report, or '-' for stdin (required)")
	expectedOrg := fs.String("expected-org-id", "", "optional expected org_id")
	expectedHead := fs.String("expected-head-hash", "", "optional expected head_event_hash")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	raw, err := readInputFile(*filePath, ioCfg.stdin)
	if err != nil {
		_ = writeJSON(ioCfg.stdout, ioCfg.stderr, license.AuditVerifyResult{
			Valid:  false,
			Status: license.AuditVerifyStatusInvalid,
			Reason: err.Error(),
		})
		return 1
	}

	var probe struct {
		ReportMeta json.RawMessage `json:"report_meta"`
	}
	if json.Unmarshal(raw, &probe) == nil && len(bytes.TrimSpace(probe.ReportMeta)) > 0 {
		res, verifyErr := verifyComplianceReportJSON(raw, *expectedOrg, *expectedHead)
		if code := writeJSON(ioCfg.stdout, ioCfg.stderr, res); code != 0 {
			return code
		}
		if verifyErr != nil || !res.Valid {
			return 1
		}
		return 0
	}

	res, err := license.VerifyAuditExportJSON(raw, license.AuditVerifyOptions{
		ExpectedOrgID:    *expectedOrg,
		ExpectedHeadHash: *expectedHead,
	})
	if code := writeJSON(ioCfg.stdout, ioCfg.stderr, res); code != 0 {
		return code
	}
	if err != nil || !res.Valid {
		return 1
	}
	return 0
}

func verifyComplianceReportJSON(raw []byte, expectedOrg, expectedHead string) (license.AuditVerifyResult, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var report audit.ComplianceReport
	if err := dec.Decode(&report); err != nil {
		return license.AuditVerifyResult{
			Valid:  false,
			Status: license.AuditVerifyStatusInvalid,
			Reason: fmt.Sprintf("malformed compliance report JSON: %v", err),
		}, err
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		err := errors.New("compliance report JSON must contain a single object")
		return license.AuditVerifyResult{
			Valid:  false,
			Status: license.AuditVerifyStatusInvalid,
			Reason: err.Error(),
		}, err
	}

	res := license.AuditVerifyResult{
		Schema:        report.ReportMeta.SchemaVersion,
		TenantID:      report.ReportMeta.TenantID,
		EventCount:    report.IntegrityProof.EventCount,
		FromSeq:       report.IntegrityProof.FirstSeq,
		ToSeq:         report.IntegrityProof.LastSeq,
		HeadEventHash: report.IntegrityProof.HeadHash,
	}
	fail := func(seq int64, reason string) (license.AuditVerifyResult, error) {
		res.Valid = false
		res.Status = license.AuditVerifyStatusInvalid
		res.FailedSeq = seq
		res.Reason = reason
		return res, fmt.Errorf("%w: %s", license.ErrAuditChainBroken, reason)
	}

	if report.ReportMeta.SchemaVersion != audit.ReportSchemaVersion {
		return fail(0, fmt.Sprintf("unsupported compliance report schema_version %q", report.ReportMeta.SchemaVersion))
	}
	if exp := strings.TrimSpace(expectedOrg); exp != "" && report.ReportMeta.TenantID != exp {
		return fail(0, fmt.Sprintf("tenant_id %q does not match expected %q", report.ReportMeta.TenantID, exp))
	}
	verified, err := audit.VerifyReportJSON(raw)
	if err != nil {
		return fail(0, err.Error())
	}
	if !verified.ChainResult.Valid {
		reason := verified.ChainResult.Detail
		if reason == "" {
			reason = verified.ChainResult.Reason
		}
		return fail(verified.ChainResult.FirstInvalidSeq, reason)
	}
	if !verified.SummaryMatches {
		return fail(0, verified.MismatchReason)
	}
	if expHead := strings.TrimSpace(expectedHead); expHead != "" && !strings.EqualFold(report.IntegrityProof.HeadHash, expHead) {
		return fail(report.IntegrityProof.LastSeq, fmt.Sprintf("head_event_hash %q does not match expected %q", report.IntegrityProof.HeadHash, expHead))
	}
	res.Valid = true
	res.Status = license.AuditVerifyStatusValid
	return res, nil
}

func loadPrivateKey(filePath, inline string) (ed25519.PrivateKey, string, error) {
	if strings.TrimSpace(inline) != "" {
		priv, err := license.DecodePrivateKey(inline)
		return priv, "", err
	}
	if strings.TrimSpace(filePath) == "" {
		return nil, "", errors.New("either --private-key or --private-key-b64 is required")
	}
	raw, err := os.ReadFile(filePath)
	if err != nil {
		return nil, "", err
	}
	var bundle keyBundleFile
	if err := json.Unmarshal(raw, &bundle); err == nil && strings.TrimSpace(bundle.PrivateKeyB64) != "" {
		priv, err := license.DecodePrivateKey(bundle.PrivateKeyB64)
		return priv, strings.TrimSpace(bundle.KeyID), err
	}
	priv, err := license.DecodePrivateKey(string(raw))
	return priv, "", err
}

func loadPublicKeyRing(filePath, inline string) (*license.KeyRing, error) {
	if strings.TrimSpace(inline) != "" {
		return license.NewKeyRing(inline)
	}
	if strings.TrimSpace(filePath) == "" {
		return license.NewKeyRing("")
	}
	raw, err := os.ReadFile(filePath)
	if err != nil {
		return nil, fmt.Errorf("read public key file: %w", err)
	}
	var bundle keyBundleFile
	if err := json.Unmarshal(raw, &bundle); err == nil && strings.TrimSpace(bundle.PublicKeyB64) != "" {
		if strings.TrimSpace(bundle.KeyID) != "" {
			pub, err := license.DecodePublicKey(bundle.PublicKeyB64)
			if err != nil {
				return nil, err
			}
			return license.NewCustomKeyRing(map[string]ed25519.PublicKey{bundle.KeyID: pub})
		}
		return license.NewKeyRing(bundle.PublicKeyB64)
	}
	return license.NewKeyRing(string(raw))
}

func readInputFile(filePath string, stdin io.Reader) ([]byte, error) {
	trimmed := strings.TrimSpace(filePath)
	if trimmed == "" {
		return nil, errors.New("--file is required")
	}
	if trimmed == "-" {
		return io.ReadAll(stdin)
	}
	return os.ReadFile(trimmed)
}

func writeJSON(stdout, stderr io.Writer, value any) int {
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(value); err != nil {
		writeErrf(stderr, "encode output JSON: %v", err)
		return 1
	}
	return 0
}
