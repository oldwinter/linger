import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  notifyPreferenceChange,
  removePreferenceKeys,
  storedPreferenceKeys,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";
import { type Field, validFields } from "./extraction";

const prefix = ACCOUNT_PREFERENCE_KEY_PREFIXES.documentTableTemplates;
const event = "document-table-templates-changed";

export interface Template {
  name: string;
  fields: Field[];
}

export function templateKey(accountId: string, tenantId: string) {
  return (
    prefix + encodeURIComponent(accountId) + ":" + encodeURIComponent(tenantId)
  );
}

export function readTemplates(key: string): Template[] {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(key) ?? "[]");
    if (!Array.isArray(saved)) return [];
    return saved
      .slice(0, 20)
      .filter(
        (item): item is Template =>
          item &&
          typeof item.name === "string" &&
          !!item.name.trim() &&
          item.name.length <= 60 &&
          Array.isArray(item.fields) &&
          validFields(item.fields),
      );
  } catch {
    return [];
  }
}

export function writeTemplates(key: string, templates: Template[]) {
  try {
    if (templates.length > 20) return false;
    if (!templates.length) window.localStorage.removeItem(key);
    else
      window.localStorage.setItem(
        key,
        JSON.stringify(
          templates.map(({ name, fields }) => ({
            name,
            fields: fields.map(({ name, type }) => ({ name, type })),
          })),
        ),
      );
    notifyPreferenceChange(event);
    return true;
  } catch {
    return false;
  }
}

export function subscribeTemplates(listener: () => void) {
  return subscribePreferenceChange(event, listener);
}

export function clearTemplates() {
  removePreferenceKeys([prefix]);
  notifyPreferenceChange(event);
}

export function hasTemplates() {
  return storedPreferenceKeys([prefix]).length > 0;
}
