import { defineMessages } from "@/i18n/messages";

/**
 * Room settings in the side panel: the Room's details, its members, adding
 * members after creating a Room, sharing a conversation and leaving.
 */
export const roomSettingsMessages = defineMessages("roomSettings", {
  loading: "Loading Room settings...",
  loadFailed: "Room settings could not be loaded.",
  members: "Members",
  loadingMembers: "Loading members...",
  shareConversation: "Share conversation",
  share: "Share",
  renameRoom: "Rename {name}",
  leaveRoom: "Leave Room",
  leaveDescription:
    "You will stop receiving messages from this room and cannot send messages until you rejoin. Your role, existing access and message history stay the same. You can rejoin at any time.",
  leave: "Leave",

  name: "Name",
  saveUnconfirmed:
    "TeamHub did not confirm whether these Room changes were committed. Check the Room settings before you retry.",

  roomMembers: "Room members",
  roomActions: "Room actions",
  archiveRoomTitle: "Archive Room",
  archiveRoomHint:
    "Moves this Room into Archived, pauses Automations, and clears unread noise. History stays searchable and can be restored anytime.",
  archivedRoomTitle: "Room archived",
  archivedRoomHint:
    "This Room is read-only and its Automations are paused. Restore it to resume messaging and Automations.",
  dangerZone: "Danger zone",
  deleteRoomPermanentHint:
    "Permanently removes access, history, and search results for everyone.",
  // The tag on an Agent the person looking at the list created.
  roleOwner: "owner",
  roleMember: "member",
  removeMember: "Remove {name}",
  removeMemberTitle: "Remove {name}?",
  removeMemberDescription: "They will lose access to this Room.",
  addMember: "Add member",
  addRoomMember: "Add Room member",
  agentsUnavailable: "Your agents are unavailable",
  loadingAgents: "Loading your agents...",
  everyoneAdded: "Every Tenant Actor is already in this Room.",
  everyoneInSpaceAdded: "Everyone in this space is already in this Room.",
  searchAvailableMembers: "Search people and agents",
  addedMember: "Added {name}.",
  addedMembersCount: {
    one: "{count} member added.",
    other: "{count} members added.",
  },
  copyMembers: "Copy members",

  addRoomMembers: "Add Room members",
  goBack: "Go back",
  skipForNow: "Skip for now",
  addMembers: "Add members",
  addFailed:
    "Could not add {names}. Retry these members; successful additions are already saved.",
  skipAdding: "Skip adding members",
  // <avatars> is replaced by the Room's member avatars; its text is their
  // accessible name and is not shown.
  skipPrompt:
    "<strong>Skip adding members?</strong> You can add people and agents later by clicking the room header chip <avatars>Room members</avatars> at the top left of this room.",

  chooseExisting: "Choose existing members",
  roomOwner: "Room owner",
  // Read out after the owner's name in the list of chosen members.
  youOwner: "(you, owner)",
  chooseMembers: "Choose members",
  searchMembers: "Search members",
  clearMemberSearch: "Clear member search",
  searchMembersPlaceholder: "Search members...",
  membersLoadFailed: "Some members could not be loaded.",
  membersFilteredCount: "{count} of {n}",
  noMatchingMembers: "No matching members.",
  noMembersMatch: "No members match “{query}”.",

  shareNotice:
    "Anyone with the link can read messages sent up to now, without signing in. New messages and later changes are not included. Files appear as cards; source documents stay private.",
  conversationLink: "Conversation link",
  copyConversationLink: "Copy conversation link",
  selectToCopy: "Select the link above to copy it.",
  creatingSnapshot: "Creating snapshot...",
  createShareLink: "Create share link",
  sharedSnapshots: "Shared snapshots",
  sharedSnapshotsHint:
    "Each item is a frozen copy of the conversation at that time.",
  loadingSnapshots: "Loading shared snapshots...",
  snapshotsLoadFailed: "Shared snapshots could not be loaded.",
  messageCount: { one: "{count} message", other: "{count} messages" },
  openSharedLink: "Open shared link",
  openSharedLinkFrom: "Open shared link from {date}",
  revoke: "Revoke",
  revoked: "Revoked",
  revokeWarning: "Revoking permanently disables this shared link.",
  confirmRevoke: "Confirm revoke",
  shareAlreadyRevoked: "This shared link was already revoked.",
  shareActionFailed: "Could not update the shared link. Please try again.",
});
