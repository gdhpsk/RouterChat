/** Registries (§4.6). Non-UI code should import the specific module (e.g. ./commands) instead of this barrel. */
export * from "./layers";
export { createLayerStack, dispatchEscape, isPassive, layerStack, type LayerEntry, type LayerStack } from "./layerStack";
export * from "./commands";
export {
  installKeymap,
  normalizeAccelerator,
  effectiveKeys,
  findConflicts,
  commandsBoundTo,
  matchCommand,
  setBindingsSource,
  normalizeAcceleratorString,
  parseAccelerator,
  displayKeyParts,
  isPlainKey,
} from "./keymap";
export * from "./panes";
export * from "./settingsSections";
export * from "./slots";
export * from "./toast";
export * from "./overlays";
