export {
  createExtensionHost,
  writeExtensionFile,
  type ExtensionHost,
  type ExtensionHostOptions,
  type ExtensionInventoryEntry,
  type SmokeResult,
} from "./runtime.ts";
export { classifyFailure, type ClassifiedFailure, type FailureClass } from "./failure.ts";
export { readManifest, validateManifest } from "./manifest.ts";
export { ensureRepo, commitSubtree, history, revertSubtree, git } from "./git.ts";
export type {
  ExtensionApi,
  ExtensionCatalogProse,
  ExtensionModule,
  ExtensionRecoveryState,
  ExtensionStatus,
  LoadedExtension,
  Manifest,
  SmokeTest,
  ToolDef,
  ToolExecuteContext,
  TriggerDef,
  TriggerContext,
} from "./types.ts";
