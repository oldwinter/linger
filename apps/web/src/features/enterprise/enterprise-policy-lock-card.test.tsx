// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import type { EffectivePrivacyPolicyLock } from "./enterprise-discovery";
import { EnterprisePolicyLockCard } from "./enterprise-policy-lock-card";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

const longLock: EffectivePrivacyPolicyLock = {
  active: true,
  airgapZeroEgress: true,
  disallowCloudOverride: true,
  lockedFields: ["privacy_airlock_locked", "privacy_min_mode"],
  minMode: "strict",
  orgGlossary: [
    {
      category: "COMPANY",
      term: "EnterpriseInternalProjectCodenameWithoutAnySpacesThatPreviouslyOverflowedMobileCardBoundaries",
    },
    {
      category: "SECRET",
      term: "AnotherSuperLongEnterpriseGlossaryEntryWithoutSpacesToCheckTruncation",
    },
  ],
  orgRegexRules: [
    {
      id: "rule-1",
      name: "corp-token",
      pattern: "CORP-[0-9]{8}",
      category: "SECRET",
    },
  ],
  policyVersion: 7,
  privacyAirlockLocked: true,
  requiredBlockCategories: [
    "API_KEY",
    "PRIVATE_KEY",
    "UNEXPECTED_FORWARD_COMPAT_LONG_CATEGORY_NAME",
  ],
};

describe("EnterprisePolicyLockCard (#1309)", () => {
  it("localizes required categories and glossary categories in zh-CN without leaking raw English enum keys", async () => {
    await setLanguage("zh-CN");
    render(<EnterprisePolicyLockCard lock={longLock} />);

    const categoriesBox = document.querySelector(
      '[data-enterprise-locked-categories="true"]',
    );
    expect(categoriesBox).not.toBeNull();
    expect(categoriesBox).toHaveTextContent(zhCN.privacyRouter.categoryApiKey);
    expect(categoriesBox).toHaveTextContent(
      zhCN.privacyRouter.categoryPrivateKey,
    );
    expect(categoriesBox).toHaveTextContent(
      zhCN.privacyRouter.categoryCustomTerm,
    );
    expect(categoriesBox?.textContent).not.toContain("API_KEY");
    expect(categoriesBox?.textContent).not.toContain("PRIVATE_KEY");

    const glossaryBox = document.querySelector(
      '[data-enterprise-locked-glossary="true"]',
    );
    expect(glossaryBox).not.toBeNull();
    expect(glossaryBox).toHaveTextContent(zhCN.privacyRouter.categoryCompany);
    expect(glossaryBox).toHaveTextContent(zhCN.privacyRouter.categorySecret);
    expect(glossaryBox?.textContent).not.toContain("COMPANY");
    expect(glossaryBox?.textContent).not.toContain("SECRET");
  });

  it("applies mobile overflow guards and tooltips to long category chips and glossary entries", () => {
    render(<EnterprisePolicyLockCard lock={longLock} />);

    const card = document.querySelector(
      '[data-enterprise-policy-lock-card="true"]',
    );
    expect(card).toHaveClass("min-w-0", "overflow-hidden");

    const categoriesBox = document.querySelector(
      '[data-enterprise-locked-categories="true"]',
    );
    expect(categoriesBox).toHaveClass("min-w-0");
    const categoryChip = screen.getByText("API Keys");
    expect(categoryChip).toHaveClass("min-w-0", "break-all");
    expect(categoryChip.parentElement).toHaveClass("max-w-full", "min-w-0");

    const longTerm = screen.getByText(longLock.orgGlossary[0]!.term);
    expect(longTerm).toHaveClass("min-w-0", "truncate");
    expect(longTerm).toHaveAttribute("title", longLock.orgGlossary[0]!.term);
    expect(longTerm.closest("li")).toHaveClass("max-w-full", "min-w-0");
  });
});
