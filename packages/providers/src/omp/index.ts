/**
 * oh-my-pi (OMP) adapter: its ACP server (`omp acp`) driven by the generic ACP client, plus
 * detection, the approval/restricted launch overlays and the model list from `omp models --json`.
 */
export { OMP_PROVIDER_ID, OmpAdapter, type OmpAdapterOptions } from "./adapter";
export {
  detectOmp,
  isSupportedOmpVersion,
  OMP_LOGIN_COMMAND,
  OMP_MIN_VERSION,
  OMP_UPGRADE_COMMAND,
  type OmpDetectOptions,
  ompInstallCommand,
  ompTooOldMessage,
} from "./detect";
export { fallbackOmpModels, humanizeModelId, parseOmpModels } from "./models";
export {
  isRestrictedOmpSession,
  OMP_APPROVAL_OVERLAY,
  OMP_RESTRICTED_OVERLAY,
  ompSessionArgs,
  writeOmpOverlays,
} from "./overlay";
export { OMP_AGENT, ompExtensions } from "./spec";
