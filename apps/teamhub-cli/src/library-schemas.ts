import { dryRunInputSchemaProperties } from "./dry-run-contract.js";

const libraryActorOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "kind", "display_name"],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 64 },
    kind: { enum: ["human", "agent"] },
    display_name: { type: "string", maxLength: 120 },
  },
} as const;

export const librarySearchOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["items", "has_more"],
  properties: {
    items: {
      type: "array",
      maxItems: 100,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "id",
          "title",
          "format",
          "representation_format",
          "size_bytes",
          "updated_at",
          "owner",
          "creator",
          "from",
          "capabilities",
        ],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 64 },
          title: { type: "string", maxLength: 255 },
          format: { type: "string", maxLength: 64 },
          representation_format: { type: "string", maxLength: 120 },
          size_bytes: { type: "integer", minimum: 0 },
          updated_at: { type: "string", format: "date-time" },
          owner: libraryActorOutputSchema,
          creator: libraryActorOutputSchema,
          from: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["binding_kind", "context_id", "label"],
              properties: {
                binding_kind: { type: "string", maxLength: 64 },
                context_id: { type: "string", minLength: 1, maxLength: 64 },
                label: { type: "string", maxLength: 200 },
                page_key: { type: "string", maxLength: 256 },
              },
            },
          },
          capabilities: {
            type: "object",
            additionalProperties: false,
            required: [
              "read",
              "write",
              "manage",
              "delete",
              "can_restore",
              "duplicate",
              "export",
              "comment",
              "use_as_context",
            ],
            properties: {
              read: { type: "boolean" },
              write: { type: "boolean" },
              manage: { type: "boolean" },
              delete: { type: "boolean" },
              can_restore: { type: "boolean" },
              duplicate: { type: "boolean" },
              export: { type: "boolean" },
              comment: { type: "boolean" },
              use_as_context: { type: "boolean" },
            },
          },
          search_match: {
            type: "object",
            additionalProperties: false,
            required: ["body_index_status"],
            properties: {
              body_index_status: { type: "string", maxLength: 64 },
              body_snippet: { type: "string", maxLength: 500 },
            },
          },
        },
      },
    },
    has_more: { type: "boolean" },
    next_cursor: { type: "string", minLength: 1, maxLength: 4096 },
  },
} as const;

const libraryStorageScopeBreakdownOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["documents_count", "logical_bytes", "unique_bytes"],
  properties: {
    documents_count: { type: "integer", minimum: 0 },
    logical_bytes: { type: "integer", minimum: 0 },
    unique_bytes: { type: "integer", minimum: 0 },
  },
} as const;

export const libraryStorageOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "active_documents_count",
    "active_logical_bytes",
    "active_unique_bytes",
    "owned",
    "shared",
    "trash_documents_count",
    "trash_reclaimable_bytes",
    "trash_logical_bytes",
    "trash_snapshot_token",
    "top_large_documents",
    "by_owner",
  ],
  properties: {
    active_documents_count: { type: "integer", minimum: 0 },
    active_logical_bytes: { type: "integer", minimum: 0 },
    active_unique_bytes: { type: "integer", minimum: 0 },
    owned: libraryStorageScopeBreakdownOutputSchema,
    shared: libraryStorageScopeBreakdownOutputSchema,
    trash_documents_count: { type: "integer", minimum: 0 },
    trash_reclaimable_bytes: { type: "integer", minimum: 0 },
    trash_logical_bytes: { type: "integer", minimum: 0 },
    trash_snapshot_token: { type: "string", minLength: 1, maxLength: 128 },
    top_large_documents: {
      type: "array",
      maxItems: 20,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "id",
          "title",
          "format",
          "representation_format",
          "size_bytes",
          "updated_at",
          "owner",
          "scope",
          "capabilities",
        ],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 64 },
          title: { type: "string", maxLength: 255 },
          format: { type: "string", maxLength: 64 },
          representation_format: { type: "string", maxLength: 120 },
          size_bytes: { type: "integer", minimum: 0 },
          updated_at: { type: "string", format: "date-time" },
          owner: libraryActorOutputSchema,
          scope: { enum: ["owned", "shared"] },
          capabilities: {
            type: "object",
            additionalProperties: false,
            required: ["delete", "can_restore"],
            properties: {
              delete: { type: "boolean" },
              can_restore: { type: "boolean" },
            },
          },
        },
      },
    },
    by_owner: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "owner",
          "scope",
          "documents_count",
          "logical_bytes",
          "unique_bytes",
        ],
        properties: {
          owner: libraryActorOutputSchema,
          scope: { enum: ["owned", "shared"] },
          documents_count: { type: "integer", minimum: 0 },
          logical_bytes: { type: "integer", minimum: 0 },
          unique_bytes: { type: "integer", minimum: 0 },
        },
      },
    },
  },
} as const;

export const libraryTrashListOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "items",
    "total_count",
    "reclaimable_bytes",
    "logical_bytes",
    "snapshot_token",
    "has_more",
  ],
  properties: {
    items: {
      type: "array",
      maxItems: 100,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "id",
          "title",
          "format",
          "representation_format",
          "owner",
          "size_bytes",
          "trashed_at",
        ],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 64 },
          title: { type: "string", maxLength: 255 },
          format: { type: "string", maxLength: 64 },
          representation_format: { type: "string", maxLength: 120 },
          owner: libraryActorOutputSchema,
          size_bytes: { type: "integer", minimum: 0 },
          trashed_at: { type: "string", format: "date-time" },
        },
      },
    },
    total_count: { type: "integer", minimum: 0 },
    reclaimable_bytes: { type: "integer", minimum: 0 },
    logical_bytes: { type: "integer", minimum: 0 },
    snapshot_token: { type: "string", minLength: 1, maxLength: 128 },
    has_more: { type: "boolean" },
    next_cursor: { type: "string", minLength: 1, maxLength: 4096 },
  },
} as const;

export const libraryTrashMoveResultOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["succeeded", "already_trashed", "failed", "state_version"],
  properties: {
    succeeded: {
      type: "array",
      maxItems: 200,
      items: { type: "string", minLength: 1, maxLength: 64 },
    },
    already_trashed: {
      type: "array",
      maxItems: 200,
      items: { type: "string", minLength: 1, maxLength: 64 },
    },
    failed: {
      type: "array",
      maxItems: 200,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["document_id", "code", "message"],
        properties: {
          document_id: { type: "string", minLength: 1, maxLength: 64 },
          code: { type: "string", maxLength: 64 },
          message: { type: "string", maxLength: 256 },
        },
      },
    },
    state_version: { type: "string", minLength: 1, maxLength: 256 },
  },
} as const;

export const libraryTrashPurgeInputSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    all: {
      type: "boolean",
      const: true,
      description:
        "When true, purge all eligible trashed Documents in the authenticated Tenant (mutually exclusive with document_ids).",
    },
    document_ids: {
      type: "array",
      minItems: 1,
      maxItems: 200,
      uniqueItems: true,
      description:
        "Specific trashed Document IDs to purge permanently (mutually exclusive with all).",
      items: { type: "string", minLength: 1, maxLength: 64 },
    },
    rationale: { type: "string", minLength: 1, maxLength: 240 },
    ...dryRunInputSchemaProperties,
  },
  oneOf: [
    {
      required: ["all"],
      not: { required: ["document_ids"] },
    },
    {
      required: ["document_ids"],
      not: { required: ["all"] },
    },
  ],
} as const;

export const libraryTrashRestoreResultOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["document_id", "restored", "state_version"],
  properties: {
    document_id: { type: "string", minLength: 1, maxLength: 64 },
    restored: { type: "boolean" },
    state_version: { type: "string", minLength: 1, maxLength: 256 },
  },
} as const;
