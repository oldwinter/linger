import {
  Add01Icon,
  Cancel01Icon,
  Delete02Icon,
  Folder01Icon,
  KeyboardIcon,
  Layout2ColumnIcon,
  Layout2RowIcon,
  MaximizeScreenIcon,
  MinimizeScreenIcon,
  PanelLeftIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import type { HerdrCoreClient } from "./api";
import { herdrCoreMessages as m } from "./herdr-core.messages";
import { HerdrCoreStatusPill } from "./status-pill";
import {
  addPane,
  detachPane,
  editProject,
  editTab,
  fullBox,
  geometry,
  mapTree,
  paneFor,
  panes,
  restoreLayout,
  setRatio,
  type Axis,
  type Box,
  type Pane,
} from "./terminal-layout";
import {
  canResumeShell,
  readPreference,
  terminalIdentity,
  writePreference,
} from "./terminal-project";
import { terminalDisplayName } from "./tree";
import type { HerdrCoreTerminal } from "./types";

const Xterm = lazy(() => import("./lazy-xterm-view"));
export interface ListSelection {
  onSelect: (address: string) => void;
  selectedAddress: string | null;
}

interface Props {
  client: HerdrCoreClient;
  storageKey?: string;
  onOpenWorkItem?: (id: string) => void;
  coreId?: string | null;
  terminals: readonly HerdrCoreTerminal[];
  visible: readonly HerdrCoreTerminal[];
  roomId?: string;
  error: boolean;
  refresh: () => void;
  renderList: (selection: ListSelection) => ReactNode;
  renderLaunch: (
    cwd: string,
    onCreated: (term: HerdrCoreTerminal, own: boolean) => void,
    onClose: () => void,
    options?: { readonly inline?: boolean },
  ) => ReactNode;
  onLaunchOpen: (open: boolean) => void;
  launchOpen: boolean;
}

function position({ x, y, w, h }: Box) {
  return { left: x + "%", top: y + "%", width: w + "%", height: h + "%" };
}

export function TerminalWorkspace({
  client,
  storageKey,
  coreId,
  terminals,
  visible,
  roomId,
  error,
  refresh,
  renderList,
  onOpenWorkItem,
  renderLaunch,
  onLaunchOpen,
  launchOpen,
}: Props) {
  const t = useT();
  const key = storageKey && storageKey + ".layout";
  const [layout, setLayout] = useState(() => {
    const saved = restoreLayout(readPreference(key));
    if (saved.projects.length) return saved;
    const owner = readPreference(storageKey && storageKey + ".owner");
    const previous = visible.find(
      (term) => terminalIdentity(coreId, term) === owner,
    );
    return previous ? addPane(saved, paneFor(coreId, previous, true)) : saved;
  });
  const project = layout.projects[layout.index];
  const tab = project?.tabs[project.index];
  const [list, setList] = useState(false);
  const [help, setHelp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [prefix, setPrefix] = useState(false);
  const action = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const visibleById = new Map(
    visible.map((term) => [terminalIdentity(coreId, term), term]),
  );
  const shape = tab ? geometry(tab.tree) : { leaves: [], handles: [] };
  const active = shape.leaves.find((l) => l.pane.id === tab?.active)?.pane;
  const current = active && visibleById.get(active.id);
  const zoom = tab?.zoom || narrow;
  useLayoutEffect(() => {
    writePreference(key, JSON.stringify(layout));
  }, [key, layout]);
  useEffect(() => {
    const el = root.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setNarrow(entry.contentRect.width < 660);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!prefix) return;
    const id = window.setTimeout(() => setPrefix(false), 1600);
    return () => window.clearTimeout(id);
  }, [prefix]);
  useLayoutEffect(() => {
    setConfirm(null);
    if (!list && !launchOpen)
      root.current
        ?.querySelector<HTMLTextAreaElement>(
          '[data-active="true"] .xterm-helper-textarea',
        )
        ?.focus();
  }, [active?.id, tab?.zoom, list, launchOpen]);

  function selectPane(id: string) {
    setLayout((prev) => editTab(prev, (item) => ({ ...item, active: id })));
  }
  function attach(term: HerdrCoreTerminal, own = false) {
    setList(false);
    setLayout((prev) => addPane(prev, paneFor(coreId, term, own)));
  }
  function cycle(direction: number, tabs = false) {
    if (!project || !tab) return;
    if (tabs) {
      setLayout((prev) =>
        editProject(prev, (p) => ({
          ...p,
          index: (p.index + direction + p.tabs.length) % p.tabs.length,
        })),
      );
      return;
    }
    const items = panes(tab.tree);
    const index = items.findIndex((p) => p.id === tab.active);
    selectPane(items[(index + direction + items.length) % items.length]!.id);
  }
  function toggleZoom() {
    setLayout((prev) =>
      editTab(prev, (item) => ({ ...item, zoom: !item.zoom })),
    );
  }
  async function run<T>(operation: () => Promise<T>) {
    if (action.current) return;
    action.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const result = await operation();
      refresh();
      return result;
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
    } finally {
      action.current = false;
      setBusy(false);
    }
  }
  async function newShell(axis?: Axis) {
    if (!project?.cwd || error || list || busy || launchOpen) return;
    const cwd = project.cwd;
    const created = await run(() =>
      client.launchTerminal({
        cwd,
        labels: roomId ? { "linger.room": roomId } : {},
      }),
    );
    if (!created) return;
    const pane = paneFor(coreId, created.terminal, true);
    setLayout((prev) => {
      const target = prev.projects[prev.index];
      const sameTarget =
        target?.cwd === cwd &&
        target?.tabs[target.index]?.active === tab?.active;
      return addPane(prev, pane, sameTarget ? axis : undefined);
    });
  }
  function terminate(pane: Pane) {
    if (confirm !== pane.id) {
      setConfirm(pane.id);
      return;
    }
    setConfirm(null);
    void run(async () => {
      const { terminal } = await client.getTerminal(pane.address);
      if (
        terminalIdentity(coreId, terminal) !== pane.id ||
        terminal.state !== "live"
      )
        throw Error(t(m.unreachablePane));
      await client.killTerminal(pane.address);
    });
  }
  function tool(
    icon: IconSvgElement,
    label: string,
    fn: () => void,
    disabled = false,
  ) {
    return (
      <Button
        size="compactIcon"
        title={label}
        aria-label={label}
        disabled={disabled}
        onClick={fn}
        tone="ghost"
      >
        <Icon icon={icon} size={15} />
      </Button>
    );
  }
  function ratio(path: string, value: number) {
    setLayout((prev) =>
      editTab(prev, (item) => ({
        ...item,
        tree: setRatio(item.tree, path, value),
      })),
    );
  }
  const disabled = !project?.cwd || busy || error || list;
  return (
    <div
      ref={root}
      className="flex h-full min-h-0 min-w-0 flex-col"
      data-testid="terminal-workspace"
      onKeyDownCapture={(event) => {
        if (event.nativeEvent.isComposing || event.repeat || list || launchOpen)
          return;
        if (!prefix) {
          if (
            event.ctrlKey &&
            !event.shiftKey &&
            !event.altKey &&
            !event.metaKey &&
            event.code === "KeyB"
          ) {
            event.preventDefault();
            event.stopPropagation();
            setPrefix(true);
          }
          return;
        }
        if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) return;
        setPrefix(false);
        if (event.ctrlKey && event.code === "KeyB") return;
        event.preventDefault();
        event.stopPropagation();
        switch (event.key) {
          case "%":
            void newShell("horizontal");
            break;
          case '"':
            void newShell("vertical");
            break;
          case "c":
            void newShell();
            break;
          case "o":
          case "ArrowRight":
          case "ArrowDown":
            cycle(1);
            break;
          case "ArrowUp":
          case "ArrowLeft":
            cycle(-1);
            break;
          case "n":
            cycle(1, true);
            break;
          case "p":
            cycle(-1, true);
            break;
          case "z":
            toggleZoom();
            break;
          case "?":
            setHelp((v) => !v);
            break;
        }
      }}
    >
      <div className="flex min-w-0 shrink-0 items-center gap-1 overflow-x-auto border-b border-border py-1">
        {tool(PanelLeftIcon, t(list ? m.closePanel : m.backToList), () =>
          setList((v) => !v),
        )}
        {project ? (
          <Select
            aria-label={t(m.project)}
            variant="field"
            className="h-7 min-h-0 min-w-20 max-w-64 truncate px-2 text-xs"
            value={String(layout.index)}
            onValueChange={(value) => {
              setList(false);
              setLayout((prev) => ({ ...prev, index: Number(value) }));
            }}
          >
            {layout.projects.map((p, i) => (
              <SelectItem key={p.cwd} value={String(i)}>
                {p.cwd}
              </SelectItem>
            ))}
          </Select>
        ) : null}
        {tool(
          Folder01Icon,
          t(m.launchTerminal),
          () => onLaunchOpen(true),
          busy,
        )}
        <div className="flex min-w-2 flex-1 items-center gap-1 overflow-x-auto">
          {project?.tabs.map((item, i) => {
            const name = panes(item.tree).find((p) => p.id === item.active)!;
            const term = visibleById.get(name.id);
            return (
              <Button
                key={i}
                size="compact"
                tone={item === tab ? "secondary" : "ghost"}
                aria-pressed={item === tab}
                onClick={() => {
                  setList(false);
                  setLayout((prev) =>
                    editProject(prev, (p) => ({ ...p, index: i })),
                  );
                }}
              >
                {term ? terminalDisplayName(term) : name.address}
              </Button>
            );
          })}
        </div>
        {tool(Add01Icon, t(m.newShell), () => void newShell(), disabled)}
        {tool(
          Layout2ColumnIcon,
          t(m.sideBySide),
          () => void newShell("horizontal"),
          disabled || !current,
        )}
        {tool(
          Layout2RowIcon,
          t(m.stacked),
          () => void newShell("vertical"),
          disabled || !current,
        )}
        {tool(
          tab?.zoom ? MinimizeScreenIcon : MaximizeScreenIcon,
          t(tab?.zoom ? m.restorePane : m.zoomPane),
          toggleZoom,
          !tab || list,
        )}
        {tool(KeyboardIcon, t(m.workspaceShortcuts), () => setHelp((v) => !v))}
        {tool(RefreshIcon, t(m.refresh), refresh)}
      </div>
      {help || prefix ? (
        <p className="bg-muted px-2 py-1.5 text-xs text-muted-foreground">
          {t(m.workspaceKeys)}
        </p>
      ) : null}
      {failure || error ? (
        <div className="text-xs text-app-danger" role="alert">
          {failure || t(m.unreachablePane)}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1">
        {list ? (
          <aside className="flex min-h-0 w-full max-w-lg flex-col p-2">
            {renderList({
              onSelect: (address) => {
                const term = visible.find((item) => item.address === address);
                if (term) attach(term);
              },
              selectedAddress: current?.address ?? null,
            })}
          </aside>
        ) : null}
        <div
          className={cn(
            "relative min-h-0 flex-1 overflow-hidden",
            list && "hidden",
          )}
          data-testid="terminal-grid"
        >
          {!tab ? (
            <div className="workspace-scrollbar flex h-full w-full flex-col items-center justify-start gap-4 overflow-y-auto px-4 py-6 sm:justify-center">
              {visible.length > 0 ? (
                <section className="w-full max-w-xl rounded-xl border border-border bg-card p-4 shadow-xs">
                  <h3 className="text-xs font-semibold text-foreground">
                    {t(m.launchRunningTerminalsHeading)} ({visible.length})
                  </h3>
                  <ul className="mt-2.5 flex flex-col gap-1.5">
                    {visible.slice(0, 5).map((term) => (
                      <li
                        className="flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-app-surface px-2.5 py-2"
                        key={terminalIdentity(coreId, term)}
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <span className="truncate font-mono text-xs text-foreground">
                            {terminalDisplayName(term)}
                          </span>
                          <HerdrCoreStatusPill terminal={term} compact />
                        </div>
                        <Button
                          onClick={() => attach(term)}
                          size="compact"
                          tone="secondary"
                          type="button"
                        >
                          {t(m.launchAttachAction)}
                        </Button>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
              {renderLaunch(
                project?.cwd ?? "",
                attach,
                () => onLaunchOpen(false),
                {
                  inline: true,
                },
              )}
            </div>
          ) : null}
          {shape.leaves.map(({ pane, box }) => {
            const term = visibleById.get(pane.id);
            const known = terminals.find(
              (item) => terminalIdentity(coreId, item) === pane.id,
            );
            const workItem = term?.labels?.["linger.work_item"];
            const focused = active === pane;
            const hidden = zoom && !focused;
            const toolbar = (writable: boolean) => (
              <div className="flex h-7 min-w-0 flex-1 items-center gap-1 text-xs">
                <button
                  className="min-w-0 flex-1 truncate text-left font-mono"
                  type="button"
                  onClick={() => selectPane(pane.id)}
                  title={pane.cwd}
                >
                  {term ? terminalDisplayName(term) : pane.address}
                </button>
                {workItem && onOpenWorkItem ? (
                  <button
                    className="max-w-24 truncate text-xs hover:underline"
                    type="button"
                    title={t(m.workItemBadge, { id: workItem })}
                    onClick={() => onOpenWorkItem(workItem)}
                  >
                    {workItem}
                  </button>
                ) : null}
                {term ? <HerdrCoreStatusPill terminal={term} compact /> : null}
                {writable && term?.state === "live" && !error ? (
                  <Button
                    tone={confirm === pane.id ? "danger" : "ghost"}
                    size="compact"
                    data-voice-risk="never"
                    aria-label={t(
                      confirm === pane.id ? m.confirmKillAction : m.killAction,
                    )}
                    title={t(m.killAction)}
                    onClick={() => terminate(pane)}
                  >
                    {confirm === pane.id ? (
                      t(m.confirmKillAction)
                    ) : (
                      <Icon icon={Delete02Icon} size={13} />
                    )}
                  </Button>
                ) : null}
                {tool(Cancel01Icon, t(m.detach), () =>
                  setLayout((prev) => detachPane(prev, pane.id)),
                )}
              </div>
            );
            return (
              <section
                key={pane.id}
                data-pane={pane.address}
                data-active={focused}
                onPointerDownCapture={() => {
                  if (!focused) selectPane(pane.id);
                }}
                onFocusCapture={() => {
                  if (!focused) selectPane(pane.id);
                }}
                style={position(zoom ? fullBox : box)}
                className={cn(
                  "absolute min-h-0 min-w-0 flex-col overflow-hidden rounded-md border p-1",
                  focused ? "border-ring" : "border-border",
                  hidden ? "hidden" : "flex",
                )}
              >
                {term?.state === "live" && !error ? (
                  <Suspense fallback={<span>{t(m.connectingPty)}</span>}>
                    <Xterm
                      key={String(pane.owned && canResumeShell(term))}
                      address={term.address}
                      client={client}
                      initialCols={term.cols}
                      initialRows={term.rows}
                      history={5000}
                      compact
                      toolbar={toolbar}
                      focused={focused && !list}
                      interactive={pane.owned && canResumeShell(term)}
                      scrollKey={
                        storageKey && storageKey + ".scroll." + pane.id
                      }
                      onModeChange={(enabled) => {
                        if (!enabled && pane.owned)
                          setLayout((prev) =>
                            editTab(prev, (item) => ({
                              ...item,
                              tree: mapTree(item.tree, (n) =>
                                "id" in n && n.id === pane.id
                                  ? { ...n, owned: false }
                                  : n,
                              )!,
                            })),
                          );
                      }}
                      onStatusMessage={(msg) => {
                        if (msg.type === "status" || msg.type === "closed")
                          refresh();
                      }}
                    />
                  </Suspense>
                ) : (
                  <>
                    {toolbar(false)}
                    <div
                      className="m-auto text-xs text-muted-foreground"
                      role="status"
                    >
                      {t(
                        known && known.state !== "live"
                          ? m.statusFinished
                          : known
                            ? m.filteredPane
                            : m.unreachablePane,
                      )}
                    </div>
                  </>
                )}
              </section>
            );
          })}
          {!zoom &&
            shape.handles.map(({ node, box, path }) => {
              const vertical = node.axis === "horizontal";
              const pos = position(box);
              const label = t(vertical ? m.sideBySide : m.stacked);
              return (
                <div
                  key={path}
                  role="slider"
                  aria-valuemin={15}
                  aria-valuemax={85}
                  aria-label={label}
                  aria-orientation={vertical ? "horizontal" : "vertical"}
                  aria-valuenow={Math.round(node.ratio * 100)}
                  tabIndex={0}
                  className={cn(
                    "absolute z-10 touch-none rounded hover:bg-ring/60 focus-visible:bg-ring",
                    vertical
                      ? "w-1.5 -translate-x-1/2 cursor-col-resize"
                      : "h-1.5 -translate-y-1/2 cursor-row-resize",
                  )}
                  style={
                    vertical
                      ? {
                          left: box.x + box.w * node.ratio + "%",
                          top: pos.top,
                          height: pos.height,
                        }
                      : {
                          top: box.y + box.h * node.ratio + "%",
                          left: pos.left,
                          width: pos.width,
                        }
                  }
                  onPointerDown={(e) => {
                    e.preventDefault();
                    e.currentTarget.setPointerCapture(e.pointerId);
                  }}
                  onPointerMove={(e) => {
                    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                    const rect =
                      e.currentTarget.parentElement!.getBoundingClientRect();
                    ratio(
                      path,
                      vertical
                        ? (((e.clientX - rect.left) * 100) / rect.width -
                            box.x) /
                            box.w
                        : (((e.clientY - rect.top) * 100) / rect.height -
                            box.y) /
                            box.h,
                    );
                  }}
                  onKeyDown={(e) => {
                    if (
                      [
                        "ArrowLeft",
                        "ArrowRight",
                        "ArrowUp",
                        "ArrowDown",
                      ].includes(e.key)
                    ) {
                      e.preventDefault();
                      ratio(
                        path,
                        node.ratio +
                          (e.key === "ArrowLeft" || e.key === "ArrowUp"
                            ? -0.05
                            : 0.05),
                      );
                    }
                  }}
                />
              );
            })}
        </div>
      </div>
      {launchOpen && tab
        ? renderLaunch(project?.cwd ?? "", attach, () => onLaunchOpen(false))
        : null}
    </div>
  );
}
