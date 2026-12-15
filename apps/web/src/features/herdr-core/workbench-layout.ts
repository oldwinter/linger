import { isRecord } from "@linger/service-kit";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { HerdrCoreApiError, type HerdrCoreClient } from "./api";
import {
  addPane,
  mapTree,
  panes,
  restoreLayout,
  type Layout,
  type Pane,
} from "./terminal-layout";
import { terminalIdentity } from "./terminal-project";
import type { HerdrCoreDocResponse, HerdrCoreTerminal } from "./types";

const DOCUMENT = "linger-workbench";

function leaves(layout: Layout) {
  return layout.projects.flatMap((project) =>
    project.tabs.flatMap((tab) => panes(tab.tree)),
  );
}

function mapPanes(layout: Layout, change: (pane: Pane) => Pane): Layout {
  return {
    projects: layout.projects.map((project) => ({
      cwd: project.cwd,
      tabs: project.tabs.map((tab) => {
        const tree = mapTree(tab.tree, (node) =>
          "id" in node ? change(node) : node,
        )!;
        return { tree, active: tab.active, zoom: tab.zoom };
      }),
      index: project.index,
    })),
    index: layout.index,
  };
}

// Write grants belong to the local launch receipt, never to a shared document.
export function sharedLayout(layout: Layout) {
  return mapPanes(layout, ({ id, address, cwd }) => ({
    id,
    address,
    owned: false,
    cwd,
  }));
}

function withLocalGrants(remote: Layout, local: Layout) {
  const owned = new Map(
    leaves(local)
      .filter((p) => p.owned)
      .map((p) => [p.id, p.address]),
  );
  return mapPanes(remote, (pane) => ({
    ...pane,
    owned: owned.get(pane.id) === pane.address,
  }));
}

// A kept program can restart with a new PID. A recycled address without the
// original core and creation timestamp must remain disconnected.
export function recoverKept(
  layout: Layout,
  coreId: string,
  terminals: readonly HerdrCoreTerminal[],
) {
  const kept = new Map(
    terminals
      .filter((t) => t.keep && t.created_ms && t.pid && t.state === "live")
      .map((t) => [t.address, t]),
  );
  if (!kept.size) return layout;
  const ids = new Set(leaves(layout).map((p) => p.id));
  const replaced = new Map<string, string>();
  const next = mapPanes(layout, (pane) => {
    const term = kept.get(pane.address);
    if (!term) return pane;
    const id = terminalIdentity(coreId, term);
    if (ids.has(id)) return pane;
    let old: unknown;
    try {
      old = JSON.parse(pane.id);
    } catch {
      return pane;
    }
    if (
      !Array.isArray(old) ||
      old[0] !== coreId ||
      old[1] !== term.address ||
      old[2] !== term.created_ms
    )
      return pane;
    ids.add(id);
    replaced.set(pane.id, id);
    return { ...pane, id, owned: false };
  });
  if (!replaced.size) return layout;
  for (const project of next.projects)
    for (const tab of project.tabs)
      tab.active = replaced.get(tab.active) ?? tab.active;
  return next;
}

function readDocument(doc: HerdrCoreDocResponse, scope: string) {
  if (!Number.isSafeInteger(doc.version) || doc.version < 0) return null;
  if (doc.version === 0 && doc.value == null)
    return { layouts: {}, remote: undefined };
  if (
    !isRecord(doc.value) ||
    doc.value.schema !== 1 ||
    !isRecord(doc.value.layouts)
  )
    return null;
  const layouts = doc.value.layouts;
  if (!Object.hasOwn(layouts, scope)) return { layouts, remote: undefined };
  const raw = layouts[scope];
  if (!isRecord(raw) || !Array.isArray(raw.projects)) return null;
  const projects = raw.projects;
  const remote = restoreLayout(JSON.stringify(raw));
  if (
    remote.projects.length !== raw.projects.length ||
    remote.index !== raw.index ||
    remote.projects.some((project, i) => {
      const original = projects[i];
      return (
        !isRecord(original) ||
        !Array.isArray(original.tabs) ||
        project.tabs.length !== original.tabs.length
      );
    })
  )
    return null;
  return { layouts, remote: sharedLayout(remote) };
}

export function useWorkbenchLayout(
  client: HerdrCoreClient,
  scope: string | undefined,
  coreId: string | null | undefined,
  layout: Layout,
  setLayout: Dispatch<SetStateAction<Layout>>,
  open: boolean,
  dragging: boolean,
) {
  const cache = useQueryClient();
  const queryKey = useMemo(
    () => ["herdr-core", "doc", DOCUMENT, scope, coreId, client.transportMode],
    [scope, coreId, client.transportMode],
  );
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => client.getDoc(DOCUMENT, undefined, signal),
    enabled: Boolean(scope && coreId && open),
    refetchOnMount: "always",
    retry: false,
    refetchInterval: ({ state }) =>
      !open ||
      (state.error instanceof HerdrCoreApiError &&
        state.error.kind === "not_implemented")
        ? false
        : 15_000,
  });
  const initial = useRef(layout);
  const base = useRef<Layout | undefined>(undefined);
  const version = useRef(-1);
  const [saving, setSaving] = useState(false);
  const [failedAttempt, setFailedAttempt] = useState<{
    readonly dataUpdatedAt: number;
    readonly serialized: string;
  } | null>(null);
  const shared = useMemo(() => sharedLayout(layout), [layout]);
  const serialized = useMemo(() => JSON.stringify(shared), [shared]);
  const {
    data,
    dataUpdatedAt,
    isFetching,
    isError,
    isFetchedAfterMount,
    refetch,
  } = query;
  useEffect(() => {
    if (!open) {
      setFailedAttempt(null);
    }
  }, [open, scope, coreId]);
  useEffect(() => {
    if (
      !open ||
      !scope ||
      !coreId ||
      dragging ||
      saving ||
      !data ||
      isFetching ||
      isError ||
      !isFetchedAfterMount ||
      (failedAttempt !== null &&
        failedAttempt.dataUpdatedAt === dataUpdatedAt &&
        failedAttempt.serialized === serialized) ||
      data.version < version.current
    )
      return;
    const doc = readDocument(data, scope);
    if (!doc) return;
    const previous = base.current;
    const remote = doc.remote;
    if (data.version > version.current) {
      version.current = data.version;
      base.current = remote;
      if (
        remote &&
        JSON.stringify(remote) !== serialized &&
        JSON.stringify(remote) !== JSON.stringify(previous)
      ) {
        // Remote wins simultaneous edits to existing panes. Keep tabs opened
        // locally while loading or racing a CAS, including deep link targets.
        const before = new Set(
          leaves(previous ?? initial.current).map((p) => p.id),
        );
        let next = withLocalGrants(remote, layout);
        for (const pane of leaves(layout)) {
          if (!before.has(pane.id)) next = addPane(next, pane);
        }
        setLayout(next);
        return;
      }
    }
    if (
      remote ? serialized === JSON.stringify(remote) : !layout.projects.length
    )
      return;
    const value = {
      schema: 1,
      layouts: { ...doc.layouts, [scope]: shared },
    };
    setSaving(true);
    void client
      .putDoc(DOCUMENT, value, { version: data.version })
      .then((result) => {
        if (result.version <= data.version) {
          setFailedAttempt({ dataUpdatedAt, serialized });
          return;
        }
        setFailedAttempt(null);
        base.current = shared;
        version.current = result.version;
        cache.setQueryData<HerdrCoreDocResponse>(queryKey, (existing) =>
          existing && existing.version > result.version
            ? existing
            : { version: result.version, value },
        );
      })
      .catch((error: unknown) => {
        setFailedAttempt({ dataUpdatedAt, serialized });
        if (isRecord(error) && error.status === 409) void refetch();
      })
      .finally(() => setSaving(false));
  }, [
    client,
    open,
    scope,
    coreId,
    layout,
    shared,
    serialized,
    setLayout,
    dragging,
    data,
    dataUpdatedAt,
    isFetching,
    isFetchedAfterMount,
    isError,
    refetch,
    cache,
    queryKey,
    saving,
    failedAttempt,
  ]);
}
