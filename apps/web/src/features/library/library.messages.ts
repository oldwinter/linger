import { defineMessages } from "@/i18n/messages";

/** The Library pages: the file list, the sidebar trees and their dialogs. */
export const libraryMessages = defineMessages("library", {
  // The Library home: heading, tabs and the New menu.
  title: "Library",
  libraryViews: "Library views",
  myPages: "My pages",
  sharedWithMe: "Shared with me",
  meetings: "Meetings",
  ownedEmpty: "No documents created by you",
  sharedEmpty: "No documents shared with you",
  newMenu: "New",
  newFile: "New page",
  newFolder: "New folder",
  importFile: "Import",
  uploadFolder: "Upload folder",
  extractTable: "Extract a table from files",
  createInMyPages: "Create in My pages",
  releaseToUploadTo: "Release to upload to {folder}",
  loadingHistory: "Loading history…",

  // Recent cards and the file list.
  recent: "Recent",
  lastEdited: "Last edited {time}",
  recentPrevious: "Previous",
  recentNext: "Next",
  loadingDocuments: "Loading documents…",
  recentUnavailable: "Recent documents are unavailable.",
  listUnavailable: "Document list is unavailable.",
  viewDocuments: "{view} documents",
  actionsFor: "Actions for {name}",
  visibleIn: "Visible in {places}",
  noLinkedContext: "No linked context",
  uploadQueued: "{filename} upload queued",
  uploadUploading: "{filename} upload uploading",

  // Atomic actions on files from one source folder.
  cannotDeleteFiles: {
    one: "You can’t delete {count} file.",
    other: "You can’t delete {count} files.",
  },
  deselectLocked: "Deselect these files",
  selectionFolder: "Select files from one folder at a time.",
  selectionLimit: "Select up to {limit} files at a time.",
  selectionChanged:
    "The selection or your access has changed. Close this dialog and review your selection.",
  deleteFilesTitle: {
    one: "Delete {count} file?",
    other: "Delete {count} files?",
  },

  // Filters and one open folder.
  sortDocuments: "Sort documents",
  sortByModified: "Sort by last modified",
  sortByName: "Sort by name",
  sortBySize: "Sort by largest",
  quickFilters: "Quick filters",
  filterLargeFiles: "Large files (>5 MB)",
  filterAssistantOutputs: "Assistant outputs",
  filterUnlinked: "Unlinked",
  selectAll: "Select all",
  deselectAll: "Deselect all",
  selectedFileCount: { one: "{count} file", other: "{count} files" },
  selectedFolderCount: { one: "{count} folder", other: "{count} folders" },
  moveToTrash: "Move to Trash",
  quickDeleteFile: "Move {name} to Trash",
  movedToTrashToast: "Moved {title} to Trash",
  movedManyToTrashToast: {
    one: "Moved {count} file to Trash",
    other: "Moved {count} files to Trash",
  },
  movedToTrashNoUndoToast: "Deleted {title}.",
  undo: "Undo",
  undoAll: "Undo all",
  restoredToast: "Restored {title}",
  restoredManyToast: {
    one: "Restored {count} file",
    other: "Restored {count} files",
  },
  restoreFailed: "Could not restore {title}.",
  restoreManyFailed:
    "Restored {restored} of {total} files; {failed} could not be restored.",
  trashButton: "Trash",
  trashTitle: "Trash",
  trashEmptyTitle: "Trash is empty",
  trashEmptyBody:
    "Files you delete stay here until you restore them or empty Trash to free up space.",
  trashSummary: {
    one: "{count} file · {size}",
    other: "{count} files · {size}",
  },
  trashSummaryWithLogical: {
    one: "{count} file · up to {size} reclaimable ({logical} total)",
    other: "{count} files · up to {size} reclaimable ({logical} total)",
  },
  trashShowingCount: "Showing {loaded} of {total}",
  trashLoadMore: "Load more",
  trashLoadingMore: "Loading more…",
  trashSnapshotChanged:
    "Trash changed while this dialog was open. Review the updated list and confirm again.",
  trashSnapshotChangedRefreshFailed:
    "Trash changed before deletion started, so no files were permanently deleted. Refreshing the list also failed; reload manually before retrying.",
  trashSelectionChangedNotice: {
    one: "{count} selected file changed state and was deselected. Review the updated list before continuing.",
    other:
      "{count} selected files changed state and were deselected. Review the updated list before continuing.",
  },
  trashLoading: "Loading Trash…",
  trashUnavailable: "Trash is unavailable.",
  trashRestore: "Restore",
  trashRestoreSelected: "Restore selected ({count})",
  trashPurgeSelected: "Delete permanently ({count})",
  trashEmptyAction: "Empty Trash (Free {size})",
  trashEmptyConfirmTitle: "Empty Trash permanently?",
  trashEmptyConfirmBody: {
    one: "Permanently remove {count} file and free up to {size} of disk space? This cannot be undone.",
    other:
      "Permanently remove {count} files and free up to {size} of disk space? This cannot be undone.",
  },
  trashPurgeSelectedConfirmTitle: "Delete selected files permanently?",
  trashPurgeSelectedConfirmBody: {
    one: "Permanently remove {count} selected file? This cannot be undone.",
    other: "Permanently remove {count} selected files? This cannot be undone.",
  },
  trashPurgeConfirmButton: "Delete permanently",
  trashPurgedToast: {
    one: "Permanently cleared {count} file, freed {size}.",
    other: "Permanently cleared {count} files, freed {size}.",
  },
  trashPurgedPartialToast: {
    one: "Permanently cleared {count} file, freed {size}. Skipped {skipped} file(s) still in use or protected.",
    other:
      "Permanently cleared {count} files, freed {size}. Skipped {skipped} file(s) still in use or protected.",
  },
  trashPurgedNoneSkippedToast: {
    one: "{count} file could not be permanently deleted because it is still in use or protected.",
    other:
      "{count} files could not be permanently deleted because they are still in use or protected.",
  },
  trashPurgeFailed: "Could not clear Trash.",
  trashPurgePartialFailure: {
    one: "Permanently cleared {count} file ({size}), then a later batch failed ({reason}). The list has been refreshed.",
    other:
      "Permanently cleared {count} files ({size}), then a later batch failed ({reason}). The list has been refreshed.",
  },
  trashPurgePartialFailureRefreshFailed: {
    one: "Permanently cleared {count} file ({size}), then a later batch failed ({reason}). Refreshing the list also failed; reload manually before retrying.",
    other:
      "Permanently cleared {count} files ({size}), then a later batch failed ({reason}). Refreshing the list also failed; reload manually before retrying.",
  },
  trashPurgePartialSnapshotConflict: {
    one: "Permanently cleared {count} file ({size}), then Trash changed before the remaining batch completed. Review the refreshed list and confirm again.",
    other:
      "Permanently cleared {count} files ({size}), then Trash changed before the remaining batch completed. Review the refreshed list and confirm again.",
  },
  trashPurgePartialSnapshotConflictRefreshFailed: {
    one: "Permanently cleared {count} file ({size}), then Trash changed before the remaining batch completed, and refreshing the list failed. Reload manually before retrying.",
    other:
      "Permanently cleared {count} files ({size}), then Trash changed before the remaining batch completed, and refreshing the list failed. Reload manually before retrying.",
  },
  trashPurgeRefreshFailed:
    "Permanent deletion completed, but refreshing Trash failed. Reload manually to see the latest list.",
  trashDeletedAt: "Deleted {time}",
  deleteFolderLoadingSummary: "Checking folder contents…",
  deleteFolderSummaryFailed: "Could not check folder contents. Try again.",
  deleteFolderNotEmptyChanged:
    "This folder is no longer empty. Review the updated contents and confirm again.",
  deleteFolderContains: "Contains {details} ({size})",
  deleteFolderOwnedRecursiveNote:
    "The folder structure will be removed permanently. All files inside will move to Trash and can be restored later.",
  deleteSharedFolderOptionInclude: "Delete folder and removable files inside",
  deleteSharedFolderOptionIncludeAll: {
    one: "Folder is removed permanently. {count} removable file ({size}) will be deleted; files owned by you or your assistants move to your Trash, while other shared files you manage cannot be restored from your Trash.",
    other:
      "Folder is removed permanently. {count} removable files ({size}) will be deleted; files owned by you or your assistants move to your Trash, while other shared files you manage cannot be restored from your Trash.",
  },
  deleteSharedFolderOptionIncludePartial:
    "Folder is removed permanently. {deletable} of {total} files ({size}) will be deleted (files owned by you or your assistants move to your Trash; other managed shared files cannot be restored from your Trash); {kept} protected file(s) will stay at the top level.",
  deleteSharedFolderOptionFolderOnly:
    "Delete folder only and keep files at the top level",
  deleteSharedFolderOptionFolderOnlyHint:
    "Permanently removes the folder structure without deleting any files inside.",
  deleteFolderReceiptTrashed: {
    one: "Deleted folder and moved {count} file to Trash.",
    other: "Deleted folder and moved {count} files to Trash.",
  },
  deleteFolderReceiptPartial:
    "Deleted folder, deleted {trashed} file(s), and kept {kept} at the top level.",
  deleteFolderReceiptFolderOnly: {
    one: "Deleted folder and kept {count} file at the top level.",
    other: "Deleted folder and kept {count} files at the top level.",
  },
  deleteFolderReceiptEmpty: "Deleted folder {name}.",
  bulkDeleteMixedTitle: "Delete selected items?",
  bulkDeleteMixedBody:
    "Selected folders will be removed permanently ({items}). Removable files inside them and selected files will be deleted; files you or your assistants own move to Trash and can be restored.",
  bulkDeleteMixedSharedNote:
    "Selected folders will be removed permanently ({items}). Choose how to handle files inside those folders:",
  bulkDeleteStandaloneNote: {
    one: "{count} additional file outside the selected folders will also be deleted.",
    other:
      "{count} additional files outside the selected folders will also be deleted.",
  },
  bulkDeleteNonRestorableNote: {
    one: "{count} selected file belongs to someone else and cannot be restored from your Trash.",
    other:
      "{count} selected files belong to someone else and cannot be restored from your Trash.",
  },
  bulkDeleteMixedReceipt: "Deleted {folders} and {trashed}.",
  bulkDeleteMixedReceiptPartial:
    "Deleted {folders}, deleted {trashed}, and kept {kept} at the top level.",
  bulkDeletedWithFolders: "Deleted {items}.",
  dismiss: "Dismiss",
  retryUpload: "Retry",
  retryAllUploads: "Retry all",
  uploadTooLarge: "{size} exceeds the {limit} limit.",
  folderEmpty: "This folder is empty",
  folderPath: "Folder path",
  openFolder: "Open folder {name}",
  folder: "Folder",
  libraryTimeViews: "Library time views",
  thisDay: "This day",
  whatChangedThisWeek: "What changed this week",
  pinnedLiveCards: "Pinned live cards",
  monthlyReceipts: "Monthly receipts",
  recentlyOpened: "Recently opened",
  clearRecent: "Clear",
  noRecentlyOpenedDocuments: "No recently opened documents",
  forgetNamed: "Forget {name}",
  noMatchingDocuments: "No matching documents",
  clearFilters: "Clear filters",
  searchDocumentsAndFolders: "Search documents and folders",
  searchDocumentsAndFoldersPlaceholder: "Search documents and folders...",
  clearSearch: "Clear search",
  copyLinkList: "Copy link list",
  copyLinkListHint: {
    one: "Copy the visible document link as a Markdown list",
    other: "Copy all {count} visible document links as a Markdown list",
  },
  copyFailed: "Copy failed",
  selectedDocuments: "Selected documents",
  selectedCount: "{count} selected",
  moveToFolder: "Move to folder",
  copyLinks: "Copy links",
  clearSelection: "Clear selection",
  bulkDocumentCount: { one: "{count} document", other: "{count} documents" },
  bulkMoved: "Moved {documents}.",
  bulkMovedPartial: "Moved {succeeded} of {documents}. Failed: {names}.",
  bulkDeleted: "Deleted {documents}.",
  bulkDeletedPartial: "Deleted {succeeded} of {documents}. Failed: {names}.",
  deleteFolderTitle: "Delete folder",
  deleteFolderBody: "Delete <name>{name}</name>? This action cannot be undone.",
  deleteFolderBodyNonEmpty: "Delete <name>{name}</name>?",
  deleteFolderConfirm: "Delete folder",

  // The upload queue and what went wrong in it.
  uploadProgress: "Upload progress",
  uploadingFile: "Uploading {filename}",
  preparingUpload: "Preparing upload…",
  filesLeft: { one: "{count} file left", other: "{count} files left" },
  currentFileUpload: "Current file upload",
  uploadBusy: "Wait for the current upload to finish before adding more files.",
  noSupportedFiles: "No supported files were found in the drop.",
  uploadFolderMissing: "Its folder could not be created.",
  entryNotRead: "It could not be read.",
  documentNotImported: "The document could not be imported.",
  uploadFailure: "{filename}: {message}",
  uploadFailures: {
    one: "{count} file could not be uploaded ({names}). {message}",
    other: "{count} files could not be uploaded ({names}). {message}",
  },
  uploadFailuresMore: {
    one: "{count} file could not be uploaded ({names} and {more} more). {message}",
    other:
      "{count} files could not be uploaded ({names} and {more} more). {message}",
  },

  // The sidebar beside Library, Wiki, and open Documents.
  librarySidebar: "Library sidebar",
  wikiSidebar: "Wiki sidebar",
  librarySidebarViews: "Library sections",
  hideLibrarySidebar: "Hide Library sidebar",
  showLibrarySidebar: "Show Library sidebar",
  hideWikiSidebar: "Hide Wiki sidebar",
  showWikiSidebar: "Show Wiki sidebar",
  resizeLibrarySidebar: "Resize Library sidebar",
  resizeWikiSidebar: "Resize Wiki sidebar",
  backToLibrary: "Back to Library",
  closeOwnedByMe: "Close Owned by Me",

  // The My pages tree.
  ownedByMe: "Owned by Me",
  ownedTree: "Owned by Me tree",
  expandOwned: "Expand Owned by Me",
  collapseOwned: "Collapse Owned by Me",
  createInOwned: "Create in Owned by Me",
  treeUnavailable: "The Document tree is unavailable.",
  loadingTree: "Loading tree…",
  noDocumentsYet: "No documents yet.",
  renameFolder: "Rename folder",
  rename: "Rename",
  move: "Move",
  copyLink: "Copy link",
  linkCopied: "Link copied",
  download: "Download",
  duplicate: "Duplicate",
  duplicateDescription: "Create a copy in this location",
  // The name a new folder starts with; once created it is the folder's name.
  defaultFolderName: "New Folder",
  defaultFolderNameNumbered: "New Folder {index}",

  // The Shared with me tree.
  sharedTree: "Shared with me tree",
  expandShared: "Expand Shared with me",
  collapseShared: "Collapse Shared with me",
  organizeShared: "Organize Shared with me",
  sharedUnavailable: "Shared with me is unavailable.",
  renameSharedFolder: "Rename shared folder",
  actionsForSharedFolder: "Actions for shared folder {name}",
  actionsForSharedDocument: "Actions for shared document {name}",
  // How a shared Document reached the reader, and with which role.
  accessSource: "{source} {role}",
  sourceDirect: "Direct",
  sourceRoom: "Room context",
  sourceTask: "Task context",
  sourceWiki: "Wiki context",
  sourceLink: "Link audience",
  sourceOwner: "Owner",
  roleViewer: "Viewer",
  roleEditor: "Editor",
  roleManager: "Manager",
  roleOwner: "Owner",

  // What an action answers when TeamHub gave no reason.
  folderNotCreated: "The folder could not be created.",
  folderNotRenamed: "The folder could not be renamed.",
  folderNotDeleted: "The folder could not be deleted.",
  documentNotCreated: "The document could not be created.",
  documentNotDuplicated: "The document could not be duplicated.",
  documentNotExported: "The document could not be exported.",
  documentNotMoved: "The document could not be moved.",
  documentNotTrashed: "The document could not be moved to trash.",
  documentNotDeleted: "The document could not be deleted.",
  itemNotMoved: "The item could not be moved.",
  fileNotRenamed: "The file could not be renamed.",
  documentNotCopied: "The Document could not be copied.",

  // Dialogs.
  create: "Create",
  folderName: "Folder name",
  renameFile: "Rename file",
  fileName: "File name",
  deleteDocumentTitle: "Delete Document?",
  deleteDocumentBody:
    "{title} will be deleted from all Rooms and shared locations. You can restore it from Trash or empty Trash to free space.",
  deleteDocumentBodyNonRestorable:
    "{title} will be removed for everyone in all Rooms and shared locations. Because you don't own this file, you cannot undo this action or restore it from your Trash.",
  copyToMyDocuments: "Copy to My Documents",
  copyToMyDocumentsDescription: "Save an independent copy to My pages",
  destination: "Destination",
  copyDestination: "Copy destination",
  myDocuments: "My Documents",
  moveTo: "Move {name} to…",
  moveDocumentTo: "Move document to…",
  moveHere: "Move here",
  searchFolders: "Search folders",
  searchFoldersPlaceholder: "Search folders…",
  clearFolderSearch: "Clear folder search",
  moveDestinationFolders: "Move destination folders",
  expandFolder: "Expand {name}",
  collapseFolder: "Collapse {name}",
  selectFile: "Select {fileName}",
  selectFolder: "Select {name}",
  current: "Current",
  noFoldersFound: "No folders found.",
  folderSearchResults: "Folder search results",
});
