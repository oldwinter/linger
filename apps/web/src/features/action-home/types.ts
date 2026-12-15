import type { components } from "@linger/wire-contracts/teamhub-public/types";

export type ActionHomeSource = components["schemas"]["ActionHomeSource"];
export type ActionHomeVerbKind = components["schemas"]["ActionHomeVerbKind"];
export type ActionHomePriority = components["schemas"]["ActionHomePriority"];
export type ActionHomeItem = components["schemas"]["ActionHomeItem"];
export type ActionHomeMuteRule = components["schemas"]["ActionHomeMuteRule"];
export type ActionHomeCounts = components["schemas"]["ActionHomeCounts"];
export type ActionHomeFeedResponse =
  components["schemas"]["ActionHomeFeedResponse"];
export type ActionHomeMuteCreateRequest =
  components["schemas"]["ActionHomeMuteCreateRequest"];
export type ActionHomeTrackingActionKind =
  components["schemas"]["ActionHomeTrackingActionKind"];

export type ActionHomeVariant =
  | "home"
  | "chat-strip"
  | "briefing"
  | "live-center";

export interface ActionHomeReceipt {
  readonly id: string;
  readonly tone: "success" | "neutral" | "danger";
  readonly message: string;
  readonly detailLink?: {
    readonly label: string;
    readonly to: string;
  };
  readonly undo?: {
    readonly label: string;
    readonly run: () => Promise<void>;
  };
}
