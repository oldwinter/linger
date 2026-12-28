import { createElement, type ComponentType } from "react";
import { Navigate, useParams } from "react-router";

import { createCoreModuleRouteComponent } from "@/features/core-modules/route";
import { createExperimentalRouteComponent } from "@/features/labs/route";

export type LibraryRouteKey =
  | "layout"
  | "documents-index"
  | "mark-moment"
  | "unified-document"
  | "wiki-preview"
  | "wiki-collection"
  | "day"
  | "remembered"
  | "introduction"
  | "life"
  | "life-alchemy"
  | "changed"
  | "carry-decision"
  | "up-next"
  | "meetings-ask"
  | "meetings-keep"
  | "meetings"
  | "meeting-reminders"
  | "day-shape"
  | "meeting-story"
  | "pinned-cards"
  | "review-cards"
  | "week";

function RetiredReviewCardsRedirect() {
  const { tenantId } = useParams();
  const target = tenantId
    ? `/t/${encodeURIComponent(tenantId)}/library/wiki`
    : "/";
  return createElement(Navigate, { replace: true, to: target });
}

export async function loadLibraryRoute(
  key: LibraryRouteKey,
): Promise<{ Component: ComponentType }> {
  switch (key) {
    case "layout":
      return {
        Component: (await import("@/features/library/library-layout"))
          .LibraryLayout,
      };
    case "documents-index":
      return {
        Component: (await import("@/features/library/library-documents-page"))
          .LibraryDocumentsPage,
      };
    case "mark-moment":
      return {
        Component: (await import("@/features/rooms/documents/mark-moment-page"))
          .MarkMomentPage,
      };
    case "unified-document": {
      const { preloadUnifiedDocumentPage } =
        await import("@/features/rooms/documents/document-route-preload");
      const { UnifiedDocumentPage } = await preloadUnifiedDocumentPage();
      return { Component: UnifiedDocumentPage };
    }
    case "wiki-preview":
      return {
        Component: createCoreModuleRouteComponent(
          "personal-knowledge",
          async () => ({
            Component: (await import("@/features/wiki/wiki-preview-page"))
              .WikiPreviewPage,
          }),
        ),
      };
    case "wiki-collection":
      return {
        Component: createCoreModuleRouteComponent(
          "personal-knowledge",
          async () => ({
            Component: (await import("@/features/wiki/wiki-collection-page"))
              .WikiCollectionPage,
          }),
        ),
      };
    case "day":
      return {
        Component: (await import("@/features/memory/day-review-page"))
          .DayReviewPage,
      };
    case "remembered":
      return {
        Component: (await import("@/features/wiki/remembered-page"))
          .RememberedPage,
      };
    case "introduction":
      return {
        Component: (await import("@/features/wiki/introduction-page"))
          .IntroductionPage,
      };
    case "life":
      return {
        Component: (await import("@/features/wiki/life-page")).LifePage,
      };
    case "life-alchemy":
      return {
        Component: createExperimentalRouteComponent(
          "life-alchemy",
          async () => ({
            Component: (
              await import("@/features/life-alchemy/life-alchemy-page")
            ).LifeAlchemyPage,
          }),
        ),
      };
    case "changed":
      return {
        Component: (await import("@/features/library/library-week-page"))
          .LibraryWeekPage,
      };
    case "carry-decision":
      return {
        Component: (await import("@/features/memory/carry-decision-page"))
          .CarryDecisionPage,
      };
    case "up-next":
      return {
        Component: (await import("@/features/memory/up-next-page")).UpNextPage,
      };
    case "meetings-ask":
      return {
        Component: (await import("@/features/memory/ask-meeting-page"))
          .AskMeetingPage,
      };
    case "meetings-keep":
      return {
        Component: (await import("@/features/memory/keep-meeting-page"))
          .KeepMeetingPage,
      };
    case "meetings":
      return {
        Component: (await import("@/features/memory/meeting-page")).MeetingPage,
      };
    case "meeting-reminders":
      return {
        Component: (await import("@/features/memory/meeting-reminders-page"))
          .MeetingRemindersPage,
      };
    case "day-shape":
      return {
        Component: (await import("@/features/memory/day-shape-page"))
          .DayShapePage,
      };
    case "meeting-story":
      return {
        Component: (await import("@/features/memory/meeting-story-page"))
          .MeetingStoryPage,
      };
    case "pinned-cards":
      return {
        Component: createExperimentalRouteComponent(
          "tear-off-pinned-cards",
          async () => ({
            Component: (
              await import("@/features/pinned-widgets/pinned-widgets-page")
            ).PinnedWidgetsPage,
          }),
        ),
      };
    case "review-cards":
      return {
        Component: RetiredReviewCardsRedirect,
      };
    case "week":
      return {
        Component: (await import("@/features/memory/week-memory-page"))
          .WeekMemoryPage,
      };
  }
}
