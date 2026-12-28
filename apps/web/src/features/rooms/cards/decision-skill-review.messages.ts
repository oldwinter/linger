import { defineMessages } from "@/i18n/messages";

export const skillReviewMessages = defineMessages("cards", {
  // A Skill publish or install confirmation.
  skillActionPublish: "Publish skill",
  skillActionInstall: "Install skill",
  skillFieldName: "Skill",
  skillFieldSource: "Source",
  skillFieldVersion: "Version",
  skillFieldFiles: "Files",
  skillFieldDigest: "Package SHA-256",
  skillFieldAllowedTools: "Pre-allowed tools",
  skillAllowedToolsEmpty:
    "None declared (no tool restrictions listed in SKILL.md)",
  skillAllowedToolsElevatedWarning:
    "Includes elevated or unbounded tools; review carefully before approving",
  skillAllowedToolsScoped: "Scoped pre-allowed tools declared in SKILL.md",
  skillReviewDetails: "Package details",
  publishSkill: "Approve & publish",
  publishedSkill: "Published",
  publishingSkill: "Publishing…",
  dontPublishSkill: "Don't publish",
  notPublishedSkill: "Not published",
  installSkill: "Approve & install",
  installedSkill: "Installed",
  installingSkill: "Installing…",
  dontInstallSkill: "Don't install",
  notInstalledSkill: "Not installed",
});
