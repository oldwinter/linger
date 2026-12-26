import { defineMessages } from "@/i18n/messages";

export const templateMessages = defineMessages("composerTemplates", {
  templates: "Templates",
  back: "Back to slash menu",
  hint: "Insert a draft, then fill in the blanks.",
  email: "Write an email",
  emailText: "Draft an email to \u3010recipient\u3011 about \u3010topic\u3011.",
  checklist: "Make a checklist",
  checklistText: "Turn \u3010notes\u3011 into a checklist in priority order.",
  compare: "Compare two options",
  compareText:
    "Compare \u3010option A\u3011 and \u3010option B\u3011. List the pros and cons of each.",
  customSectionLabel: "Custom & blueprint templates (this session)",
  customBadge: "Custom",
  addTemplateAction: "New template",
  addTitlePlaceholder: "Template title (e.g. Weekly update)",
  addTitleAria: "Custom template title",
  addBodyPlaceholder:
    "Draft text with at least one \u3010slot\u3011 placeholder\u2026",
  addBodyAria: "Custom template draft text",
  addSlotError:
    "Include at least one bracketed slot like \u3010topic\u3011 so it stays draft-only.",
  addTitleError: "Enter a short template title.",
  addSaveAction: "Save template",
  addCancelAction: "Cancel",
  removeTemplateAria: "Remove template {title}",
});
