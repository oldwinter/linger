import { describe, expect, it } from "vitest";

import { redactSensitiveText } from "./sensitive-text.js";

describe("redactSensitiveText — credential vault and TOTP redaction guards", () => {
  it("redacts otpauth:// URIs completely including secret parameters", () => {
    const uri =
      "otpauth://totp/Acme:alice%40acme.com?secret=JBSWY3DPEHPK3PXP&issuer=Acme";
    const redacted = redactSensitiveText(`Failed enrolling ${uri} on site`);
    expect(redacted).not.toContain("JBSWY3DPEHPK3PXP");
    expect(redacted).not.toContain("otpauth://");
    expect(redacted).toContain("[Redacted TOTP URI]");
  });

  it("redacts JSON, escaped JSON, CLI flag, and env forms of TOTP and vault master keys", () => {
    const samples = [
      '{"totp_secret":"JBSWY3DPEHPK3PXP","totp_input":"JBSWY3DPEHPK3PXP"}',
      '{"vault_master_key":"super-secret-master-key","master_key_base64":"YWJjZGVmZ2hpamtsbW5vcA=="}',
      '\\"totp_secret\\":\\"JBSWY3DPEHPK3PXP\\"',
      "--totp-secret=JBSWY3DPEHPK3PXP --vault-master-key=super-secret-master-key",
      "MY_TOTP_SECRET=JBSWY3DPEHPK3PXP VAULT_MASTER_KEY=super-secret-master-key",
    ];
    for (const sample of samples) {
      const redacted = redactSensitiveText(sample);
      expect(redacted).not.toContain("JBSWY3DPEHPK3PXP");
      expect(redacted).not.toContain("super-secret-master-key");
      expect(redacted).not.toContain("YWJjZGVmZ2hpamtsbW5vcA==");
      expect(redactSensitiveText(redacted)).toBe(redacted);
    }
  });

  it("preserves non-secret opaque vault_ref identifiers", () => {
    const line =
      "Requested vault_fill using vault_ref=vault_erp_prod on erp.acme.com";
    expect(redactSensitiveText(line)).toBe(line);
  });
});
