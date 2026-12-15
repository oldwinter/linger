export const ENTITY_CATEGORIES = [
  "API_KEY",
  "PRIVATE_KEY",
  "JWT",
  "BEARER_TOKEN",
  "INTERNAL_IP",
  "EMAIL",
  "PHONE",
  "CREDIT_CARD",
  "SSN",
  "SECRET",
  "PERSON",
  "COMPANY",
  "CUSTOM_TERM",
  "SOURCE_CODE",
  "CONTRACT",
] as const;

export type EntityCategory = (typeof ENTITY_CATEGORIES)[number];
