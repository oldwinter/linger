// Renderer contract. Paths, fingerprints, and executable plans stay in Desktop.
export interface OrganizerRule {
  group: "Images" | "Documents" | "Media" | "Archives" | "Other";
  folder: string;
  prefix: string;
  tidy: boolean;
  enabled: boolean;
}
export type OrganizerIssue = "invalid" | "changed" | "occupied" | "failed";
export interface OrganizerItem {
  source: string;
  folder: string;
  name: string;
  group: OrganizerRule["group"];
  state: "pending" | "excluded" | "moving" | "moved" | "restoring" | "restored";
  issue?: OrganizerIssue;
}
export interface OrganizerPlan {
  rules: OrganizerRule[];
  items: OrganizerItem[];
  skipped: number;
}
export interface OrganizerBatch {
  id: string;
  created: number;
  undoing: boolean;
  stale?: boolean;
  items: OrganizerItem[];
}
export type OrganizerCommand =
  | { action: "cancelPick" }
  | { action: "pick"; tenantId: string; computerId: string }
  | {
      action: "preview" | "save";
      token: string;
      rules: OrganizerRule[];
      exclude: string[];
    }
  | { action: "run" | "stop" | "close"; token: string }
  | { action: "history"; token: string; page: number }
  | { action: "resume" | "undo"; token: string; batchId: string };
export interface OrganizerView {
  token: string;
  folder: string;
  plan?: OrganizerPlan;
  batches: OrganizerBatch[];
  more: boolean;
  page: number;
}
export interface OrganizerResult {
  code?: OrganizerIssue | "denied" | "busy" | "cancelled" | "stopped";
  view?: OrganizerView;
}
export type FileOrganizer = (
  command: OrganizerCommand,
) => Promise<OrganizerResult>;
