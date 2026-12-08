// Image mode (S, C14): `modalities: ["image","text"]` plus optional aspect/size (pure ParamState edits).
import type { ParamState } from "../../core/types";

export const K_MODALITIES = "modalities";
export const K_ASPECT = "image_config.aspect_ratio";
export const K_SIZE = "image_config.image_size";

export const ASPECTS = ["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9"];
export const SIZES = ["1K", "2K", "4K"];

export function isImageMode(p: ParamState): boolean {
  if (!p.enabled?.[K_MODALITIES]) return false;
  const v = p.values?.[K_MODALITIES];
  return Array.isArray(v) && v.includes("image");
}

export function writeImageMode(p: ParamState, on: boolean): ParamState {
  const enabled: Record<string, boolean> = { ...p.enabled, [K_MODALITIES]: on };
  const values = { ...p.values };
  if (on) values[K_MODALITIES] = ["image", "text"];
  if (!on) {
    enabled[K_ASPECT] = false;
    enabled[K_SIZE] = false;
  }
  return { ...p, enabled, values };
}

/** null = not sent (model default). */
export function readImageOption(p: ParamState, key: typeof K_ASPECT | typeof K_SIZE): string | null {
  if (!p.enabled?.[key]) return null;
  const v = p.values?.[key];
  return typeof v === "string" && v ? v : null;
}

export function writeImageOption(p: ParamState, key: typeof K_ASPECT | typeof K_SIZE, value: string | null): ParamState {
  const enabled = { ...p.enabled, [key]: value !== null };
  const values = value !== null ? { ...p.values, [key]: value } : p.values;
  return { ...p, enabled, values };
}
