import { defineMessages } from "@/i18n/messages";

/** Live specialist Work Items surfaced inside a 1:1 Direct Room. */
export const directRoomWorkItemsMessages = defineMessages(
  "directRoomWorkItems",
  {
    activeTasksRegion: "Active background tasks",
    activeTasksCount: {
      one: "{count} active background task",
      other: "{count} active background tasks",
    },
    showAllTasks: "Show all ({count})",
    showMoreRecent: "Show more ({count})",
    collapseTasks: "Collapse",
    fromRoom: "From {room}",
    externalAssignment: "Assigned from another Room",
    externalBadge: "Delegated",
    inspectTask: "Inspect {title}",
    statusRunning: "Running",
    statusWaitingApproval: "Waiting for approval",
    statusInProgress: "In progress",
    statusWaiting: "Waiting",
    statusCompleted: "Completed",
    statusFailed: "Failed",
    statusCanceled: "Canceled",
    statusOpen: "Open",
    emptyActiveHeading: "{name} is working on background tasks",
    emptyRecentHeading: "Recent background tasks for {name}",
    emptySubheading:
      "Message here anytime, or open a task below to inspect live progress.",
    sectionActive: "Active tasks",
    sectionRecent: "Recently completed",
    sectionOther: "Other tasks",
    updatedAgo: "Updated {time}",
    panelTitle: "Assigned tasks",
    panelEmpty: "No active or recent tasks assigned to this Agent.",
    panelLoadFailed: "Could not load tasks right now.",
    panelNeedsRoom: "Open this Agent from a Room to view its assigned tasks.",
  },
);
