import type {
  TeamHubWorkItem,
  TeamHubWorkItemExternalLink,
  TeamHubWorkItemExternalLinkKind,
  TeamHubWorkItemPriority,
} from "@/features/teamhub/teamhub-types";

import { drawerStatusKey } from "./work-item-transitions";

export interface EditableExternalLink {
  id: number;
  kind: TeamHubWorkItemExternalLinkKind;
  label: string;
  ref: string;
  status?: string;
  summary?: string;
  url: string;
}

export interface WorkItemEditDraftState {
  baseline: TeamHubWorkItem;
  description: string;
  externalLinks: EditableExternalLink[];
  nextLinkId: number;
  priority: TeamHubWorkItemPriority;
  saveError: string | null;
  statusValue: string;
  title: string;
  waitReason: string;
  wakeSource: string;
}

export type WorkItemEditDraftAction =
  | { type: "addExternalLink" }
  | { id: number; type: "removeExternalLink" }
  | {
      id: number;
      patch: Partial<
        Pick<EditableExternalLink, "kind" | "label" | "ref" | "url">
      >;
      type: "updateExternalLink";
    }
  | { baseline: TeamHubWorkItem; type: "setBaseline" }
  | { description: string; type: "setDescription" }
  | { item: TeamHubWorkItem; type: "loadLatest" }
  | { priority: TeamHubWorkItemPriority; type: "setPriority" }
  | { saveError: string | null; type: "setSaveError" }
  | { statusValue: string; type: "setStatusValue" }
  | { title: string; type: "setTitle" }
  | { waitReason: string; type: "setWaitReason" }
  | { wakeSource: string; type: "setWakeSource" };

function editableExternalLinksFrom(
  links: readonly TeamHubWorkItemExternalLink[] | undefined,
): EditableExternalLink[] {
  return (links ?? []).map((link, index) => ({
    id: index + 1,
    kind: link.kind,
    label: link.label,
    ref: link.ref ?? "",
    status: link.status,
    summary: link.summary,
    url: link.url ?? "",
  }));
}

export function normalizeExternalLink(
  link: Pick<
    TeamHubWorkItemExternalLink,
    "kind" | "label" | "ref" | "status" | "summary" | "url"
  >,
): TeamHubWorkItemExternalLink {
  const url = link.url?.trim();
  const ref = link.ref?.trim();
  const status = link.status?.trim();
  const summary = link.summary?.trim();
  return {
    kind: link.kind,
    label: link.label.trim(),
    ...(ref ? { ref } : {}),
    ...(status ? { status } : {}),
    ...(summary ? { summary } : {}),
    ...(url ? { url } : {}),
  };
}

export function externalLinksEqual(
  left: readonly TeamHubWorkItemExternalLink[],
  right: readonly TeamHubWorkItemExternalLink[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((entry, index) => {
    const other = right[index]!;
    return (
      entry.kind === other.kind &&
      entry.label === other.label &&
      (entry.url ?? "") === (other.url ?? "") &&
      (entry.ref ?? "") === (other.ref ?? "") &&
      (entry.status ?? "") === (other.status ?? "") &&
      (entry.summary ?? "") === (other.summary ?? "")
    );
  });
}

export function createInitialEditDraft(
  item: TeamHubWorkItem,
): WorkItemEditDraftState {
  const externalLinks = editableExternalLinksFrom(item.external_links);
  return {
    baseline: item,
    description: typeof item.description === "string" ? item.description : "",
    externalLinks,
    nextLinkId: externalLinks.length + 1,
    priority: item.priority,
    saveError: null,
    statusValue: drawerStatusKey(item.state, item.resolution),
    title: item.title,
    waitReason: item.wait_reason ?? "",
    wakeSource: item.wake_source ?? "",
  };
}

export function workItemEditDraftReducer(
  state: WorkItemEditDraftState,
  action: WorkItemEditDraftAction,
): WorkItemEditDraftState {
  switch (action.type) {
    case "addExternalLink":
      return {
        ...state,
        externalLinks: [
          ...state.externalLinks,
          {
            id: state.nextLinkId,
            kind: "url",
            label: "",
            ref: "",
            url: "",
          },
        ],
        nextLinkId: state.nextLinkId + 1,
      };
    case "removeExternalLink":
      return {
        ...state,
        externalLinks: state.externalLinks.filter(
          (link) => link.id !== action.id,
        ),
      };
    case "updateExternalLink":
      return {
        ...state,
        externalLinks: state.externalLinks.map((link) =>
          link.id === action.id ? { ...link, ...action.patch } : link,
        ),
      };
    case "setBaseline":
      return { ...state, baseline: action.baseline };
    case "setDescription":
      return { ...state, description: action.description };
    case "loadLatest":
      return createInitialEditDraft(action.item);
    case "setPriority":
      return { ...state, priority: action.priority };
    case "setSaveError":
      return { ...state, saveError: action.saveError };
    case "setStatusValue":
      return { ...state, statusValue: action.statusValue };
    case "setTitle":
      return { ...state, title: action.title };
    case "setWaitReason":
      return { ...state, waitReason: action.waitReason };
    case "setWakeSource":
      return { ...state, wakeSource: action.wakeSource };
  }
}
