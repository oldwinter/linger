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
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
    window.dispatchEvent(new Event(WORKFLOW_TEMPLATE_STORAGE_EVENT));
  } catch {
    // Storage can be full or blocked in privacy-restricted browser contexts.
  }
}

export function clearWorkflowTemplates() {
  if (typeof window === "undefined") return;
  try {
    const storage = window.localStorage;
    const prefix = `${WORKFLOW_TEMPLATE_STORAGE_PREFIX}:`;
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (key?.startsWith(prefix)) {
        storage.removeItem(key);
      }
    }
  } catch {
    // Storage can be blocked in privacy-restricted browser contexts.
  }
  window.dispatchEvent(new Event(WORKFLOW_TEMPLATE_STORAGE_EVENT));
}

export function hasWorkflowTemplates() {
  if (typeof window === "undefined") return false;
  try {
    const storage = window.localStorage;
    const prefix = `${WORKFLOW_TEMPLATE_STORAGE_PREFIX}:`;
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key?.startsWith(prefix)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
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
