import type { components } from "@linger/wire-contracts/teamhub-public/types";

export type StudioAgentState = components["schemas"]["StudioAgentState"];
export type StudioLighting = components["schemas"]["StudioLighting"];
export type LiveStudioAgentEntry =
  components["schemas"]["LiveStudioAgentEntry"];
export type LiveStudioHandoffEdgeKind =
  components["schemas"]["LiveStudioHandoffEdgeKind"];
export type LiveStudioHandoffEdge =
  components["schemas"]["LiveStudioHandoffEdge"];
export type LiveStudioSnapshotResponse =
  components["schemas"]["LiveStudioSnapshotResponse"];
export type LiveStudioTimelapseEventKind =
  components["schemas"]["LiveStudioTimelapseEventKind"];
export type LiveStudioTimelapseSummary =
  components["schemas"]["LiveStudioTimelapseSummary"];
export type LiveStudioTimelapseEvent =
  components["schemas"]["LiveStudioTimelapseEvent"];
export type LiveStudioTimelapseResponse =
  components["schemas"]["LiveStudioTimelapseResponse"];

export type TimelapseAspectRatio = "16:9" | "9:16";

export type DecisionRiskLevel = "standard" | "high";
