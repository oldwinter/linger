import {
  Add01Icon,
  Delete02Icon,
  StarIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import { Select, SelectItem } from "@/components/ui/select";
import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { commonMessages } from "@/i18n/common.messages";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";

import { formatMeetingWorkspaceError } from "./meeting-workspace-api";
import {
  ALLOWED_TEMPLATE_VARIABLES,
  coerceWorkspaceString,
  filterWorkspaceObjects,
  isValidTemplateSlug,
  MAX_AUTO_FORMAT_INSTRUCTIONS_LENGTH,
  MAX_TEMPLATE_PROMPT_LENGTH,
  MAX_TEMPLATE_SECTIONS,
  MAX_TEMPLATE_SLUG_LENGTH,
  resolveLocalizedWorkspaceText,
  validateTemplateVariables,
  type AllowedTemplateVariable,
  type MeetingSeriesTemplateDefault,
  type MeetingSummaryLengthMode,
  type MeetingSummaryTemplate,
  type MeetingSummaryTemplateSection,
} from "./meeting-workspace-contract";
import {
  useCreateMeetingTemplate,
  useDeleteMeetingSeriesDefault,
  useDeleteMeetingTemplate,
  useMeetingPreferencesQuery,
  useMeetingTemplatesQuery,
  usePutMeetingSeriesDefault,
  useToggleMeetingTemplateFavorite,
  useUpdateMeetingPreferences,
  useUpdateMeetingTemplate,
} from "./meeting-workspace-queries";
import { meetingWorkspaceMessages as m } from "./meeting-workspace.messages";

type ManagerTab = "templates" | "autoFormat" | "preferences";

const VARIABLE_FRIENDLY_LABELS = new Map<
  AllowedTemplateVariable,
  Message<string>
>([
  ["meeting_title", m.varMeetingTitle],
  ["meeting_date", m.varMeetingDate],
  ["attendees", m.varAttendees],
  ["duration", m.varDuration],
  ["length_mode", m.varLengthMode],
  ["output_language", m.varOutputLanguage],
  ["memo_outline", m.varMemoOutline],
]);

export interface MeetingTemplateManagerDialogProps {
  onClose: () => void;
  tenantId: string;
}

interface TemplateFormState {
  editingId: string | null;
  slug: string;
  nameEn: string;
  nameZhCn: string;
  descriptionEn: string;
  defaultLengthMode: MeetingSummaryLengthMode;
  promptInstructions: string;
  sections: MeetingSummaryTemplateSection[];
}

function emptyTemplateForm(): TemplateFormState {
  return {
    editingId: null,
    slug: "",
    nameEn: "",
    nameZhCn: "",
    descriptionEn: "",
    defaultLengthMode: "standard",
    promptInstructions: "",
    sections: [],
  };
}

export function MeetingTemplateManagerDialog({
  onClose,
  tenantId,
}: MeetingTemplateManagerDialogProps) {
  const { language, t } = useTranslation();
  const interfaceMode = useInterfaceMode();
  const layoutPolicy = resolveLayoutPolicyFromContext(interfaceMode);
  const isEveryday = layoutPolicy.layoutKind === "everyday";

  const templatesQuery = useMeetingTemplatesQuery(tenantId);
  const preferencesQuery = useMeetingPreferencesQuery(tenantId);
  const createTemplate = useCreateMeetingTemplate(tenantId);
  const updateTemplate = useUpdateMeetingTemplate(tenantId);
  const deleteTemplate = useDeleteMeetingTemplate(tenantId);
  const toggleFavorite = useToggleMeetingTemplateFavorite(tenantId);
  const updatePreferences = useUpdateMeetingPreferences(tenantId);
  const putSeriesDefault = usePutMeetingSeriesDefault(tenantId);
  const deleteSeriesDefault = useDeleteMeetingSeriesDefault(tenantId);

  const [tab, setTab] = useState<ManagerTab>("templates");
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<TemplateFormState>(emptyTemplateForm);
  const [formError, setFormError] = useState<string | null>(null);
  const [deletingTemplate, setDeletingTemplate] =
    useState<MeetingSummaryTemplate | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [templatesError, setTemplatesError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const saveTemplateInFlightRef = useRef(false);
  const favoriteInFlightRef = useRef<Set<string>>(new Set());
  const saveAutoFormatInFlightRef = useRef(false);
  const savePreferencesInFlightRef = useRef(false);
  const deleteTemplateInFlightRef = useRef(false);

  useEffect(() => {
    const favoriteLocks = favoriteInFlightRef.current;
    mountedRef.current = true;
    saveTemplateInFlightRef.current = false;
    favoriteLocks.clear();
    saveAutoFormatInFlightRef.current = false;
    savePreferencesInFlightRef.current = false;
    deleteTemplateInFlightRef.current = false;
    return () => {
      mountedRef.current = false;
      saveTemplateInFlightRef.current = false;
      favoriteLocks.clear();
      saveAutoFormatInFlightRef.current = false;
      savePreferencesInFlightRef.current = false;
      deleteTemplateInFlightRef.current = false;
    };
  }, [tenantId]);

  const prefs = preferencesQuery.data;
  const templates = useMemo(
    () =>
      filterWorkspaceObjects<MeetingSummaryTemplate>(
        templatesQuery.data?.items,
      ),
    [templatesQuery.data?.items],
  );
  const seriesDefaults = useMemo(
    () =>
      filterWorkspaceObjects<MeetingSeriesTemplateDefault>(
        templatesQuery.data?.series_defaults,
      ),
    [templatesQuery.data?.series_defaults],
  );
  const allowedVariables = useMemo(() => {
    const fromTemplates = Array.isArray(
      templatesQuery.data?.allowed_template_variables,
    )
      ? templatesQuery.data.allowed_template_variables.filter(
          (item): item is string => typeof item === "string",
        )
      : [];
    if (fromTemplates.length > 0) return fromTemplates;
    const fromPrefs = Array.isArray(prefs?.allowed_template_variables)
      ? prefs.allowed_template_variables.filter(
          (item): item is string => typeof item === "string",
        )
      : [];
    return fromPrefs.length > 0 ? fromPrefs : [...ALLOWED_TEMPLATE_VARIABLES];
  }, [
    prefs?.allowed_template_variables,
    templatesQuery.data?.allowed_template_variables,
  ]);

  const [autoInstructions, setAutoInstructions] = useState(
    coerceWorkspaceString(prefs?.auto_format_preference?.instructions),
  );
  const [autoHydratedTenantId, setAutoHydratedTenantId] = useState<
    string | null
  >(prefs ? tenantId : null);
  const [autoError, setAutoError] = useState<string | null>(null);
  const [autoSaved, setAutoSaved] = useState(false);

  const [autoSummarize, setAutoSummarize] = useState(
    prefs?.auto_summarize_meetings ?? true,
  );
  const [defaultTemplateId, setDefaultTemplateId] = useState(
    coerceWorkspaceString(prefs?.default_template_id, "auto") || "auto",
  );
  const [defaultLengthMode, setDefaultLengthMode] =
    useState<MeetingSummaryLengthMode>(
      prefs?.default_length_mode ?? "standard",
    );
  const [prefsHydratedTenantId, setPrefsHydratedTenantId] = useState<
    string | null
  >(prefs ? tenantId : null);
  const [prefsError, setPrefsError] = useState<string | null>(null);
  const [prefsSaved, setPrefsSaved] = useState(false);

  if (prefs && autoHydratedTenantId !== tenantId) {
    setAutoHydratedTenantId(tenantId);
    setAutoInstructions(
      coerceWorkspaceString(prefs.auto_format_preference?.instructions),
    );
    setAutoError(null);
    setAutoSaved(false);
  } else if (
    !prefs &&
    autoHydratedTenantId !== null &&
    autoHydratedTenantId !== tenantId
  ) {
    setAutoHydratedTenantId(null);
    setAutoInstructions("");
    setAutoError(null);
    setAutoSaved(false);
  }
  if (prefs && prefsHydratedTenantId !== tenantId) {
    setPrefsHydratedTenantId(tenantId);
    setAutoSummarize(prefs.auto_summarize_meetings ?? true);
    setDefaultTemplateId(
      coerceWorkspaceString(prefs.default_template_id, "auto") || "auto",
    );
    setDefaultLengthMode(prefs.default_length_mode ?? "standard");
    setPrefsError(null);
    setPrefsSaved(false);
  } else if (
    !prefs &&
    prefsHydratedTenantId !== null &&
    prefsHydratedTenantId !== tenantId
  ) {
    setPrefsHydratedTenantId(null);
    setAutoSummarize(true);
    setDefaultTemplateId("auto");
    setDefaultLengthMode("standard");
    setPrefsError(null);
    setPrefsSaved(false);
  }

  function templateDisplayName(template: MeetingSummaryTemplate): string {
    return resolveLocalizedWorkspaceText(
      template?.name,
      language,
      typeof template?.id === "string" ? template.id : "",
    );
  }

  function templateDisplayDescription(
    template: MeetingSummaryTemplate,
  ): string {
    return resolveLocalizedWorkspaceText(template?.description, language, "");
  }

  function openNewTemplateForm() {
    setForm(emptyTemplateForm());
    setFormError(null);
    setFormOpen(true);
  }

  function openEditTemplateForm(template: MeetingSummaryTemplate) {
    const safeSections = filterWorkspaceObjects<MeetingSummaryTemplateSection>(
      template?.sections,
    ).map((section) => ({
      key: coerceWorkspaceString(section.key),
      heading_en: coerceWorkspaceString(section.heading_en),
      ...(typeof section.heading_zh_cn === "string"
        ? { heading_zh_cn: section.heading_zh_cn }
        : {}),
      ...(typeof section.guidance === "string"
        ? { guidance: section.guidance }
        : {}),
    }));
    setForm({
      editingId: template.id,
      slug: coerceWorkspaceString(template.slug),
      nameEn: coerceWorkspaceString(template.name?.en),
      nameZhCn: coerceWorkspaceString(template.name?.zh_cn),
      descriptionEn: coerceWorkspaceString(template.description?.en),
      defaultLengthMode: template.default_length_mode ?? "standard",
      promptInstructions: coerceWorkspaceString(template.prompt_instructions),
      sections: safeSections,
    });
    setFormError(null);
    setFormOpen(true);
  }

  async function handleSaveTemplate() {
    if (saveTemplateInFlightRef.current) return;
    saveTemplateInFlightRef.current = true;
    try {
      setFormError(null);
      if (!form.editingId && !isValidTemplateSlug(form.slug)) {
        setFormError(t(m.templateSlugError));
        return;
      }
      const trimmedName = form.nameEn.trim();
      if (trimmedName.length === 0 || trimmedName.length > 120) {
        setFormError(t(m.templateNameError));
        return;
      }
      if (form.sections.length > MAX_TEMPLATE_SECTIONS) {
        setFormError(t(m.templateSectionsLimitError));
        return;
      }
      if (form.promptInstructions.length > MAX_TEMPLATE_PROMPT_LENGTH) {
        setFormError(t(m.templatePromptLimitError));
        return;
      }
      const validation = validateTemplateVariables(
        form.promptInstructions,
        allowedVariables,
      );
      if (!validation.valid) {
        setFormError(
          validation.unbalanced
            ? t(m.autoFormatUnbalancedBraces)
            : t(m.autoFormatUnknownVariable, {
                name: validation.unknownVariable ?? "",
              }),
        );
        return;
      }

      const cleanedSections = form.sections
        .filter((sec) => sec.key.trim() && sec.heading_en.trim())
        .map((sec) => ({
          key: sec.key.trim(),
          heading_en: sec.heading_en.trim(),
          ...(sec.heading_zh_cn?.trim()
            ? { heading_zh_cn: sec.heading_zh_cn.trim() }
            : {}),
          ...(sec.guidance?.trim() ? { guidance: sec.guidance.trim() } : {}),
        }));

      if (form.editingId) {
        await updateTemplate.mutateAsync({
          templateId: form.editingId,
          body: {
            name_en: trimmedName,
            name_zh_cn: form.nameZhCn.trim(),
            description_en: form.descriptionEn.trim(),
            default_length_mode: form.defaultLengthMode,
            prompt_instructions: form.promptInstructions,
            sections: cleanedSections,
            allowed_variables: validation.variables,
          },
        });
      } else {
        await createTemplate.mutateAsync({
          slug: form.slug.trim(),
          name_en: trimmedName,
          ...(form.nameZhCn.trim() ? { name_zh_cn: form.nameZhCn.trim() } : {}),
          ...(form.descriptionEn.trim()
            ? { description_en: form.descriptionEn.trim() }
            : {}),
          default_length_mode: form.defaultLengthMode,
          prompt_instructions: form.promptInstructions,
          sections: cleanedSections,
          allowed_variables: validation.variables,
        });
      }
      if (!mountedRef.current) return;
      setFormOpen(false);
    } catch (error) {
      if (!mountedRef.current) return;
      setFormError(formatMeetingWorkspaceError(error, t));
    } finally {
      saveTemplateInFlightRef.current = false;
    }
  }

  async function handleToggleFavorite(template: MeetingSummaryTemplate) {
    if (favoriteInFlightRef.current.has(template.id)) return;
    favoriteInFlightRef.current.add(template.id);
    setTemplatesError(null);
    try {
      await toggleFavorite.mutateAsync({
        templateId: template.id,
        body: { is_favorite: !template.is_favorite },
      });
    } catch (error) {
      if (!mountedRef.current) return;
      setTemplatesError(formatMeetingWorkspaceError(error, t));
    } finally {
      favoriteInFlightRef.current.delete(template.id);
    }
  }

  async function handleSaveAutoFormat() {
    if (saveAutoFormatInFlightRef.current) return;
    saveAutoFormatInFlightRef.current = true;
    try {
      setAutoError(null);
      setAutoSaved(false);
      if (autoInstructions.length > MAX_AUTO_FORMAT_INSTRUCTIONS_LENGTH) {
        setAutoError(t(m.autoFormatLimitError));
        return;
      }
      const validation = validateTemplateVariables(
        autoInstructions,
        allowedVariables,
      );
      if (!validation.valid) {
        setAutoError(
          validation.unbalanced
            ? t(m.autoFormatUnbalancedBraces)
            : t(m.autoFormatUnknownVariable, {
                name: validation.unknownVariable ?? "",
              }),
        );
        return;
      }
      await updatePreferences.mutateAsync({
        auto_format_preference: {
          instructions: autoInstructions,
          variables: validation.variables,
        },
      });
      if (!mountedRef.current) return;
      setAutoSaved(true);
    } catch (error) {
      if (!mountedRef.current) return;
      setAutoError(formatMeetingWorkspaceError(error, t));
    } finally {
      saveAutoFormatInFlightRef.current = false;
    }
  }

  async function handleSavePreferences() {
    if (savePreferencesInFlightRef.current) return;
    savePreferencesInFlightRef.current = true;
    try {
      setPrefsError(null);
      setPrefsSaved(false);
      await updatePreferences.mutateAsync({
        auto_summarize_meetings: autoSummarize,
        default_template_id: defaultTemplateId,
        default_length_mode: defaultLengthMode,
      });
      if (!mountedRef.current) return;
      setPrefsSaved(true);
    } catch (error) {
      if (!mountedRef.current) return;
      setPrefsError(formatMeetingWorkspaceError(error, t));
    } finally {
      savePreferencesInFlightRef.current = false;
    }
  }

  async function handleClearSelfProfile() {
    if (savePreferencesInFlightRef.current) return;
    savePreferencesInFlightRef.current = true;
    try {
      setPrefsError(null);
      await updatePreferences.mutateAsync({
        self_speaker_profile: {
          display_name: "",
          default_speaker_id: "",
          wiki_contact_id: "",
        },
      });
    } catch (error) {
      if (!mountedRef.current) return;
      setPrefsError(formatMeetingWorkspaceError(error, t));
    } finally {
      savePreferencesInFlightRef.current = false;
    }
  }

  async function handleConfirmDeleteTemplate(targetId: string) {
    if (deleteTemplateInFlightRef.current) return;
    deleteTemplateInFlightRef.current = true;
    setDeleteError(null);
    try {
      await deleteTemplate.mutateAsync(targetId);
      if (!mountedRef.current) return;
      setDeletingTemplate(null);
    } catch (error) {
      if (!mountedRef.current) return;
      setDeleteError(formatMeetingWorkspaceError(error, t));
    } finally {
      deleteTemplateInFlightRef.current = false;
    }
  }

  function insertVariableChip(variable: string) {
    setAutoSaved(false);
    setAutoError(null);
    const token = `{{${variable}}}`;
    setAutoInstructions((current) => {
      const separator = current.length > 0 && !current.endsWith(" ") ? " " : "";
      return `${current}${separator}${token}`.slice(
        0,
        MAX_AUTO_FORMAT_INSTRUCTIONS_LENGTH,
      );
    });
  }

  function variableChipLabel(variable: string): string {
    if (!isEveryday) return `{{${variable}}}`;
    const friendly = VARIABLE_FRIENDLY_LABELS.get(
      variable as AllowedTemplateVariable,
    );
    return friendly ? t(friendly) : variable;
  }

  const hasSelfProfile = Boolean(prefs?.self_speaker_profile?.display_name);

  return (
    <ModalDialog
      closeOnBackdrop
      footer={
        <Button
          data-voice-close=""
          onClick={onClose}
          size="compact"
          tone="secondary"
          type="button"
        >
          {t(commonMessages.close)}
        </Button>
      }
      onClose={onClose}
      size="lg"
      title={t(m.templateManagerTitle)}
      trapFocus
    >
      <div className="space-y-4 px-5 py-4">
        <SegmentedTabs
          items={[
            { id: "templates", label: t(m.templateManagerTabTemplates) },
            { id: "autoFormat", label: t(m.templateManagerTabAutoFormat) },
            { id: "preferences", label: t(m.templateManagerTabPreferences) },
          ]}
          label={t(m.templateManagerTabsLabel)}
          onChange={setTab}
          value={tab}
        />

        {tab === "templates" ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-app-muted">
                {t(m.templateReadOnlyHint)}
              </p>
              <Button
                onClick={openNewTemplateForm}
                size="compact"
                tone="primary"
                type="button"
              >
                <Icon icon={Add01Icon} size={13} />
                {t(m.templateCreateAction)}
              </Button>
            </div>

            {formOpen ? (
              <div className="space-y-3 rounded-xl border border-app-border bg-app-surface p-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {!form.editingId ? (
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-app-muted">
                        {t(m.templateSlugLabel)}
                      </label>
                      <input
                        aria-label={t(m.templateSlugLabel)}
                        className="ui-field-control w-full px-2.5 text-xs text-foreground placeholder:text-app-placeholder"
                        maxLength={MAX_TEMPLATE_SLUG_LENGTH}
                        onChange={(event) =>
                          setForm((prev) => ({
                            ...prev,
                            slug: event.target.value,
                          }))
                        }
                        placeholder={t(m.templateSlugPlaceholder)}
                        type="text"
                        value={form.slug}
                      />
                    </div>
                  ) : null}

                  <div className="space-y-1">
                    <label className="block text-xs font-medium text-app-muted">
                      {t(m.templateNameEnLabel)}
                    </label>
                    <input
                      aria-label={t(m.templateNameEnLabel)}
                      className="ui-field-control w-full px-2.5 text-xs text-foreground placeholder:text-app-placeholder"
                      maxLength={120}
                      onChange={(event) =>
                        setForm((prev) => ({
                          ...prev,
                          nameEn: event.target.value,
                        }))
                      }
                      placeholder={t(m.templateNameEnPlaceholder)}
                      type="text"
                      value={form.nameEn}
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="block text-xs font-medium text-app-muted">
                      {t(m.templateNameZhLabel)}
                    </label>
                    <input
                      aria-label={t(m.templateNameZhLabel)}
                      className="ui-field-control w-full px-2.5 text-xs text-foreground placeholder:text-app-placeholder"
                      maxLength={120}
                      onChange={(event) =>
                        setForm((prev) => ({
                          ...prev,
                          nameZhCn: event.target.value,
                        }))
                      }
                      placeholder={t(m.templateNameZhPlaceholder)}
                      type="text"
                      value={form.nameZhCn}
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="block text-xs font-medium text-app-muted">
                      {t(m.templateDefaultLengthLabel)}
                    </label>
                    <Select
                      aria-label={t(m.templateDefaultLengthLabel)}
                      onValueChange={(value) =>
                        setForm((prev) => ({
                          ...prev,
                          defaultLengthMode: value as MeetingSummaryLengthMode,
                        }))
                      }
                      value={form.defaultLengthMode}
                    >
                      <SelectItem value="concise">
                        {t(m.summaryLengthConcise)}
                      </SelectItem>
                      <SelectItem value="standard">
                        {t(m.summaryLengthStandard)}
                      </SelectItem>
                      <SelectItem value="detailed">
                        {t(m.summaryLengthDetailed)}
                      </SelectItem>
                    </Select>
                  </div>
                </div>

                <div className="space-y-1">
                  <label className="block text-xs font-medium text-app-muted">
                    {t(m.templateDescriptionEnLabel)}
                  </label>
                  <input
                    aria-label={t(m.templateDescriptionEnLabel)}
                    className="ui-field-control w-full px-2.5 text-xs text-foreground placeholder:text-app-placeholder"
                    maxLength={500}
                    onChange={(event) =>
                      setForm((prev) => ({
                        ...prev,
                        descriptionEn: event.target.value,
                      }))
                    }
                    placeholder={t(m.templateDescriptionEnPlaceholder)}
                    type="text"
                    value={form.descriptionEn}
                  />
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-app-muted">
                      {t(m.templateSectionsLabel)}
                    </span>
                    <Button
                      disabled={form.sections.length >= MAX_TEMPLATE_SECTIONS}
                      onClick={() =>
                        setForm((prev) => ({
                          ...prev,
                          sections: [
                            ...prev.sections,
                            { key: "", heading_en: "", guidance: "" },
                          ],
                        }))
                      }
                      size="compact"
                      tone="ghost"
                      type="button"
                    >
                      <Icon icon={Add01Icon} size={12} />
                      {t(m.templateSectionAdd)}
                    </Button>
                  </div>
                  {form.sections.map((section, idx) => (
                    <div
                      className="grid grid-cols-1 gap-2 sm:grid-cols-4"
                      key={idx}
                    >
                      <input
                        aria-label={t(m.templateSectionKeyPlaceholder)}
                        className="ui-field-control px-2 text-xs text-foreground placeholder:text-app-placeholder"
                        maxLength={64}
                        onChange={(event) =>
                          setForm((prev) => ({
                            ...prev,
                            sections: prev.sections.map((item, i) =>
                              i === idx
                                ? { ...item, key: event.target.value }
                                : item,
                            ),
                          }))
                        }
                        placeholder={t(m.templateSectionKeyPlaceholder)}
                        type="text"
                        value={section.key}
                      />
                      <input
                        aria-label={t(m.templateSectionHeadingPlaceholder)}
                        className="ui-field-control px-2 text-xs text-foreground placeholder:text-app-placeholder"
                        maxLength={120}
                        onChange={(event) =>
                          setForm((prev) => ({
                            ...prev,
                            sections: prev.sections.map((item, i) =>
                              i === idx
                                ? { ...item, heading_en: event.target.value }
                                : item,
                            ),
                          }))
                        }
                        placeholder={t(m.templateSectionHeadingPlaceholder)}
                        type="text"
                        value={section.heading_en}
                      />
                      <input
                        aria-label={t(m.templateSectionGuidancePlaceholder)}
                        className="ui-field-control px-2 text-xs text-foreground placeholder:text-app-placeholder"
                        maxLength={500}
                        onChange={(event) =>
                          setForm((prev) => ({
                            ...prev,
                            sections: prev.sections.map((item, i) =>
                              i === idx
                                ? { ...item, guidance: event.target.value }
                                : item,
                            ),
                          }))
                        }
                        placeholder={t(m.templateSectionGuidancePlaceholder)}
                        type="text"
                        value={section.guidance ?? ""}
                      />
                      <Button
                        aria-label={t(m.templateSectionRemove)}
                        data-voice-risk="never"
                        onClick={() =>
                          setForm((prev) => ({
                            ...prev,
                            sections: prev.sections.filter((_, i) => i !== idx),
                          }))
                        }
                        size="compactIcon"
                        tone="ghost"
                        type="button"
                      >
                        <Icon icon={Delete02Icon} size={13} />
                      </Button>
                    </div>
                  ))}
                </div>

                <div className="space-y-1">
                  <label className="block text-xs font-medium text-app-muted">
                    {t(m.templatePromptLabel)}
                  </label>
                  <textarea
                    aria-label={t(m.templatePromptLabel)}
                    className="w-full resize-y rounded-lg border border-app-border bg-app-canvas px-2.5 py-2 text-xs leading-5 text-app-ink outline-none placeholder:text-app-placeholder focus-visible:border-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                    maxLength={MAX_TEMPLATE_PROMPT_LENGTH}
                    onChange={(event) =>
                      setForm((prev) => ({
                        ...prev,
                        promptInstructions: event.target.value,
                      }))
                    }
                    placeholder={t(m.templatePromptPlaceholder)}
                    rows={3}
                    value={form.promptInstructions}
                  />
                </div>

                {formError ? (
                  <p className="text-xs text-app-danger" role="alert">
                    {formError}
                  </p>
                ) : null}

                <div className="flex items-center justify-end gap-2">
                  <Button
                    data-voice-close=""
                    onClick={() => setFormOpen(false)}
                    size="compact"
                    tone="ghost"
                    type="button"
                  >
                    {t(commonMessages.cancel)}
                  </Button>
                  <Button
                    data-voice-risk="confirm"
                    disabled={
                      createTemplate.isPending || updateTemplate.isPending
                    }
                    loading={
                      createTemplate.isPending || updateTemplate.isPending
                    }
                    onClick={() => void handleSaveTemplate()}
                    size="compact"
                    tone="primary"
                    type="button"
                  >
                    {t(m.templateSaveAction)}
                  </Button>
                </div>
              </div>
            ) : null}

            {templatesError ? (
              <p className="text-xs text-app-danger" role="alert">
                {templatesError}
              </p>
            ) : null}

            <div className="max-h-80 space-y-2 overflow-y-auto pr-0.5">
              {templates.map((template) => (
                <div
                  className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-app-border bg-app-surface px-3.5 py-2.5"
                  key={template.id}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-medium text-app-ink">
                        {templateDisplayName(template)}
                      </span>
                      <span className="rounded-full bg-app-surface-soft px-2 py-0.5 text-[10px] font-medium text-app-muted">
                        {t(
                          template.is_builtin
                            ? m.templateBuiltinBadge
                            : m.templateCustomBadge,
                        )}
                      </span>
                    </div>
                    <p className="text-xs text-app-muted">
                      {templateDisplayDescription(template)}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      aria-label={t(
                        template.is_favorite
                          ? m.templateUnpinFavorite
                          : m.templatePinFavorite,
                      )}
                      aria-pressed={template.is_favorite}
                      className={`inline-flex size-7 items-center justify-center rounded-md transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus ${
                        template.is_favorite
                          ? "text-app-warning"
                          : "text-app-muted"
                      }`}
                      onClick={() => {
                        void handleToggleFavorite(template);
                      }}
                      type="button"
                    >
                      <Icon icon={StarIcon} size={14} />
                    </button>
                    {!template.is_builtin ? (
                      <>
                        <Button
                          onClick={() => openEditTemplateForm(template)}
                          size="compact"
                          tone="ghost"
                          type="button"
                        >
                          {t(m.templateCustomizeAction)}
                        </Button>
                        <Button
                          aria-label={t(m.templateDeleteAction)}
                          data-voice-risk="never"
                          onClick={() => {
                            setDeleteError(null);
                            setDeletingTemplate(template);
                          }}
                          size="compactIcon"
                          tone="ghost"
                          type="button"
                        >
                          <Icon icon={Delete02Icon} size={14} />
                        </Button>
                      </>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {tab === "autoFormat" ? (
          <div className="space-y-3">
            <div className="space-y-1">
              <h3 className="text-sm font-medium text-app-ink">
                {t(m.autoFormatHeading)}
              </h3>
              <p className="text-xs leading-5 text-app-muted">
                {t(
                  isEveryday
                    ? m.autoFormatEverydayDescription
                    : m.autoFormatEngineeringDescription,
                )}
              </p>
            </div>

            <textarea
              aria-label={t(m.autoFormatInstructionsLabel)}
              className="w-full resize-y rounded-lg border border-app-border bg-app-surface px-3 py-2 text-xs leading-5 text-app-ink outline-none placeholder:text-app-placeholder focus-visible:border-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              maxLength={MAX_AUTO_FORMAT_INSTRUCTIONS_LENGTH}
              onChange={(event) => {
                setAutoInstructions(event.target.value);
                setAutoError(null);
                setAutoSaved(false);
              }}
              placeholder={t(m.autoFormatInstructionsPlaceholder)}
              rows={4}
              value={autoInstructions}
            />

            <div className="space-y-1.5">
              <p className="text-xs font-medium text-app-muted">
                {t(m.autoFormatVariablesHeading)}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {allowedVariables.map((variable) => (
                  <button
                    className="inline-flex items-center rounded-full border border-app-border bg-app-surface px-2.5 py-1 text-xs font-medium text-app-ink transition-colors hover:bg-app-surface-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                    key={variable}
                    onClick={() => insertVariableChip(variable)}
                    type="button"
                  >
                    <span className={isEveryday ? "" : "font-mono text-[11px]"}>
                      {variableChipLabel(variable)}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            {autoError ? (
              <p className="text-xs text-app-danger" role="alert">
                {autoError}
              </p>
            ) : null}

            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] tabular-nums text-app-muted">
                {t(m.memoCharCount, {
                  count: autoInstructions.length,
                  max: MAX_AUTO_FORMAT_INSTRUCTIONS_LENGTH,
                })}
              </span>
              <div className="flex items-center gap-2">
                {autoSaved ? (
                  <span
                    className="inline-flex items-center gap-1 text-xs text-app-muted"
                    role="status"
                  >
                    <Icon
                      className="text-app-success"
                      icon={Tick02Icon}
                      size={12}
                    />
                    {t(m.autoFormatSavedStatus)}
                  </span>
                ) : null}
                <Button
                  data-voice-risk="confirm"
                  disabled={updatePreferences.isPending}
                  loading={updatePreferences.isPending}
                  onClick={() => void handleSaveAutoFormat()}
                  size="compact"
                  tone="primary"
                  type="button"
                >
                  {t(m.autoFormatSaveAction)}
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        {tab === "preferences" ? (
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-3 rounded-xl border border-app-border bg-app-surface px-4 py-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-sm font-medium text-app-ink">
                  {t(m.prefAutoSummarizeLabel)}
                </p>
                <p className="text-xs leading-5 text-app-muted">
                  {t(m.prefAutoSummarizeDescription)}
                </p>
              </div>
              <button
                aria-checked={autoSummarize}
                aria-label={t(m.prefAutoSummarizeLabel)}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus ${
                  autoSummarize ? "bg-foreground" : "bg-muted"
                }`}
                onClick={() => {
                  setAutoSummarize((current) => !current);
                  setPrefsSaved(false);
                }}
                role="switch"
                type="button"
              >
                <span
                  className={`inline-block size-4 rounded-full bg-card shadow-sm transition-transform ${
                    autoSummarize ? "translate-x-6" : "translate-x-1"
                  }`}
                />
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="block text-xs font-medium text-app-muted">
                  {t(m.prefDefaultTemplateLabel)}
                </label>
                <Select
                  aria-label={t(m.prefDefaultTemplateLabel)}
                  onValueChange={(value) => {
                    setDefaultTemplateId(value);
                    setPrefsSaved(false);
                  }}
                  value={defaultTemplateId}
                >
                  {templates.map((template) => (
                    <SelectItem key={template.id} value={template.id}>
                      {templateDisplayName(template)}
                    </SelectItem>
                  ))}
                </Select>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-app-muted">
                  {t(m.prefDefaultLengthLabel)}
                </label>
                <Select
                  aria-label={t(m.prefDefaultLengthLabel)}
                  onValueChange={(value) => {
                    setDefaultLengthMode(value as MeetingSummaryLengthMode);
                    setPrefsSaved(false);
                  }}
                  value={defaultLengthMode}
                >
                  <SelectItem value="concise">
                    {t(m.summaryLengthConcise)}
                  </SelectItem>
                  <SelectItem value="standard">
                    {t(m.summaryLengthStandard)}
                  </SelectItem>
                  <SelectItem value="detailed">
                    {t(m.summaryLengthDetailed)}
                  </SelectItem>
                </Select>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-xl border border-app-border bg-app-surface px-4 py-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-xs font-medium text-app-ink">
                  {t(m.prefSelfProfileHeading)}
                </p>
                <p className="text-xs text-app-muted">
                  {hasSelfProfile
                    ? t(m.prefSelfProfileSummary, {
                        name: prefs?.self_speaker_profile?.display_name ?? "",
                        slot:
                          prefs?.self_speaker_profile?.default_speaker_id ??
                          "—",
                      })
                    : t(m.prefSelfProfileEmpty)}
                </p>
              </div>
              {hasSelfProfile ? (
                <Button
                  data-voice-risk="confirm"
                  disabled={updatePreferences.isPending}
                  onClick={() => void handleClearSelfProfile()}
                  size="compact"
                  tone="ghost"
                  type="button"
                >
                  {t(m.prefSelfProfileClear)}
                </Button>
              ) : null}
            </div>

            {seriesDefaults.length > 0 ? (
              <div className="space-y-2 rounded-xl border border-app-border bg-app-surface px-4 py-3">
                <p className="text-xs font-medium text-app-ink">
                  {t(m.prefSeriesDefaultsHeading)}
                </p>
                <div className="space-y-2">
                  {seriesDefaults.map((series) => (
                    <div
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-app-border bg-app-canvas px-3 py-2"
                      key={series.calendar_series_id}
                    >
                      <span className="min-w-0 flex-1 truncate font-mono text-xs text-app-ink">
                        {series.calendar_series_id}
                      </span>
                      <div className="flex flex-wrap items-center gap-2">
                        <Select
                          aria-label={t(m.prefDefaultTemplateLabel)}
                          onValueChange={(nextTemplateId) => {
                            setPrefsError(null);
                            void putSeriesDefault
                              .mutateAsync({
                                calendarSeriesId: series.calendar_series_id,
                                body: {
                                  template_id: nextTemplateId,
                                  length_mode: series.length_mode,
                                },
                              })
                              .catch((error: unknown) => {
                                setPrefsError(
                                  formatMeetingWorkspaceError(error, t),
                                );
                              });
                          }}
                          value={series.template_id}
                          variant="pill"
                        >
                          {templates.map((template) => (
                            <SelectItem key={template.id} value={template.id}>
                              {templateDisplayName(template)}
                            </SelectItem>
                          ))}
                        </Select>
                        <Button
                          data-voice-risk="never"
                          disabled={deleteSeriesDefault.isPending}
                          onClick={() => {
                            setPrefsError(null);
                            void deleteSeriesDefault
                              .mutateAsync(series.calendar_series_id)
                              .catch((error: unknown) => {
                                setPrefsError(
                                  formatMeetingWorkspaceError(error, t),
                                );
                              });
                          }}
                          size="compact"
                          tone="ghost"
                          type="button"
                        >
                          {t(m.prefSeriesRemoveDefault)}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {prefsError ? (
              <p className="text-xs text-app-danger" role="alert">
                {prefsError}
              </p>
            ) : null}

            <div className="flex items-center justify-end gap-2">
              {prefsSaved ? (
                <span
                  className="inline-flex items-center gap-1 text-xs text-app-muted"
                  role="status"
                >
                  <Icon
                    className="text-app-success"
                    icon={Tick02Icon}
                    size={12}
                  />
                  {t(m.prefSavedStatus)}
                </span>
              ) : null}
              <Button
                data-voice-risk="confirm"
                disabled={updatePreferences.isPending}
                loading={updatePreferences.isPending}
                onClick={() => void handleSavePreferences()}
                size="compact"
                tone="primary"
                type="button"
              >
                {t(m.prefSaveAction)}
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {deletingTemplate ? (
        <ConfirmDialog
          confirmLabel={t(m.templateDeleteConfirmAction)}
          confirmTone="danger"
          description={t(m.templateDeleteConfirmBody, {
            name: templateDisplayName(deletingTemplate),
          })}
          error={deleteError}
          onCancel={() => {
            setDeleteError(null);
            setDeletingTemplate(null);
          }}
          onConfirm={() => {
            void handleConfirmDeleteTemplate(deletingTemplate.id);
          }}
          pending={deleteTemplate.isPending}
          title={t(m.templateDeleteConfirmTitle)}
          voiceRisk="never"
        />
      ) : null}
    </ModalDialog>
  );
}
