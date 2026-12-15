import { z } from "zod";

import { IPC } from "../shared/api.js";
import type { DesktopCredentialVaultApi } from "../shared/credential-vault-api.js";
import { hasControlChars } from "./navigation.js";

export type CredentialVaultIpcTarget = DesktopCredentialVaultApi;

const noControl = (value: string): boolean => !hasControlChars(value);

const vaultRefSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^vault_[a-z0-9][a-z0-9_-]{1,63}$/, "Invalid vault_ref");

const kindSchema = z.enum(["login", "totp", "contact"]);

const listFilterSchema = z
  .object({
    domain: z.string().max(255).refine(noControl).optional(),
    kind: kindSchema.optional(),
    tag: z.string().max(48).refine(noControl).optional(),
  })
  .strict()
  .optional();

const saveEntrySchema = z
  .object({
    vault_ref: vaultRefSchema.optional(),
    kind: kindSchema,
    title: z.string().trim().min(1).max(120).refine(noControl),
    domains: z
      .array(z.string().trim().min(1).max(255).refine(noControl))
      .min(1)
      .max(20),
    tags: z
      .array(z.string().trim().min(1).max(48).refine(noControl))
      .max(16)
      .optional(),
    allow_agent_read: z.boolean().optional(),
    username: z.string().max(4096).optional(),
    password: z.string().max(4096).optional(),
    totp_input: z.string().max(1024).optional(),
    totp_digits: z.union([z.literal(6), z.literal(8)]).optional(),
    totp_period: z.number().int().min(15).max(120).optional(),
    totp_algorithm: z.enum(["SHA1", "SHA256", "SHA512"]).optional(),
    issuer: z.string().max(120).refine(noControl).optional(),
    account_label: z.string().max(160).refine(noControl).optional(),
    contact_fields: z
      .record(z.string().regex(/^[a-z0-9_]{1,48}$/), z.string().max(4096))
      .optional(),
    notes: z.string().max(2048).optional(),
  })
  .strict();

const secureFormFieldSchema = z
  .object({
    id: z.string().min(1).max(64).refine(noControl),
    label: z.string().max(120).refine(noControl).optional(),
    field_type: z.enum([
      "username",
      "password",
      "totp",
      "email",
      "phone",
      "text",
      "secret",
    ]),
    browser_ref: z.string().max(128).refine(noControl).optional(),
    vault_field: z
      .string()
      .regex(/^[a-z0-9_]{1,48}$/)
      .optional(),
    value: z.string().max(4096),
  })
  .strict();

const submitSecureFormSchema = z
  .object({
    decision_id: z.string().max(128).refine(noControl).optional(),
    agent_id: z.string().max(128).refine(noControl).optional(),
    operation_id: z.string().max(128).refine(noControl).optional(),
    target_domain: z.string().trim().min(1).max(255).refine(noControl),
    expected_page_url: z.string().max(2048).refine(noControl).optional(),
    existing_vault_ref: vaultRefSchema.optional(),
    fields: z.array(secureFormFieldSchema).max(12).optional(),
    save_to_vault: z.boolean(),
    vault_title: z.string().max(120).refine(noControl).optional(),
    vault_kind: kindSchema.optional(),
    vault_tags: z
      .array(z.string().trim().min(1).max(48).refine(noControl))
      .max(16)
      .optional(),
  })
  .strict();

export function registerCredentialVaultIpcHandlers(
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void,
  rejectForbiddenKeys: (value: unknown) => unknown,
  vault: DesktopCredentialVaultApi | undefined,
): void {
  if (!vault) return;

  handleMainFrame(IPC.credentialVaultStatus, () => vault.status());
  handleMainFrame(IPC.credentialVaultList, (filter) =>
    vault.list(
      filter === undefined
        ? undefined
        : listFilterSchema.parse(rejectForbiddenKeys(filter)),
    ),
  );
  handleMainFrame(IPC.credentialVaultSave, (input) =>
    vault.save(saveEntrySchema.parse(rejectForbiddenKeys(input))),
  );
  handleMainFrame(IPC.credentialVaultReveal, (vaultRef) =>
    vault.reveal(vaultRefSchema.parse(vaultRef)),
  );
  handleMainFrame(IPC.credentialVaultDelete, (vaultRef) =>
    vault.delete(vaultRefSchema.parse(vaultRef)),
  );
  handleMainFrame(IPC.credentialVaultClearAll, () => vault.clearAll());
  handleMainFrame(IPC.credentialVaultSubmitSecureForm, (request) =>
    vault.submitSecureForm(
      submitSecureFormSchema.parse(rejectForbiddenKeys(request)),
    ),
  );
}
