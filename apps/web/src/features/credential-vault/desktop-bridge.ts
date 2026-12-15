export type CredentialVaultKind = "login" | "totp" | "contact";

export type CredentialVaultBackend =
  | "safe_storage"
  | "keychain"
  | "privatefs"
  | "unavailable";

export interface CredentialVaultStatus {
  readonly available: boolean;
  readonly storageBackend: CredentialVaultBackend;
  readonly locked: boolean;
  readonly entryCount: number;
  readonly degradedReason?: string;
}

export interface CredentialVaultEntrySummary {
  readonly vault_ref: string;
  readonly kind: CredentialVaultKind;
  readonly title: string;
  readonly domains: readonly string[];
  readonly tags?: readonly string[];
  readonly allow_agent_read: boolean;
  readonly available_fields: readonly string[];
  readonly issuer?: string;
  readonly account_label?: string;
  readonly totp_digits?: number;
  readonly totp_period?: number;
  readonly totp_algorithm?: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface CredentialVaultSaveInput {
  readonly vault_ref?: string;
  readonly kind: CredentialVaultKind;
  readonly title: string;
  readonly domains: readonly string[];
  readonly tags?: readonly string[];
  readonly allow_agent_read?: boolean;
  readonly username?: string;
  readonly password?: string;
  readonly totp_input?: string;
  readonly totp_digits?: number;
  readonly totp_period?: number;
  readonly totp_algorithm?: "SHA1" | "SHA256" | "SHA512";
  readonly issuer?: string;
  readonly account_label?: string;
  readonly contact_fields?: Readonly<Record<string, string>>;
  readonly notes?: string;
}

export interface CredentialVaultRevealedSecret {
  readonly vault_ref: string;
  readonly kind: CredentialVaultKind;
  readonly username?: string;
  readonly password?: string;
  readonly totp_secret?: string;
  readonly totp_code?: string;
  readonly totp_remaining_seconds?: number;
  readonly totp_period?: number;
  readonly contact_fields?: Readonly<Record<string, string>>;
  readonly notes?: string;
}

export interface CredentialVaultListFilter {
  readonly domain?: string;
  readonly kind?: CredentialVaultKind;
  readonly tag?: string;
}

export interface SecureFormFieldValue {
  readonly id: string;
  readonly label?: string;
  readonly field_type:
    | "username"
    | "password"
    | "totp"
    | "email"
    | "phone"
    | "text"
    | "secret";
  readonly browser_ref?: string;
  readonly vault_field?: string;
  readonly value: string;
}

export interface SecureFormSubmitRequest {
  readonly decision_id?: string;
  readonly agent_id?: string;
  readonly operation_id?: string;
  readonly target_domain: string;
  readonly expected_page_url?: string;
  readonly existing_vault_ref?: string;
  readonly fields?: readonly SecureFormFieldValue[];
  readonly save_to_vault: boolean;
  readonly vault_title?: string;
  readonly vault_kind?: CredentialVaultKind;
  readonly vault_tags?: readonly string[];
}

export interface SecureFormSubmitResult {
  readonly status: "filled" | "page_changed_retry";
  readonly saved_vault_ref?: string;
  readonly reason?: string;
}

export interface DesktopCredentialVaultBridge {
  status(): Promise<CredentialVaultStatus>;
  list(
    filter?: CredentialVaultListFilter,
  ): Promise<readonly CredentialVaultEntrySummary[]>;
  save(input: CredentialVaultSaveInput): Promise<CredentialVaultEntrySummary>;
  reveal(vaultRef: string): Promise<CredentialVaultRevealedSecret>;
  delete(vaultRef: string): Promise<{ readonly ok: boolean }>;
  clearAll(): Promise<{ readonly ok: boolean; readonly removedCount: number }>;
  submitSecureForm(
    request: SecureFormSubmitRequest,
  ): Promise<SecureFormSubmitResult>;
}

/**
 * Resolves the local-only Desktop Credential Vault IPC bridge. Returns
 * undefined in remote web browsers so secrets never cross the network.
 */
export function desktopCredentialVault():
  | DesktopCredentialVaultBridge
  | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as {
      lingerDesktop?: { credentialVault?: DesktopCredentialVaultBridge };
    }
  ).lingerDesktop?.credentialVault;
  return typeof candidate?.list === "function" &&
    typeof candidate?.submitSecureForm === "function"
    ? candidate
    : undefined;
}
