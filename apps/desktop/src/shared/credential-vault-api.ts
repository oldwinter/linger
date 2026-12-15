export type DesktopCredentialVaultKind = "login" | "totp" | "contact";

export type DesktopCredentialVaultBackend =
  | "safe_storage"
  | "keychain"
  | "privatefs"
  | "unavailable";

export interface DesktopCredentialVaultStatus {
  readonly available: boolean;
  readonly storageBackend: DesktopCredentialVaultBackend;
  readonly locked: boolean;
  readonly entryCount: number;
  readonly degradedReason?: string;
}

export interface DesktopCredentialVaultEntrySummary {
  readonly vault_ref: string;
  readonly kind: DesktopCredentialVaultKind;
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

export interface DesktopCredentialVaultSaveInput {
  readonly vault_ref?: string;
  readonly kind: DesktopCredentialVaultKind;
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

export interface DesktopCredentialVaultRevealedSecret {
  readonly vault_ref: string;
  readonly kind: DesktopCredentialVaultKind;
  readonly username?: string;
  readonly password?: string;
  readonly totp_secret?: string;
  readonly totp_code?: string;
  readonly totp_remaining_seconds?: number;
  readonly totp_period?: number;
  readonly contact_fields?: Readonly<Record<string, string>>;
  readonly notes?: string;
}

export interface DesktopCredentialVaultListFilter {
  readonly domain?: string;
  readonly kind?: DesktopCredentialVaultKind;
  readonly tag?: string;
}

export interface DesktopCredentialVaultClearResult {
  readonly ok: boolean;
  readonly removedCount: number;
}

export interface DesktopSecureFormFieldValue {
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

export interface DesktopSecureFormSubmitRequest {
  readonly decision_id?: string;
  readonly agent_id?: string;
  readonly operation_id?: string;
  readonly target_domain: string;
  readonly expected_page_url?: string;
  readonly existing_vault_ref?: string;
  readonly fields?: readonly DesktopSecureFormFieldValue[];
  readonly save_to_vault: boolean;
  readonly vault_title?: string;
  readonly vault_kind?: DesktopCredentialVaultKind;
  readonly vault_tags?: readonly string[];
}

export interface DesktopSecureFormSubmitResult {
  readonly status: "filled" | "page_changed_retry";
  readonly saved_vault_ref?: string;
  readonly reason?: string;
}

export interface DesktopCredentialVaultApi {
  status(): Promise<DesktopCredentialVaultStatus>;
  list(
    filter?: DesktopCredentialVaultListFilter,
  ): Promise<readonly DesktopCredentialVaultEntrySummary[]>;
  save(
    input: DesktopCredentialVaultSaveInput,
  ): Promise<DesktopCredentialVaultEntrySummary>;
  reveal(vaultRef: string): Promise<DesktopCredentialVaultRevealedSecret>;
  delete(vaultRef: string): Promise<{ readonly ok: boolean }>;
  clearAll(): Promise<DesktopCredentialVaultClearResult>;
  submitSecureForm(
    request: DesktopSecureFormSubmitRequest,
  ): Promise<DesktopSecureFormSubmitResult>;
}
