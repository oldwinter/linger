export const roomE2ESpecs = [
  "room-routines.spec.ts",
  "room-startup-production.spec.ts",
  "room-startup.spec.ts",
  "room-creation.spec.ts",
  "room-models-cross-page.spec.ts",
  "local-model-checkup.spec.ts",
] as const;

export const roomDocumentE2ESpecs = [
  "room-document-agent.spec.ts",
  "room-document-office-preview-entry.spec.ts",
  "room-document-assets.spec.ts",
  "room-document-collaboration.spec.ts",
  "room-document-comments.spec.ts",
  "room-document-frontmatter.spec.ts",
] as const;

// Every Playwright spec runs against one isolated TeamHub/Document Runtime stack.
export const realServiceE2ESpecs = [
  "room-login-chain.spec.ts",
  ...roomE2ESpecs,
  ...roomDocumentE2ESpecs,
] as const;

// Keep file partitions stable. Verification runs every case, including startup measurements.
export const roomDocumentE2EShards = [
  [
    "room-document-agent.spec.ts",
    "room-document-collaboration.spec.ts",
    "room-document-frontmatter.spec.ts",
    "room-models-cross-page.spec.ts",
    "room-startup-production.spec.ts",
  ],
  [
    "room-document-comments.spec.ts",
    "room-login-chain.spec.ts",
    "room-document-office-preview-entry.spec.ts",
  ],
  [
    "room-document-assets.spec.ts",
    "room-creation.spec.ts",
    "room-startup.spec.ts",
    "room-routines.spec.ts",
    "local-model-checkup.spec.ts",
  ],
] as const;
