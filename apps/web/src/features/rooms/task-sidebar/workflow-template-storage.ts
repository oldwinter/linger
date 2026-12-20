export const WORKFLOW_TEMPLATE_STORAGE_PREFIX = "lingerx.workflow-templates.v1";

const WORKFLOW_TEMPLATE_STORAGE_EVENT = "lingerx-workflow-templates-changed";

export function workflowTemplateStorageKey(tenantId: string, roomId: string) {
  return `${WORKFLOW_TEMPLATE_STORAGE_PREFIX}:${tenantId}:${roomId}`;
}

export function readWorkflowTemplateStorage(key: string): unknown {
  if (typeof window === "undefined") return undefined;
  try {
    const value = window.localStorage.getItem(key);
    return value ? JSON.parse(value) : undefined;
  } catch {
    return undefined;
  }
}

export function writeWorkflowTemplateStorage(key: string, value: unknown) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(key, JSON.stringify(value));
  window.dispatchEvent(new Event(WORKFLOW_TEMPLATE_STORAGE_EVENT));
}

export function clearWorkflowTemplates() {
  if (typeof window === "undefined") return;
  for (const key of Object.keys(window.localStorage)) {
    if (key.startsWith(`${WORKFLOW_TEMPLATE_STORAGE_PREFIX}:`)) {
      window.localStorage.removeItem(key);
    }
  }
  window.dispatchEvent(new Event(WORKFLOW_TEMPLATE_STORAGE_EVENT));
}

export function hasWorkflowTemplates() {
  if (typeof window === "undefined") return false;
  return Object.keys(window.localStorage).some((key) =>
    key.startsWith(`${WORKFLOW_TEMPLATE_STORAGE_PREFIX}:`),
  );
}

export function subscribeWorkflowTemplates(listener: () => void) {
  if (typeof window === "undefined") return () => undefined;
  const onChange = () => listener();
  window.addEventListener(WORKFLOW_TEMPLATE_STORAGE_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(WORKFLOW_TEMPLATE_STORAGE_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}
