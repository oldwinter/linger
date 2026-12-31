import type { Translate } from "@/i18n/language";

import { wikiLivingMessages as m } from "./wiki-living.messages";

export const REDACTION_KIND_MESSAGES = {
  internal_frontmatter: m.gardenRedactionInternalFrontmatter,
  teamhub_links: m.gardenRedactionTeamhubLinks,
  internal_citations: m.gardenRedactionInternalCitations,
  unpublished_links: m.gardenRedactionUnpublishedLinks,
  personal_emails: m.gardenRedactionPersonalEmails,
  phone_numbers: m.gardenRedactionPhoneNumbers,
  internal_ids: m.gardenRedactionInternalIds,
  internal_addresses: m.gardenRedactionInternalAddresses,
  private_contacts: m.gardenRedactionPrivateContacts,
  private_source_entries: m.gardenRedactionPrivateSourceEntries,
} as const;

export const SEVERITY_MESSAGES = {
  critical: m.gardenSeverityCritical,
  high: m.gardenSeverityHigh,
  medium: m.gardenSeverityMedium,
  low: m.gardenSeverityLow,
} as const;

export const SECRET_RULE_MESSAGES = {
  openai_api_key: m.gardenRuleOpenaiApiKey,
  anthropic_api_key: m.gardenRuleAnthropicApiKey,
  github_token: m.gardenRuleGithubToken,
  slack_token: m.gardenRuleSlackToken,
  aws_access_key: m.gardenRuleAwsAccessKey,
  pem_private_key: m.gardenRulePrivateKey,
  private_key_block: m.gardenRulePrivateKey,
  linger_credential: m.gardenRuleLingerCredential,
  jwt_token: m.gardenRuleJwtToken,
  bearer_token: m.gardenRuleBearerToken,
  url_credentials: m.gardenRuleUrlCredentials,
  url_secret_query_param: m.gardenRuleUrlSecretParam,
  env_secret_assignment: m.gardenRuleEnvSecret,
  high_entropy_secret: m.gardenRuleHighEntropy,
  encoded_secret: m.gardenRuleEncodedSecret,
  linger_context_token: m.gardenRuleContextToken,
  playwright_extension_token: m.gardenRulePlaywrightToken,
  http_cookie_header: m.gardenRuleCookieHeader,
  proxy_authorization_header: m.gardenRuleProxyAuthHeader,
  inline_data_uri_secret_blob: m.gardenRuleInlineSecretBlob,
} as const;

export function lookupMessage<T extends Record<string, unknown>>(
  table: T,
  key: unknown,
): T[keyof T] | null {
  if (typeof key !== "string") return null;
  const normalized = key.trim().toLowerCase();
  return Object.hasOwn(table, normalized) ? table[normalized as keyof T] : null;
}

export function formatMaskedLocation(raw: unknown, t: Translate): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\[redacted (\d+) chars\]/giu, (_, count: string) =>
    t(m.gardenMaskedChars, { count }),
  );
}

export function normalizeFindingFileKey(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/\\/gu, "/")
    .replace(/^\/+/u, "")
    .replace(/\.md$/iu, "")
    .toLowerCase();
}
