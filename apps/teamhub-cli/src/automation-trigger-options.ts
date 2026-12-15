type Json = Record<string, unknown>;

export const triggerOptionsOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "room_id",
    "cadences",
    "limits",
    "app_listeners",
    "once_wait_sources",
    "watch_pr_event_kinds",
    "webhooks",
    "availability",
  ],
  properties: {
    room_id: { type: "string" },
    cadences: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "description", "cli_flags", "requires_timezone"],
        properties: {
          kind: { type: "string" },
          description: { type: "string" },
          cli_flags: { type: "array", items: { type: "string" } },
          requires_timezone: { type: "boolean" },
        },
      },
    },
    limits: {
      type: "object",
      additionalProperties: false,
      required: [
        "min_interval_minutes",
        "max_interval_minutes",
        "interval_step_minutes",
        "max_routines_per_room",
        "once_wait_default_ttl_seconds",
        "watch_pr_default_ttl_seconds",
        "watch_pr_max_ttl_seconds",
        "watch_pr_default_max_attempts",
        "watch_pr_max_attempts",
      ],
      properties: {
        min_interval_minutes: { type: "integer" },
        max_interval_minutes: { type: "integer" },
        interval_step_minutes: { type: "integer" },
        max_routines_per_room: { type: "integer" },
        once_wait_default_ttl_seconds: { type: "integer" },
        watch_pr_default_ttl_seconds: { type: "integer" },
        watch_pr_max_ttl_seconds: { type: "integer" },
        watch_pr_default_max_attempts: { type: "integer" },
        watch_pr_max_attempts: { type: "integer" },
        max_event_rules_per_routine: { type: "integer" },
        max_folded_events_per_run: { type: "integer" },
      },
    },
    app_listeners: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "app",
          "connected",
          "active_listener_count",
          "listener_enabled",
        ],
        properties: {
          app: { type: "string" },
          connected: { type: "boolean" },
          active_listener_count: { type: "integer" },
          listener_enabled: { type: "boolean" },
        },
      },
    },
    once_wait_sources: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "source",
          "description",
          "key_format",
          "watch_pr_supported",
          "event_kinds",
        ],
        properties: {
          source: { type: "string" },
          description: { type: "string" },
          key_format: { type: "string" },
          watch_pr_supported: { type: "boolean" },
          event_kinds: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["kind", "description"],
              properties: {
                kind: { type: "string" },
                description: { type: "string" },
              },
            },
          },
        },
      },
    },
    watch_pr_event_kinds: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "description"],
        properties: {
          kind: { type: "string" },
          description: { type: "string" },
        },
      },
    },
    event_listener_sources: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "source",
          "description",
          "connected",
          "events",
          "filter_keys",
        ],
        properties: {
          source: { type: "string" },
          description: { type: "string" },
          connected: { type: "boolean" },
          connection_hint: { type: "string" },
          events: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["kind", "description"],
              properties: {
                kind: { type: "string" },
                description: { type: "string" },
              },
            },
          },
          filter_keys: { type: "array", items: { type: "string" } },
          webhook_provisioning_status: {
            enum: ["active", "reused", "manual_required", "air_gapped_blocked"],
          },
          webhook_provisioning_hint: { type: "string" },
        },
      },
    },
    webhooks: {
      type: "object",
      additionalProperties: false,
      required: ["supported_adapters", "endpoints"],
      properties: {
        supported_adapters: { type: "array", items: { type: "string" } },
        endpoints: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "name", "adapter", "enabled"],
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              adapter: { type: "string" },
              enabled: { type: "boolean" },
            },
          },
        },
      },
    },
    availability: {
      type: "object",
      additionalProperties: false,
      required: ["connected_apps", "room_routines", "webhooks"],
      properties: {
        connected_apps: { enum: ["available", "unavailable", "unconfigured"] },
        room_routines: { enum: ["available", "unavailable", "unconfigured"] },
        webhooks: { enum: ["available", "unavailable", "unconfigured"] },
        warnings: { type: "array", items: { type: "string" } },
      },
    },
  },
} as const;

export function renderTriggerOptions(
  result: Json,
  singleLineText: (value: unknown) => string,
): string {
  const cadences = (result.cadences as Json[] | undefined) ?? [];
  const limits = (result.limits as Json | undefined) ?? {};
  const listeners = (result.app_listeners as Json[] | undefined) ?? [];
  const sources = (result.once_wait_sources as Json[] | undefined) ?? [];
  const watchPrKinds =
    (result.watch_pr_event_kinds as Json[] | undefined) ?? [];
  const eventListenerSources =
    (result.event_listener_sources as Json[] | undefined) ?? [];
  const webhooks = (result.webhooks as Json | undefined) ?? {};
  const adapters = (webhooks.supported_adapters as string[] | undefined) ?? [];
  const endpoints = (webhooks.endpoints as Json[] | undefined) ?? [];
  const availability = (result.availability as Json | undefined) ?? {};
  const warnings = (availability.warnings as string[] | undefined) ?? [];
  const listenersStatusNotes = [
    typeof availability.connected_apps === "string" &&
    availability.connected_apps !== "available"
      ? `connected_apps=${availability.connected_apps}`
      : "",
    typeof availability.room_routines === "string" &&
    availability.room_routines !== "available"
      ? `room_routines=${availability.room_routines}`
      : "",
  ].filter(Boolean);
  const webhookStatus =
    typeof availability.webhooks === "string"
      ? availability.webhooks
      : "available";

  const lines: string[] = [
    `Automation trigger options for Room ${singleLineText(result.room_id)}`,
    ...(warnings.length
      ? ["", "Warnings:", ...warnings.map((w) => `  ! ${singleLineText(w)}`)]
      : []),
    "",
    "Schedules:",
    ...cadences.map(
      (c) =>
        `  ${singleLineText(c.kind)}  [${Array.isArray(c.cli_flags) ? (c.cli_flags as string[]).join(", ") : ""}]  ${singleLineText(c.description)}`,
    ),
    "",
    `Limits: min_interval=${String(limits.min_interval_minutes)}m, max_interval=${String(limits.max_interval_minutes)}m, max_per_room=${String(limits.max_routines_per_room)}, once_wait_default_ttl=${Math.round(Number(limits.once_wait_default_ttl_seconds ?? 0) / 86_400)}d, watch_pr_default=${Math.round(Number(limits.watch_pr_default_ttl_seconds ?? 0) / 3600)}h (max ${Math.round(Number(limits.watch_pr_max_ttl_seconds ?? 0) / 86_400)}d)${typeof limits.max_event_rules_per_routine === "number" ? `, max_event_rules=${String(limits.max_event_rules_per_routine)}` : ""}${typeof limits.max_folded_events_per_run === "number" ? `, max_folded_events=${String(limits.max_folded_events_per_run)}` : ""}`,
    "",
    `App listeners${listenersStatusNotes.length ? ` (${listenersStatusNotes.join(", ")})` : ""}:`,
    ...listeners.map(
      (l) =>
        `  ${singleLineText(l.app)}  connected=${String(l.connected)}  active_listeners=${String(l.active_listener_count)}  enabled=${String(l.listener_enabled)}`,
    ),
    "",
    "Once-wait event sources (plain --wait-source / --wait-kind):",
    ...sources.flatMap((s) => {
      const kinds = (s.event_kinds as Json[] | undefined) ?? [];
      const header = `  ${singleLineText(s.source)}  key=${singleLineText(s.key_format)}${s.watch_pr_supported ? "  [watch-pr]" : ""}  — ${singleLineText(s.description)}`;
      if (!kinds.length) return [header];
      return [
        header,
        `    once_wait kinds: ${kinds.map((k) => singleLineText(k.kind)).join(", ")}`,
      ];
    }),
    ...(eventListenerSources.length
      ? [
          "",
          "Persistent event listener sources (--on):",
          ...eventListenerSources.flatMap((s) => {
            const evs = (s.events as Json[] | undefined) ?? [];
            const filters = (s.filter_keys as string[] | undefined) ?? [];
            const status = s.connected ? "connected" : "not connected";
            const header = `  ${singleLineText(s.source)}  [${status}]  filters=${filters.join(",") || "none"}  — ${singleLineText(s.description)}`;
            const sub: string[] = [header];
            if (evs.length) {
              sub.push(
                `    events: ${evs.map((e) => singleLineText(e.kind)).join(", ")}`,
              );
            }
            if (
              typeof s.webhook_provisioning_status === "string" &&
              s.webhook_provisioning_status
            ) {
              const provHint =
                typeof s.webhook_provisioning_hint === "string" &&
                s.webhook_provisioning_hint
                  ? ` — ${singleLineText(s.webhook_provisioning_hint)}`
                  : "";
              sub.push(
                `    auto-webhook: ${singleLineText(s.webhook_provisioning_status)}${provHint}`,
              );
            }
            if (
              !s.connected &&
              typeof s.connection_hint === "string" &&
              s.connection_hint
            ) {
              sub.push(`    setup: ${singleLineText(s.connection_hint)}`);
            }
            return sub;
          }),
        ]
      : []),
    ...(watchPrKinds.length
      ? [
          "",
          "Watch-PR normalized event kinds (automation watch-pr only):",
          `  ${watchPrKinds.map((k) => singleLineText(k.kind)).join(", ")}`,
        ]
      : []),
    "",
    `Inbound webhooks (adapters: ${adapters.join(", ")}${webhookStatus !== "available" ? `; status=${webhookStatus}` : ""}):`,
    ...(endpoints.length
      ? endpoints.map(
          (ep) =>
            `  ${singleLineText(ep.id)}  [${singleLineText(ep.adapter)} | enabled=${String(ep.enabled)}]  ${singleLineText(ep.name)}`,
        )
      : webhookStatus === "unavailable"
        ? ["  (unavailable — webhook lookup failed)"]
        : webhookStatus === "unconfigured"
          ? ["  (unconfigured)"]
          : ["  (none configured)"]),
  ];
  return lines.join("\n");
}
