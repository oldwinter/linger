import { privacyRouterStrings as m } from "./privacy-router.messages";

export function categoryMessage(category: string) {
  switch (
    String(category ?? "")
      .trim()
      .toUpperCase()
  ) {
    case "API_KEY":
      return m.categoryApiKey;
    case "PRIVATE_KEY":
      return m.categoryPrivateKey;
    case "JWT":
      return m.categoryJwt;
    case "BEARER_TOKEN":
      return m.categoryBearerToken;
    case "INTERNAL_IP":
      return m.categoryInternalIp;
    case "EMAIL":
      return m.categoryEmail;
    case "PHONE":
      return m.categoryPhone;
    case "CREDIT_CARD":
      return m.categoryCreditCard;
    case "SSN":
      return m.categorySsn;
    case "SECRET":
      return m.categorySecret;
    case "PERSON":
      return m.categoryPerson;
    case "COMPANY":
      return m.categoryCompany;
    case "CUSTOM_TERM":
      return m.categoryCustomTerm;
    case "SOURCE_CODE":
      return m.categorySourceCode;
    case "CONTRACT":
      return m.categoryContract;
    default:
      return m.categoryCustomTerm;
  }
}
