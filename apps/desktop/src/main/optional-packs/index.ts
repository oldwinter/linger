export {
  defaultInstallAuditPath,
  defaultOptionalPacksAuditPath,
  OPTIONAL_PACKS_AUDIT_SCHEMA,
  OptionalPackAuditStore,
  readInstallAuditRecord,
  WEB_INSTALLER_AUDIT_SCHEMA,
} from "./audit-store.js";
export {
  downloadOptionalPackArchive,
  OptionalPackDownloadError,
  type DownloadOptionalPackOptions,
  type DownloadOptionalPackResult,
  type PackDownloadProgress,
} from "./downloader.js";
export {
  createDesktopOptionalPackManager,
  createDesktopOptionalPacks,
  createDesktopOptionalPacksRuntime,
  detectBundledExtensionsDir,
  detectBundledPackDirs,
  detectDesktopPackageProfile,
  type DesktopOptionalPackFeedConfig,
  type DesktopOptionalPackHostOptions,
  type DesktopOptionalPacksHost,
  type DesktopOptionalPacksRuntimeDeps,
} from "./host.js";
export { registerOptionalPacksIpc } from "./ipc.js";
export {
  buildDownloadPlan,
  hostOfUrl,
  inferArchiveFormat,
  isLoopbackHostname,
  publicKeyFingerprint,
  resolveArtifactUrl,
  resolveOptionalPacksFromManifest,
  validateArtifactUrl,
  validateComponentsContract,
  validateSafeExtractPath,
  verifySignedComponentsManifest,
  type ComponentManifestEntry,
  type ComponentTargetSpec,
  type ResolvedOptionalPackArtifact,
  type VerifiedComponentsManifest,
} from "./manifest.js";
export {
  OptionalPackManager,
  OptionalPackRequiredError,
  type InstallOptionalPackOptions,
  type OptionalPackManagerOptions,
} from "./manager.js";
export {
  CUA_MACOS_CODESIGN_REQUIREMENT,
  CUA_MACOS_TEAM_ID,
  isOptionalPackId,
  isPackSupportedOnTarget,
  OPTIONAL_PACK_DEFINITIONS,
  OPTIONAL_PACK_IDS,
  PACKAGE_PROFILES,
  parsePackageProfile,
  resolveOptionalPacksRoot,
  resolvePackageProfile,
  type OptionalPackDefinition,
} from "./profile.js";
export {
  createPackArchive,
  DEFAULT_MAX_PACK_ENTRIES,
  DEFAULT_MAX_PACK_FILE_BYTES,
  DEFAULT_MAX_PACK_TOTAL_BYTES,
  extractPackArchive,
  verifyFileSha256,
  verifyMacOsCuaCodesign,
  type CodesignRunner,
  type ExtractPackArchiveOptions,
  type FileDigestCheck,
  type MacOsCodesignResult,
  type MacOsCodesignVerifyOptions,
} from "./verifier.js";
