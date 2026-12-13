import { defineMessages } from "@/i18n/messages";

/**
 * Legal upstream attribution copy retained per Modified Apache License 2.0
 * Section 1(b). This dedicated namespace is the sole allowlisted place in the
 * Web catalog that names the upstream "Linger" project alongside LingerX.
 */
export const upstreamAttributionMessages = defineMessages(
  "upstreamAttribution",
  {
    poweredByLinger: "Powered by Linger",
    licenseLinkShort: "License",
    railTooltip:
      "Powered by Linger \u00b7 \u00a9 2026 SIMPLEX AI TECHNOLOGIES PTE. LTD. \u2014 View license & attribution",
    aboutSectionHeading: "Open Source & Attribution",
    aboutSectionDescription:
      "LingerX is built on open-source Linger under the Modified Apache License 2.0. Per Section 1(b), the original Linger logo and copyright notices are retained unmodified.",
    aboutLicenseBadge: "Modified Apache 2.0",
    linkUpstreamRepo: "Upstream Linger repository",
    linkUpstreamRepoHint:
      "simplexai-labs/linger \u2014 original open-source project.",
    linkLicense: "Open Source License (Section 1(b))",
    linkLicenseHint:
      "Modified Apache License 2.0 terms, logo & copyright retention notice.",
    linkNotice: "Third-Party & Asset Notices",
    linkNoticeHint:
      "Attribution for upstream Linger and bundled open-source components.",
    open: "Open",
  },
);
