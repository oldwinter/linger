import { useState } from "react";
import { Button } from "@/components/ui/button";
import { fieldControlClassName } from "@/components/ui/field";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import {
  AgentHostTag,
  formatComputerHostLabel,
  SidebarComputerGroupHeader,
} from "../agent-computer-badge";
import { agentComputerMessages } from "../agent-computer.messages";
import {
  buildMentionTokenMap,
  findMessageMentionCandidates,
} from "../chat/message-mentions";
import { ActorAvatar } from "../members/actor-avatar";
import {
  agentRow,
  duplicateActors,
  groupByHost,
  type AgentRow,
  type Variant,
} from "./layout";
import { layoutMessages as m } from "./living-ui.messages";

const sources = ["live", "twins", "offline", "long"] as const;
type Source = (typeof sources)[number];

function examples(source: Source, t: Translate) {
  const long = source === "long";
  const nova = long ? t(m.longName) : "Nova";
  function sample(name: string, id: string, local: boolean) {
    return agentRow(
      { id, display_name: name, tenant_id: "example", kind: "agent" },
      {
        computer: {
          computerId: local ? "studio" : "laptop",
          displayName: local ? "Mac Studio" : long ? t(m.longHost) : "ThinkPad",
          shortLabel: local ? "Mac Studio" : long ? t(m.longHost) : "ThinkPad",
          isRemoteTeammate: false,
          isThisComputer: local,
          online: local || source !== "offline",
          tone: local ? "local" : "rain",
        },
      },
    );
  }
  return [
    sample(nova, "example-1", true),
    sample(nova, "example-2", false),
    sample("Iris", "example-3", true),
  ];
}

export function Preview({
  rows,
  targets,
  reveal,
  variant,
  onChoose,
  original,
}: {
  rows: readonly AgentRow[];
  targets: ReadonlySet<string>;
  reveal: boolean;
  variant?: Variant;
  onChoose: (variant: Variant) => void;
  original: boolean;
}) {
  const t = useT();
  const [source, setSource] = useState<Source>(rows.length ? "live" : "twins");
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string>();
  const roster = source === "live" ? rows : examples(source, t);
  const duplicates = duplicateActors(roster);
  const multipleHosts =
    new Set(
      roster.flatMap((row) =>
        row.identity ? [row.identity.computer.computerId] : [],
      ),
    ).size > 1;
  const actors = roster.map((row) => row.actor);
  const labels = new Map<string, string>();
  const extra = new Map<string, string>();
  for (const { actor, identity } of roster) {
    const host = identity?.computer;
    if (host) labels.set(actor.id, formatComputerHostLabel(host, t));
    extra.set(
      actor.id,
      [
        actorDisplayName(actor, t),
        host?.displayName,
        host?.shortLabel,
        host?.ownerDisplayName,
        host?.isThisComputer ? t(agentComputerMessages.thisComputer) : "",
      ].join(" "),
    );
  }
  const tokens = buildMentionTokenMap(actors, labels);
  const query = filter.trim().replace(/^@/, "");
  const matches = new Set(
    findMessageMentionCandidates(
      { query, start: 0, end: filter.length },
      actors,
      extra,
    ).map((actor) => actor.id),
  );
  const visible = roster.filter(
    (row) =>
      matches.has(row.actor.id) &&
      (source !== "live" || !targets.size || targets.has(row.key)),
  );
  const picked = visible.find((row) => row.key === selected);
  const layouts = original ? (["original"] as const) : (["A", "B"] as const);
  return (
    <div className="space-y-3">
      <div
        role="group"
        aria-label={t(m.source)}
        className="flex flex-wrap gap-1"
      >
        {sources.map((item) => (
          <Button
            size="compact"
            key={item}
            aria-pressed={source === item}
            tone={source === item ? "primary" : "ghost"}
            onClick={() => {
              setSource(item);
              setSelected(undefined);
            }}
          >
            {t(m[item])}
          </Button>
        ))}
      </div>
      <div className="ui-field-frame">
        <input
          type="search"
          className={fieldControlClassName}
          aria-label={t(m.filter)}
          placeholder={t(m.filter)}
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value);
            setSelected(undefined);
          }}
        />
      </div>
      <div className={cn("grid gap-3", !original && "sm:grid-cols-2")}>
        {layouts.map((layout) => {
          const grouped =
            layout === "B" || (layout === "original" && multipleHosts);
          const groups = groupByHost(visible, (row) =>
            grouped && (layout === "original" || duplicates.has(row.actor.id))
              ? row.identity?.computer
              : undefined,
          );
          return (
            <section
              key={layout}
              data-preview-layout={layout}
              className={cn(
                "min-w-0 rounded-xl border bg-muted/40 p-2",
                variant === layout ? "border-foreground" : "border-border",
              )}
            >
              {layout !== "original" ? (
                <Button
                  className="w-full"
                  aria-pressed={variant === layout}
                  tone={variant === layout ? "primary" : "surface"}
                  onClick={() => onChoose(layout)}
                >
                  {t(layout === "A" ? m.chooseA : m.chooseB)}
                </Button>
              ) : null}
              <div className="mt-1 max-h-[32dvh] overflow-auto">
                {!visible.length ? (
                  <p className="px-2 py-4 text-sm text-app-muted">
                    {t(roster.length ? m.noMatches : m.empty)}
                  </p>
                ) : null}
                {groups.map((group) => (
                  <PreviewGroup key={group.id} group={group}>
                    {group.rooms.map(({ actor, identity, key }) => {
                      const name = actorDisplayName(actor, t);
                      const label = identity?.computer;
                      return (
                        <button
                          key={key}
                          type="button"
                          aria-pressed={picked?.key === key}
                          aria-label={
                            label ? `${name} · ${label.displayName}` : name
                          }
                          className={cn(
                            "flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            picked?.key === key
                              ? "bg-card shadow-sm"
                              : "hover:bg-app-hover",
                          )}
                          onClick={() => setSelected(key)}
                        >
                          {source === "live" ? (
                            <ActorAvatar
                              kind="agent"
                              name={name}
                              actorId={actor.id}
                              size="xs"
                            />
                          ) : (
                            <span
                              aria-hidden="true"
                              className="grid size-7 shrink-0 place-items-center rounded-md bg-accent text-xs font-medium text-accent-foreground"
                            >
                              {Array.from(name)[0]}
                            </span>
                          )}
                          <span
                            className="min-w-0 flex-1 truncate"
                            title={name}
                          >
                            {name}
                          </span>
                          {identity &&
                          !group.computer &&
                          layout !== "original" &&
                          (reveal || duplicates.has(actor.id)) ? (
                            <AgentHostTag
                              identity={identity}
                              variant="quiet"
                              showLocalName
                            />
                          ) : null}
                          {label && !label.online ? (
                            <span className="shrink-0 text-xs text-app-muted">
                              {t(agentComputerMessages.offline)}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </PreviewGroup>
                ))}
              </div>
            </section>
          );
        })}
      </div>
      <p role="status" className="text-xs break-words text-app-muted">
        {picked
          ? t(m.preview, { token: tokens.get(picked.actor.id) ?? "" })
          : t(source === "live" ? m.scope : m.sample)}
      </p>
    </div>
  );
}

function PreviewGroup({
  group,
  children,
}: {
  group: ReturnType<typeof groupByHost<AgentRow>>[number];
  children: React.ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(false);
  return (
    <>
      {group.computer ? (
        <SidebarComputerGroupHeader
          collapsed={collapsed}
          computer={group.computer}
          count={group.rooms.length}
          onToggle={() => setCollapsed(!collapsed)}
        />
      ) : null}
      {!collapsed ? children : null}
    </>
  );
}
