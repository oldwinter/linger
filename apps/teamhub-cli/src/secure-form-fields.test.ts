import { describe, expect, it } from "vitest";
import { CliError } from "./errors.js";
import { parseSecureFormFieldSpec } from "./secure-form-fields.js";

function expectInvalidFieldSpec(spec: string, detailPattern: RegExp): void {
  let caught: unknown;
  try {
    parseSecureFormFieldSpec(spec);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(CliError);
  const cliErr = caught as CliError;
  expect(cliErr.code).toBe("invalid_input");
  expect(JSON.stringify(cliErr.details)).toMatch(detailPattern);
}

describe("parseSecureFormFieldSpec (#1547)", () => {
  it("parses standard colon-delimited field specs", () => {
    expect(
      parseSecureFormFieldSpec("username:username:Username:e12:username"),
    ).toEqual({
      id: "username",
      label: "Username",
      field_type: "username",
      required: true,
      browser_ref: "e12",
      vault_field: "username",
    });
  });

  it("supports backslash-escaped colons in labels without corrupting browser_ref or vault_field", () => {
    expect(parseSecureFormFieldSpec("otp:totp:2FA\\: Code:e12")).toEqual({
      id: "otp",
      label: "2FA: Code",
      field_type: "totp",
      required: true,
      browser_ref: "e12",
    });
  });

  it("supports JSON object specs with arbitrary colons in label and placeholder", () => {
    expect(
      parseSecureFormFieldSpec(
        JSON.stringify({
          id: "otp",
          field_type: "totp",
          label: "2FA: Authenticator Code",
          browser_ref: "e12",
          vault_field: "totp_secret",
          placeholder: "000:000",
        }),
      ),
    ).toEqual({
      id: "otp",
      label: "2FA: Authenticator Code",
      field_type: "totp",
      required: true,
      browser_ref: "e12",
      vault_field: "totp_secret",
      placeholder: "000:000",
    });
  });

  it("rejects unescaped colon-shifted specs instead of silently corrupting browser_ref and vault_field", () => {
    expectInvalidFieldSpec("otp:totp:2FA: Code:e12", /escape colons|invalid/i);
    expectInvalidFieldSpec(
      "otp:totp:2FA:Code:e12",
      /vault_field|escape colons/i,
    );
  });

  it("rejects NUL bytes in field specs", () => {
    expectInvalidFieldSpec("otp:totp:Code\0Evil:e12", /NUL/i);
  });
});
