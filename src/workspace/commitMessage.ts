// ✨ Generate: a commit message for the staged diff from the utility model (settings.utilityModel ?? the conversation's model).
import type { ModelRef } from "../core/types";
import { gitDiff } from "../core/rust";
import { providers } from "../providers";
import { cleanCommitMessage, commitPrompt, COMMIT_SYSTEM } from "./gitFlow";

export async function generateCommitMessage(root: string, ref: ModelRef, signal?: AbortSignal): Promise<string> {
  const d = await gitDiff(root, { staged: true, context: 3 });
  if (!d.text.trim()) throw new Error("Stage some changes first.");
  const out = await providers.runUtility(ref, COMMIT_SYSTEM, [{ role: "user", content: commitPrompt(d.text, d.truncated) }], { maxTokens: 400, ...(signal ? { signal } : {}) });
  const msg = cleanCommitMessage(out);
  if (!msg) throw new Error("The model returned an empty message.");
  return msg;
}
