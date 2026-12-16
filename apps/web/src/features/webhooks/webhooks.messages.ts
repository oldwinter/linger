import { defineMessages } from "@/i18n/messages";

export const webhooksMessages = defineMessages("webhooks", {
  // Section header & states
  sectionTitle: "Inbound Webhooks",
  sectionSubtitle:
    "Receive signed HTTP events from GitHub, Linear, Sentry, PagerDuty, Stripe, or custom senders and route them to Rooms, Agents, or subscriptions.",
  newWebhook: "New webhook",
  refresh: "Refresh",
  loadingWebhooks: "Loading webhooks…",
  webhooksUnavailable: "Webhooks could not be loaded.",
  emptyTitle: "No inbound webhooks yet",
  emptyBody:
    "Create a webhook endpoint to get a callback URL and signing secret for external services.",
  createFirstWebhook: "Create webhook",
  noMatchingWebhooks: "No webhooks match your current filters.",
  noEnabledWebhooks: "No enabled webhooks yet.",

  // Adapters
  adapterStandard: "Custom (Standard Webhooks)",
  adapterGitHub: "GitHub",
  adapterSentry: "Sentry",
  adapterLinear: "Linear",
  adapterPagerDuty: "PagerDuty",
  adapterStripe: "Stripe",

  // Adapter signature hints
  signatureHintStandard:
    "Verifies webhook-id, webhook-timestamp, and webhook-signature (HMAC-SHA256) or X-Webhook-Timestamp + X-Webhook-Signature.",
  signatureHintGitHub: "Verifies X-Hub-Signature-256 (sha256=hex).",
  signatureHintSentry: "Verifies Sentry-Hook-Signature (HMAC-SHA256 hex).",
  signatureHintLinear:
    "Verifies Linear-Signature (HMAC-SHA256 hex) and webhookTimestamp replay window.",
  signatureHintPagerDuty: "Verifies X-PagerDuty-Signature (v1=hex).",
  signatureHintStripe:
    "Verifies Stripe-Signature (t=unix, v1=hex) with replay window.",

  // Endpoint card
  statusEnabled: "Enabled",
  statusDisabled: "Disabled",
  toggleEnabledLabel: "Enable webhook {name}",
  callbackUrlLabel: "Callback URL",
  callbackUrlUiOnlyBadge: "UI-only · hidden from Agent CLI",
  copyUrl: "Copy URL",
  copiedUrl: "Copied URL",
  copyUrlFor: "Copy URL for {name}",
  copiedUrlFor: "Copied URL for {name}",
  copySecret: "Copy secret",
  copiedSecret: "Copied secret",
  rateLimitSummary: "{count}/hr limit",
  secretEpochBadge: "Secret v{epoch}",
  routingPipelineDefault: "Subscriptions & proactive pipeline",
  routingTargetRoom: "Room: {room}",
  routingTargetRoomAndAgent: "Room: {room} · @{agent}",
  routingTargetAgent: "Agent: @{agent}",
  filterRulesCount: {
    one: "{count} filter rule",
    other: "{count} filter rules",
  },
  filterRulesEmpty: "All signed events accepted",
  pickFieldsCount: {
    one: "{count} picked field",
    other: "{count} picked fields",
  },
  subjectFromLabel: "Fold key: {path}",
  containsConfiguredBadge: "Text filter active",
  openFullManagement: "Open in Apps",
  editWebhook: "Edit & rules",
  manageRules: "Edit rules",
  removeRule: "Remove rule {path}",
  viewDeliveries: "Deliveries",
  hideDeliveries: "Hide deliveries",
  rotateSecret: "Rotate secret",
  deleteWebhook: "Delete",
  updatedLabel: "Updated {when}",

  // One-time secret banner
  secretBannerTitleCreated: "Webhook created — save your signing secret",
  secretBannerTitleRotated: "Signing secret rotated — update your sender",
  secretBannerWarning:
    "This plaintext signing secret is shown once and cannot be retrieved later. Copy it into your provider's webhook settings now.",
  secretLabel: "Signing secret",
  dismissSecret: "I've saved the secret",

  // Create / Edit dialog
  createDialogTitle: "Create inbound webhook",
  createDialogDescription:
    "Configure the provider signature adapter, target routing, and optional JSON payload filters.",
  editDialogTitle: "Edit webhook",
  editDialogDescription:
    "Update routing targets, rate limits, or declarative filter rules for this endpoint.",
  nameLabel: "Endpoint name",
  namePlaceholder: "e.g. GitHub PR reviews",
  adapterLabel: "Provider adapter",
  adapterImmutableHint: "Adapter is locked after creation.",
  targetRoomLabel: "Target Room (optional)",
  targetRoomNone: "None (subscriptions & proactive pipeline)",
  targetAgentLabel: "Target Agent (optional)",
  targetAgentNone: "None",
  targetAgentRoomHint:
    "Showing Agents in the selected Room. Clearing the Room shows all Tenant Agents.",
  rateLimitLabel: "Rate limit (requests per hour)",
  enabledFieldLabel: "Enable endpoint immediately",
  enabledFieldLabelEdit: "Enable this endpoint",
  routingRulesHeading: "Event routing & filter rules",
  routingRulesHint:
    "Only payloads matching every condition are routed. Use headers.* (e.g. headers.x-github-event) to match sanitized HTTP headers. Leave empty to accept all signed events.",
  containsFilterLabel: "Payload text contains (optional)",
  containsFilterPlaceholder: "Case-insensitive substring in payload",
  addFilterRule: "Add rule",
  filterPathLabel: "JSON path",
  filterPathPlaceholder: "e.g. action or issue.state",
  filterOpLabel: "Operator",
  filterValueLabel: "Value",
  filterValuePlaceholder: "e.g. opened",
  filterValuesPlaceholder: "Comma-separated values, e.g. opened, reopened",
  filterOpEq: "equals",
  filterOpNeq: "not equals",
  filterOpIn: "in list",
  filterOpContains: "contains",
  filterOpExists: "exists",
  filterOpNotExists: "does not exist",
  pickFieldsLabel: "Summary fields to pick (optional)",
  pickFieldsPlaceholder:
    "Comma-separated paths, e.g. action, pull_request.title",
  subjectFromFieldLabel: "Subject folding path (optional)",
  subjectFromPlaceholder: "e.g. pull_request.html_url or data.id",
  saveChanges: "Save changes",
  createEndpointSubmit: "Create webhook",
  creatingEndpoint: "Creating…",
  savingEndpoint: "Saving…",

  // Form validation
  errorNameRequired: "Enter an endpoint name.",
  errorNameTooLong: "Endpoint name must be 120 characters or fewer.",
  errorRateLimitRange: "Rate limit must be between 1 and 10,000 per hour.",
  errorFilterPathInvalid:
    "Use dot-separated letters, numbers, underscores, or hyphens (e.g. pull_request.state).",
  errorFilterValueRequired: "Enter a match value for rule “{path}”.",
  errorFilterValuesRequired: "Enter at least one value for rule “{path}”.",
  errorPickPathInvalid: "Invalid picked field path “{path}”.",
  errorSubjectPathInvalid: "Invalid subject folding path “{path}”.",
  actionFailed: "Webhook request failed. Try again.",

  // Confirm dialogs
  rotateConfirmTitle: "Rotate signing secret?",
  rotateConfirmDescription:
    "Generating a new signing secret immediately invalidates the current secret for “{name}”. External services must be updated with the new secret or their deliveries will fail signature verification.",
  rotateConfirmAction: "Rotate secret",
  deleteConfirmTitle: "Delete webhook?",
  deleteConfirmDescription:
    "Deleting “{name}” permanently removes this callback URL and its recent delivery history. External senders will receive 404 responses.",
  deleteConfirmAction: "Delete webhook",
  removeRuleConfirmTitle: "Remove filter rule?",
  removeRuleConfirmDescription:
    "Remove filter rule “{rule}” from “{name}”? More incoming events may match the remaining rules.",
  removeLastRuleConfirmDescription:
    "“{rule}” is the last filter rule on “{name}”. Removing it reverts this webhook to accepting all signed events.",
  removeRuleConfirmAction: "Remove rule",

  // Deliveries panel
  deliveriesHeading: "Recent deliveries",
  deliveriesRetentionHint: "Last 7 days",
  deliveriesLoading: "Loading deliveries…",
  deliveriesError: "Could not load recent deliveries.",
  deliveriesEmpty:
    "No deliveries recorded yet. Send a signed POST request to the callback URL to verify routing.",
  deliveriesRefresh: "Refresh deliveries",
  deliveryEventFallback: "Generic event",
  deliverySubject: "Subject: {subject}",
  deliveryErrorCode: "Error: {code}",
  deliveryShowPayload: "Payload summary",
  deliveryHidePayload: "Hide summary",

  // Delivery statuses
  deliveryStatusAccepted: "Accepted",
  deliveryStatusRoutedSubscription: "Routed to subscription",
  deliveryStatusRoutedProactive: "Routed to pipeline",
  deliveryStatusRoutedRoom: "Routed to Room",
  deliveryStatusRoutedOnceWait: "Resumed Automation",
  deliveryStatusRoutedEventListener: "Triggered Automation",
  deliveryStatusFilteredOut: "Filtered out",
  deliveryStatusSignatureFailed: "Signature failed",
  deliveryStatusRateLimited: "Rate limited",
  deliveryStatusDisabled: "Endpoint disabled",
  deliveryStatusPayloadInvalid: "Invalid payload",
  deliveryStatusDeliveryFailed: "Delivery failed",
  deliveryStatusUnknown: "Unknown",

  // Delivery error troubleshooting hints
  deliveryErrorSignatureInvalid:
    "Signature mismatch — verify the signing secret and adapter header format.",
  deliveryErrorTimestampReplay:
    "Timestamp outside the 5-minute replay window — check sender clock skew.",
  deliveryErrorRateLimitExceeded:
    "Hourly rate limit exceeded — raise the endpoint limit or tighten filters.",
  deliveryErrorWebhookDisabled:
    "Endpoint is disabled — enable it to resume routing.",
  deliveryErrorInvalidJson:
    "Request body must be a valid JSON object under 1 MiB.",
  deliveryErrorRoomDeliveryFailed:
    "Could not post into the target Room — verify Room and Agent membership.",
  deliveryErrorRoutingError:
    "Internal routing failed — check server logs and retry.",

  // Feedback notices
  webhookUpdatedNotice: "Webhook updated.",
  webhookDeletedNotice: "Webhook deleted.",
  webhookEnabledNotice: "Webhook enabled.",
  webhookDisabledNotice: "Webhook disabled.",
  ruleRemovedNotice: "Filter rule removed.",
});
