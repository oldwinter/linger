import { defineMessages } from "@/i18n/messages";

/**
 * Fork-only copy for the lazy-loaded local Markdown preview editor and
 * visual document properties table. Keeps user-facing copy free of developer
 * jargon.
 */
export const markdownPreviewEditorMessages = defineMessages(
  "markdownPreviewEditor",
  {
    modeGroupAria: "Document view mode",
    modePreview: "Read & edit",
    modeSource: "Source",
    propertiesTitle: "Properties",
    propertiesSectionAria: "Document properties",
    addProperty: "Add property",
    collapseProperties: "Collapse properties",
    expandProperties: "Expand properties",
    propertyNamePlaceholder: "Property name",
    propertyValuePlaceholder: "Add value\u2026",
    tagInputPlaceholder: "Add tag, press Enter\u2026",
    removeTagAria: "Remove {tag}",
    deletePropertyAria: "Delete property {name}",
    renamePropertyAria: "Rename property {name}",
    propertyValueAria: "Value for {name}",
    propertyTypeAria: "Property type",
    typeText: "Text",
    typeList: "Tags / List",
    typeDate: "Date",
    typeBoolean: "Yes / No",
    booleanYes: "Yes",
    booleanNo: "No",
    duplicateKeyError: "A property with this name already exists.",
    invalidKeyError: "Enter a valid property name without colons.",
    complexPropertyNotice: "Complex properties can be edited in Source view.",
    malformedPropertiesNotice:
      "Complex properties can be edited in Source view. The original content is preserved safely.",
    switchToSource: "Switch to Source",
    confirmAddProperty: "Add",
    cancel: "Cancel",
    unsaved: "Unsaved",
    saved: "Saved",
    saving: "Saving\u2026",
    save: "Save",
    saveWithShortcut: "Save ({shortcut})",
    discardChanges: "Discard changes",
    undo: "Undo",
    redo: "Redo",
    saveFailed: "Could not save changes. Your draft is still here.",
    saveConflict:
      "This document changed elsewhere. Review your draft before saving again.",
    saveNameConflict:
      "A document with this name already exists or the name is invalid. Rename it or copy your draft before trying again.",
    remoteUpdateBanner:
      "A newer version of this document was saved elsewhere. Your draft is safely kept.",
    remoteUpdateOverwrite: "Overwrite & save",
    remoteUpdateCopyDraft: "Copy draft",
    remoteUpdateCopied: "Draft copied",
    remoteUpdateAdoptLatest: "Discard & load latest",
    manualCopyNotice:
      "Automatic clipboard copy is unavailable here. Select and copy your draft below before discarding.",
    closeManualCopy: "Close",
    formatToolbarAria: "Text formatting",
    formatBold: "Bold",
    formatItalic: "Italic",
    formatCode: "Inline code",
    formatStrike: "Strikethrough",
    formatLink: "Link",
    linkUrlPlaceholder: "https://example.com",
    invalidLinkUrlError:
      "Enter a safe link address (https://, http://, mailto:, or a relative path).",
    applyLink: "Apply",
    externalImageBlocked: "External image not loaded automatically",
    emptyDocumentPlaceholder: "Click here to start writing\u2026",
    sourceEditorAria: "Document source editor",
    previewCanvasAria: "Editable document preview",
    toggleTaskAria: "Toggle task: {label}",
    editBlockAria: "Edit section",
    editCellAria: "Edit table cell",
    finishEditing: "Done",
    unsavedDialogTitle: "Unsaved changes",
    unsavedDialogDescription:
      "Save your changes before leaving, or discard them to keep the last saved version.",
    unsavedDialogSave: "Save",
    unsavedDialogDiscard: "Discard changes",
    unsavedDialogContinue: "Continue editing",
  },
);
