// Typed calls for the v0.3 commands the panes use that P01's src/core/rust.ts does not wrap yet
// (list_dir_entries, list_files_json, list_processes, command_output, kill_command). Shapes are the unchanged v0.3
// wire shapes (§3.8 "Existing"). Requested for src/core/rust.ts in the P13 hand-off; switch the imports when it lands.
import { call } from "../core/tauri";
import type { DirEntry } from "./tree";

/** `procs::ProcInfo` */
export interface ProcInfo {
  id: string;
  command: string;
  running: boolean;
  background: boolean;
  seconds: number;
}

/** `tools::ToolOutput` */
export interface ToolOutputWire {
  text: string;
  images?: string[];
  meta?: Record<string, unknown> | null;
}

export const listDirEntries = (root: string, path: string) => call<DirEntry[]>("list_dir_entries", { root, path });
export const listFilesJson = (root: string, query: string, limit?: number) => call<string[]>("list_files_json", { root, query, limit: limit ?? null });
export const listProcesses = () => call<ProcInfo[]>("list_processes");
export const commandOutput = (id: string, all: boolean) => call<ToolOutputWire>("command_output", { id, all });
export const killCommand = (id: string) => call<ToolOutputWire>("kill_command", { id });
