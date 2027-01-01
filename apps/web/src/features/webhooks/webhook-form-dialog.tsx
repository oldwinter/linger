import "@/app/library-surface.css";
import { Add01Icon, Delete02Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useId, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { teamHubData, type TeamHubApi } from "@/features/teamhub/teamhub-api";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  attachExactWhereValueLiteral,
  attachExactWhereValuesLiterals,
  buildWebhookFilterPatch,
  DEFAULT_RATE_LIMIT_PER_HOUR,
  exactWhereRuleValueLiteral,
  exactWhereRuleValuesLiterals,
  isHeaderFilterPath,
  isValidFilterPath,
  isValidWhereScalar,
  MAX_PICK_PATHS,
  MAX_RATE_LIMIT_PER_HOUR,
  MAX_WHERE_RULES,
  MAX_WHERE_VALUES_LEN,
  MIN_RATE_LIMIT_PER_HOUR,
  normalizeEditableWebhookWhereRules,
  normalizeWebhookPickFields,
  normalizeWebhookWherePath,
  parseFilterScalarWithLiteral,
  WEBHOOK_ADAPTER_LABELS,
  WEBHOOK_ADAPTER_SIGNATURE_HINTS,
  WEBHOOK_ADAPTERS,
  WEBHOOK_WHERE_OP_LABELS,
  WEBHOOK_WHERE_OPS,
  whereRulesToDrafts,
  type WebhookAdapter,
  type WebhookCreateRequest,
  type WebhookEndpoint,
  type WebhookFilters,
  type WebhookUpdateRequest,
  type WebhookWhereOp,
  type WebhookWhereRule,
  type WhereRuleDraft,
} from "./webhook-queries";
import { webhooksMessages as m } from "./webhooks.messages";

const NONE_VALUE = "__none__";

interface PreservedWhereOperand {
  readonly op: WebhookWhereOp;
  readonly isHeaderPath: boolean;
  readonly value?: WebhookWhereRule["value"];
  readonly exactValueLiteral?: string;
  readonly values?: WebhookWhereRule["values"];
  readonly exactValuesLiterals?: ReadonlyMap<number, string>;
}

function adaptPreservedScalarForPath(
  path: string,
  item: unknown,
  targetIsHeader: boolean,
  exactLiteral?: string,
): { readonly value: unknown; readonly literal?: string } {
  if (!isValidWhereScalar(item)) return { value: item };
  if (targetIsHeader) return { value: exactLiteral ?? String(item) };
  if (typeof item !== "string" || item.trim().length === 0) {
    return exactLiteral !== undefined
      ? { literal: exactLiteral, value: item }
      : { value: item };
  }
  return parseFilterScalarWithLiteral(path, item);
}

interface EditableWhereRuleDraft extends WhereRuleDraft {
  readonly preservedOperand?: PreservedWhereOperand;
}

export interface WebhookRoomOption {
  readonly id: string;
  readonly name: string;
}

export interface WebhookAgentOption {
  readonly id: string;
  readonly displayName: string;
}

interface WebhookFormDialogProps {
  readonly api: TeamHubApi;
  readonly tenantId: string;
  readonly rooms: readonly WebhookRoomOption[];
  readonly agents: readonly WebhookAgentOption[];
  readonly editing?: WebhookEndpoint | null;
  readonly pending?: boolean;
  readonly error?: string | null;
  readonly onClose: () => void;
  readonly onCreate?: (body: WebhookCreateRequest) => Promise<unknown> | void;
  readonly onUpdate?: (
    hookId: string,
    body: WebhookUpdateRequest,
  ) => Promise<unknown> | void;
}

export function WebhookFormDialog({
  api,
  tenantId,
  rooms,
  agents,
  editing = null,
  pending = false,
  error = null,
  onClose,
  onCreate,
  onUpdate,
}: WebhookFormDialogProps) {
  const t = useT();
  const isEditing = Boolean(editing);
  const initialWhereRules = normalizeEditableWebhookWhereRules(
    editing?.filters?.where,
  );
  const nextRuleCounter = useRef(initialWhereRules.length);
  const submittingRef = useRef(false);

  const nameId = useId();
  const adapterId = useId();
  const adapterHintId = useId();
  const roomIdFieldId = useId();
  const agentIdFieldId = useId();
  const agentHintId = useId();
  const rateLimitId = useId();
  const enabledId = useId();
  const pickId = useId();
  const subjectFromId = useId();
  const containsId = useId();

  const [name, setName] = useState(
    typeof editing?.name === "string" ? editing.name : "",
  );
  const [adapter, setAdapter] = useState<WebhookAdapter>(
    editing?.adapter && WEBHOOK_ADAPTERS.includes(editing.adapter)
      ? editing.adapter
      : "github",
  );
  const [targetRoomId, setTargetRoomId] = useState(
    typeof editing?.target_room_id === "string" ? editing.target_room_id : "",
  );
  const [targetAgentId, setTargetAgentId] = useState(
    typeof editing?.target_agent_id === "string" ? editing.target_agent_id : "",
  );
  const [rateLimitText, setRateLimitText] = useState(
    String(editing?.rate_limit_per_hour ?? DEFAULT_RATE_LIMIT_PER_HOUR),
  );
  const [enabled, setEnabled] = useState(editing?.enabled ?? true);
  const [whereRules, setWhereRules] = useState<EditableWhereRuleDraft[]>(() =>
    whereRulesToDrafts(initialWhereRules).map((draft, index) => {
      const source = initialWhereRules[index];
      return {
        ...draft,
        ...(source
          ? {
              preservedOperand: {
                isHeaderPath: isHeaderFilterPath(source.path),
                op: source.op,
                ...(source.op === "in"
                  ? {
                      exactValuesLiterals: exactWhereRuleValuesLiterals(source),
                      values: source.values,
                    }
                  : source.op !== "exists" && source.op !== "not_exists"
                    ? {
                        exactValueLiteral: exactWhereRuleValueLiteral(source),
                        value: source.value,
                      }
                    : {}),
              },
            }
          : {}),
      };
    }),
  );
  const [pickText, setPickText] = useState(() =>
    normalizeWebhookPickFields(editing?.filters?.pick).join(", "),
  );
  const [subjectFrom, setSubjectFrom] = useState(
    typeof editing?.filters?.subject_from === "string"
      ? editing.filters.subject_from
      : "",
  );
  const [containsText, setContainsText] = useState(
    typeof editing?.filters?.contains === "string"
      ? editing.filters.contains
      : "",
  );
  const [validationError, setValidationError] = useState<string | null>(null);

  const safeRooms = useMemo<readonly WebhookRoomOption[]>(() => {
    if (!Array.isArray(rooms)) return [];
    const normalized: WebhookRoomOption[] = [];
    for (const room of rooms) {
      if (
        !room ||
        typeof room !== "object" ||
        typeof room.id !== "string" ||
        room.id.trim().length === 0
      ) {
        continue;
      }
      normalized.push({
        id: room.id,
        name:
          typeof room.name === "string" && room.name.trim().length > 0
            ? room.name
            : room.id,
      });
    }
    return normalized;
  }, [rooms]);

  const safeAgents = useMemo<readonly WebhookAgentOption[]>(() => {
    if (!Array.isArray(agents)) return [];
    const normalized: WebhookAgentOption[] = [];
    for (const agent of agents) {
      if (
        !agent ||
        typeof agent !== "object" ||
        typeof agent.id !== "string" ||
        agent.id.trim().length === 0
      ) {
        continue;
      }
      normalized.push({
        displayName:
          typeof agent.displayName === "string" &&
          agent.displayName.trim().length > 0
            ? agent.displayName
            : agent.id,
        id: agent.id,
      });
    }
    return normalized;
  }, [agents]);

  const roomMembersQuery = useQuery({
    enabled: targetRoomId.length > 0,
    queryFn: () =>
      teamHubData(
        api.GET("/v0/rooms/{roomId}/members", {
          params: { path: { roomId: targetRoomId }, query: { limit: 100 } },
        }),
      ),
    queryKey: ["teamhub", tenantId, "webhooks", "room-members", targetRoomId],
    retry: false,
    staleTime: 30_000,
  });

  const selectableAgents = useMemo<readonly WebhookAgentOption[]>(() => {
    if (!targetRoomId) return safeAgents;
    const members = roomMembersQuery.data?.items;
    if (!Array.isArray(members)) return safeAgents;
    const roomAgents: WebhookAgentOption[] = [];
    for (const member of members) {
      if (
        !member ||
        typeof member !== "object" ||
        !member.actor ||
        typeof member.actor !== "object" ||
        member.actor.kind !== "agent" ||
        typeof member.actor.id !== "string" ||
        member.actor.id.trim().length === 0
      ) {
        continue;
      }
      const actor = member.actor as {
        readonly id: string;
        readonly display_name?: unknown;
        readonly handle?: unknown;
      };
      const displayName =
        typeof actor.display_name === "string" &&
        actor.display_name.trim().length > 0
          ? actor.display_name
          : typeof actor.handle === "string" && actor.handle.trim().length > 0
            ? actor.handle
            : actor.id;
      roomAgents.push({
        displayName,
        id: actor.id,
      });
    }
    if (
      targetAgentId &&
      !roomAgents.some((agent) => agent.id === targetAgentId)
    ) {
      const existing = safeAgents.find((agent) => agent.id === targetAgentId);
      if (existing) return [...roomAgents, existing];
    }
    return roomAgents;
  }, [roomMembersQuery.data?.items, safeAgents, targetAgentId, targetRoomId]);

  function addWhereRule() {
    nextRuleCounter.current += 1;
    setValidationError(null);
    setWhereRules((current) => [
      ...current,
      {
        id: `new-rule-${nextRuleCounter.current}`,
        op: "eq",
        path: "",
        valueText: "",
      },
    ]);
  }

  function updateWhereRule(id: string, patch: Partial<WhereRuleDraft>) {
    setValidationError(null);
    const operandChanged = "op" in patch || "valueText" in patch;
    setWhereRules((current) =>
      current.map((rule) => {
        if (rule.id !== id) return rule;
        if (operandChanged) {
          const { preservedOperand: _drop, ...rest } = rule;
          return { ...rest, ...patch };
        }
        return { ...rule, ...patch };
      }),
    );
  }

  function removeWhereRule(id: string) {
    setValidationError(null);
    setWhereRules((current) => current.filter((rule) => rule.id !== id));
  }

  function handleRoomChange(nextRoomId: string) {
    setValidationError(null);
    setTargetRoomId(nextRoomId);
    // Switching Rooms can invalidate the previously chosen Room-scoped Agent.
    if (nextRoomId !== targetRoomId) {
      setTargetAgentId("");
    }
  }

  async function submitWithLock(
    submitAction: () => Promise<unknown> | void,
  ): Promise<void> {
    submittingRef.current = true;
    try {
      await submitAction();
    } catch {
      // Mutation error state is surfaced by the parent dialog error prop.
    } finally {
      submittingRef.current = false;
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || submittingRef.current) return;

    const trimmedName = name.trim();
    if (!trimmedName) {
      setValidationError(t(m.errorNameRequired));
      return;
    }
    if ([...trimmedName].length > 120) {
      setValidationError(t(m.errorNameTooLong));
      return;
    }

    const parsedRate = Number.parseInt(rateLimitText.trim(), 10);
    if (
      !Number.isFinite(parsedRate) ||
      parsedRate < MIN_RATE_LIMIT_PER_HOUR ||
      parsedRate > MAX_RATE_LIMIT_PER_HOUR
    ) {
      setValidationError(t(m.errorRateLimitRange));
      return;
    }

    if (whereRules.length > MAX_WHERE_RULES) {
      setValidationError(t(m.actionFailed));
      return;
    }

    const normalizedWhere: WebhookWhereRule[] = [];
    for (const draft of whereRules) {
      const path = normalizeWebhookWherePath(draft.path);
      if (!path) {
        setValidationError(t(m.errorFilterPathInvalid));
        return;
      }
      if (draft.op === "exists" || draft.op === "not_exists") {
        normalizedWhere.push({ op: draft.op, path });
        continue;
      }
      const preserved = draft.preservedOperand;
      const targetIsHeader = isHeaderFilterPath(path);
      const hasPreservedForOp =
        preserved !== undefined && preserved.op === draft.op;
      if (draft.op === "in") {
        let items: unknown[];
        let itemLiterals: Map<number, string> | undefined;
        if (hasPreservedForOp && Array.isArray(preserved.values)) {
          if (preserved.isHeaderPath === targetIsHeader) {
            items = [...preserved.values];
            if (preserved.exactValuesLiterals) {
              itemLiterals = new Map(preserved.exactValuesLiterals);
            }
          } else {
            items = [];
            for (let i = 0; i < preserved.values.length; i += 1) {
              const adapted = adaptPreservedScalarForPath(
                path,
                preserved.values[i],
                targetIsHeader,
                preserved.exactValuesLiterals?.get(i),
              );
              items.push(adapted.value);
              if (adapted.literal !== undefined) {
                itemLiterals ??= new Map<number, string>();
                itemLiterals.set(i, adapted.literal);
              }
            }
          }
        } else {
          items = [];
          const rawItems = draft.valueText
            .split(",")
            .map((item) => item.trim())
            .filter((item) => item.length > 0);
          for (let i = 0; i < rawItems.length; i += 1) {
            const parsed = parseFilterScalarWithLiteral(path, rawItems[i]!);
            items.push(parsed.value);
            if (parsed.literal !== undefined) {
              itemLiterals ??= new Map<number, string>();
              itemLiterals.set(i, parsed.literal);
            }
          }
        }
        if (
          items.length === 0 ||
          items.length > MAX_WHERE_VALUES_LEN ||
          !items.every(isValidWhereScalar)
        ) {
          setValidationError(t(m.errorFilterValuesRequired, { path }));
          return;
        }
        attachExactWhereValuesLiterals(items, itemLiterals);
        normalizedWhere.push({ op: draft.op, path, values: items });
      } else {
        let scalar: unknown;
        let scalarLiteral: string | undefined;
        if (hasPreservedForOp && preserved.value !== undefined) {
          if (preserved.isHeaderPath === targetIsHeader) {
            scalar = preserved.value;
            scalarLiteral = preserved.exactValueLiteral;
          } else {
            const adapted = adaptPreservedScalarForPath(
              path,
              preserved.value,
              targetIsHeader,
              preserved.exactValueLiteral,
            );
            scalar = adapted.value;
            scalarLiteral = adapted.literal;
          }
        } else {
          const valueRaw = draft.valueText.trim();
          if (!valueRaw) {
            setValidationError(t(m.errorFilterValueRequired, { path }));
            return;
          }
          const parsed = parseFilterScalarWithLiteral(path, valueRaw);
          scalar = parsed.value;
          scalarLiteral = parsed.literal;
        }
        if (!isValidWhereScalar(scalar)) {
          setValidationError(t(m.errorFilterValueRequired, { path }));
          return;
        }
        normalizedWhere.push(
          attachExactWhereValueLiteral(
            {
              op: draft.op,
              path,
              value: scalar,
            },
            scalarLiteral,
          ),
        );
      }
    }

    const pickPaths = pickText
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    if (pickPaths.length > MAX_PICK_PATHS) {
      setValidationError(
        t(m.errorPickPathInvalid, { path: pickPaths[MAX_PICK_PATHS]! }),
      );
      return;
    }
    for (const pickPath of pickPaths) {
      if (!isValidFilterPath(pickPath)) {
        setValidationError(t(m.errorPickPathInvalid, { path: pickPath }));
        return;
      }
    }

    const trimmedSubject = subjectFrom.trim();
    if (trimmedSubject && !isValidFilterPath(trimmedSubject)) {
      setValidationError(
        t(m.errorSubjectPathInvalid, { path: trimmedSubject }),
      );
      return;
    }

    const trimmedContains = containsText.trim();
    if (trimmedContains && !isValidWhereScalar(trimmedContains)) {
      setValidationError(t(m.actionFailed));
      return;
    }

    const filters: WebhookFilters = {
      ...(normalizedWhere.length > 0 ? { where: normalizedWhere } : {}),
      ...(pickPaths.length > 0 ? { pick: pickPaths } : {}),
      ...(trimmedSubject ? { subject_from: trimmedSubject } : {}),
      ...(trimmedContains ? { contains: trimmedContains } : {}),
    };

    setValidationError(null);

    if (editing && onUpdate) {
      const filterPatch = buildWebhookFilterPatch(editing.filters, filters);
      const updateBody: WebhookUpdateRequest = {
        enabled,
        ...(filterPatch ? { filter_patch: filterPatch } : {}),
        name: trimmedName,
        rate_limit_per_hour: parsedRate,
        target_agent_id: targetAgentId ? targetAgentId : null,
        target_room_id: targetRoomId ? targetRoomId : null,
      };
      void submitWithLock(() => onUpdate(editing.id, updateBody));
    } else if (onCreate) {
      const createBody: WebhookCreateRequest = {
        adapter,
        enabled,
        filters,
        name: trimmedName,
        rate_limit_per_hour: parsedRate,
        ...(targetRoomId ? { target_room_id: targetRoomId } : {}),
        ...(targetAgentId ? { target_agent_id: targetAgentId } : {}),
      };
      void submitWithLock(() => onCreate(createBody));
    }
  }

  const displayedError = validationError ?? error;

  return (
    <ModalDialog
      closeDisabled={pending}
      closeOnBackdrop
      description={
        isEditing ? t(m.editDialogDescription) : t(m.createDialogDescription)
      }
      footer={
        <>
          <Button
            disabled={pending}
            onClick={() => {
              if (!pending && !submittingRef.current) onClose();
            }}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(commonMessages.cancel)}
          </Button>
          <Button
            form="webhook-endpoint-form"
            loading={pending}
            size="compact"
            tone="primary"
            type="submit"
          >
            {isEditing
              ? pending
                ? t(m.savingEndpoint)
                : t(m.saveChanges)
              : pending
                ? t(m.creatingEndpoint)
                : t(m.createEndpointSubmit)}
          </Button>
        </>
      }
      onClose={() => {
        if (!pending && !submittingRef.current) onClose();
      }}
      size="lg"
      title={isEditing ? t(m.editDialogTitle) : t(m.createDialogTitle)}
    >
      <form
        className="flex flex-col gap-4 px-5 py-4"
        id="webhook-endpoint-form"
        onSubmit={handleSubmit}
      >
        <fieldset className="flex flex-col gap-4" disabled={pending}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label
              className="flex flex-col gap-1 text-xs font-medium text-foreground"
              htmlFor={nameId}
            >
              <span>{t(m.nameLabel)}</span>
              <input
                className="h-9 rounded-lg border border-border bg-card px-2.5 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-autofocus
                id={nameId}
                maxLength={120}
                onChange={(event) => {
                  setValidationError(null);
                  setName(event.target.value);
                }}
                placeholder={t(m.namePlaceholder)}
                type="text"
                value={name}
              />
            </label>

            <div className="flex flex-col gap-1">
              <label
                className="text-xs font-medium text-foreground"
                htmlFor={adapterId}
              >
                {t(m.adapterLabel)}
              </label>
              <Select
                aria-describedby={adapterHintId}
                aria-label={t(m.adapterLabel)}
                className="h-9 w-full rounded-lg border border-input px-2.5 text-sm hover:border-border-hover focus-visible:border-foreground/70 aria-expanded:border-foreground/70"
                disabled={isEditing || pending}
                id={adapterId}
                onValueChange={(next) => setAdapter(next as WebhookAdapter)}
                value={adapter}
                variant="field"
              >
                {WEBHOOK_ADAPTERS.map((entry) => (
                  <SelectItem key={entry} value={entry}>
                    {t(WEBHOOK_ADAPTER_LABELS[entry])}
                  </SelectItem>
                ))}
              </Select>
              <p
                className="text-[11px] font-normal text-muted-foreground"
                id={adapterHintId}
              >
                {isEditing
                  ? t(m.adapterImmutableHint)
                  : t(WEBHOOK_ADAPTER_SIGNATURE_HINTS[adapter])}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label
                className="text-xs font-medium text-foreground"
                htmlFor={roomIdFieldId}
              >
                {t(m.targetRoomLabel)}
              </label>
              <Select
                aria-label={t(m.targetRoomLabel)}
                className="h-9 w-full rounded-lg border border-input px-2.5 text-sm hover:border-border-hover focus-visible:border-foreground/70 aria-expanded:border-foreground/70"
                disabled={pending}
                id={roomIdFieldId}
                onValueChange={(next) =>
                  handleRoomChange(next === NONE_VALUE ? "" : next)
                }
                value={targetRoomId || NONE_VALUE}
                variant="field"
              >
                <SelectItem value={NONE_VALUE}>
                  {t(m.targetRoomNone)}
                </SelectItem>
                {safeRooms.map((room) => (
                  <SelectItem key={room.id} value={room.id}>
                    {room.name}
                  </SelectItem>
                ))}
              </Select>
            </div>

            <div className="flex flex-col gap-1">
              <label
                className="text-xs font-medium text-foreground"
                htmlFor={agentIdFieldId}
              >
                {t(m.targetAgentLabel)}
              </label>
              <Select
                aria-describedby={targetRoomId ? agentHintId : undefined}
                aria-label={t(m.targetAgentLabel)}
                className="h-9 w-full rounded-lg border border-input px-2.5 text-sm hover:border-border-hover focus-visible:border-foreground/70 aria-expanded:border-foreground/70"
                disabled={pending}
                id={agentIdFieldId}
                onValueChange={(next) =>
                  setTargetAgentId(next === NONE_VALUE ? "" : next)
                }
                value={targetAgentId || NONE_VALUE}
                variant="field"
              >
                <SelectItem value={NONE_VALUE}>
                  {t(m.targetAgentNone)}
                </SelectItem>
                {selectableAgents.map((agent) => (
                  <SelectItem key={agent.id} value={agent.id}>
                    {agent.displayName}
                  </SelectItem>
                ))}
              </Select>
              {targetRoomId ? (
                <p
                  className="text-[11px] font-normal text-muted-foreground"
                  id={agentHintId}
                >
                  {t(m.targetAgentRoomHint)}
                </p>
              ) : null}
            </div>
          </div>

          <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-2">
            <label
              className="flex flex-col gap-1 text-xs font-medium text-foreground"
              htmlFor={rateLimitId}
            >
              <span>{t(m.rateLimitLabel)}</span>
              <input
                className="h-9 rounded-lg border border-border bg-card px-2.5 font-mono text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                id={rateLimitId}
                max={MAX_RATE_LIMIT_PER_HOUR}
                min={MIN_RATE_LIMIT_PER_HOUR}
                onChange={(event) => {
                  setValidationError(null);
                  setRateLimitText(event.target.value);
                }}
                type="number"
                value={rateLimitText}
              />
            </label>

            <label
              className="inline-flex h-9 cursor-pointer select-none items-center gap-2 text-xs font-medium text-foreground"
              htmlFor={enabledId}
            >
              <input
                checked={enabled}
                className="agent-connector-switch"
                id={enabledId}
                onChange={(event) => setEnabled(event.target.checked)}
                role="switch"
                type="checkbox"
              />
              <span>
                {t(isEditing ? m.enabledFieldLabelEdit : m.enabledFieldLabel)}
              </span>
            </label>
          </div>

          {/* Declarative where / pick / subject_from routing rules */}
          <div className="flex flex-col gap-2.5 rounded-xl border border-border bg-muted/20 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-foreground">
                  {t(m.routingRulesHeading)}
                </h3>
                <p className="text-[11px] text-muted-foreground">
                  {t(m.routingRulesHint)}
                </p>
              </div>
              <Button
                data-testid="webhook-add-rule-btn"
                onClick={addWhereRule}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={Add01Icon} size={12} />
                <span>{t(m.addFilterRule)}</span>
              </Button>
            </div>

            {whereRules.length > 0 ? (
              <div className="flex flex-col gap-2">
                {whereRules.map((rule, index) => {
                  const needsValue =
                    rule.op !== "exists" && rule.op !== "not_exists";
                  return (
                    <div
                      className="grid grid-cols-1 items-center gap-2 rounded-lg border border-border bg-card p-2 sm:grid-cols-[minmax(0,1fr)_8.5rem_minmax(0,1fr)_auto]"
                      data-testid={`webhook-rule-row-${index}`}
                      key={rule.id}
                    >
                      <input
                        aria-label={t(m.filterPathLabel)}
                        className="h-8 rounded-md border border-border bg-background px-2 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onChange={(event) =>
                          updateWhereRule(rule.id, { path: event.target.value })
                        }
                        placeholder={t(m.filterPathPlaceholder)}
                        type="text"
                        value={rule.path}
                      />
                      <Select
                        aria-label={t(m.filterOpLabel)}
                        className="min-h-0 h-8 w-full rounded-md border border-input bg-background px-2 py-0 text-xs hover:border-border-hover hover:bg-accent focus-visible:border-foreground/70 aria-expanded:border-foreground/70 aria-expanded:bg-accent"
                        disabled={pending}
                        onValueChange={(next) =>
                          updateWhereRule(rule.id, {
                            op: next as WebhookWhereOp,
                          })
                        }
                        value={rule.op}
                        variant="field"
                      >
                        {WEBHOOK_WHERE_OPS.map((op) => (
                          <SelectItem key={op} value={op}>
                            {t(WEBHOOK_WHERE_OP_LABELS[op])}
                          </SelectItem>
                        ))}
                      </Select>
                      {needsValue ? (
                        <input
                          aria-label={t(m.filterValueLabel)}
                          className="h-8 rounded-md border border-border bg-background px-2 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onChange={(event) =>
                            updateWhereRule(rule.id, {
                              valueText: event.target.value,
                            })
                          }
                          placeholder={
                            rule.op === "in"
                              ? t(m.filterValuesPlaceholder)
                              : t(m.filterValuePlaceholder)
                          }
                          type="text"
                          value={rule.valueText}
                        />
                      ) : (
                        <span className="px-2 text-[11px] text-muted-foreground">
                          —
                        </span>
                      )}
                      <Button
                        aria-label={t(m.removeRule, {
                          path: rule.path || String(index + 1),
                        })}
                        data-voice-risk="never"
                        onClick={() => removeWhereRule(rule.id)}
                        size="compactIcon"
                        tone="ghost"
                        type="button"
                      >
                        <Icon icon={Delete02Icon} size={13} />
                      </Button>
                    </div>
                  );
                })}
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-2.5 pt-1 sm:grid-cols-2">
              <label
                className="flex flex-col gap-1 text-[11px] font-medium text-foreground"
                htmlFor={pickId}
              >
                <span>{t(m.pickFieldsLabel)}</span>
                <input
                  className="h-8 rounded-md border border-border bg-card px-2 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={pickId}
                  onChange={(event) => {
                    setValidationError(null);
                    setPickText(event.target.value);
                  }}
                  placeholder={t(m.pickFieldsPlaceholder)}
                  type="text"
                  value={pickText}
                />
              </label>

              <label
                className="flex flex-col gap-1 text-[11px] font-medium text-foreground"
                htmlFor={subjectFromId}
              >
                <span>{t(m.subjectFromFieldLabel)}</span>
                <input
                  className="h-8 rounded-md border border-border bg-card px-2 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={subjectFromId}
                  onChange={(event) => {
                    setValidationError(null);
                    setSubjectFrom(event.target.value);
                  }}
                  placeholder={t(m.subjectFromPlaceholder)}
                  type="text"
                  value={subjectFrom}
                />
              </label>

              <label
                className="flex flex-col gap-1 text-[11px] font-medium text-foreground sm:col-span-2"
                htmlFor={containsId}
              >
                <span>{t(m.containsFilterLabel)}</span>
                <input
                  className="h-8 rounded-md border border-border bg-card px-2 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={containsId}
                  onChange={(event) => {
                    setValidationError(null);
                    setContainsText(event.target.value);
                  }}
                  placeholder={t(m.containsFilterPlaceholder)}
                  type="text"
                  value={containsText}
                />
              </label>
            </div>
          </div>

          {displayedError ? (
            <p
              className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
              role="alert"
            >
              {displayedError}
            </p>
          ) : null}
        </fieldset>
      </form>
    </ModalDialog>
  );
}
