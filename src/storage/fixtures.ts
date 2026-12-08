// Dev-only fixture generator for /perf-seed (P10): one big chat with `n` mixed messages and `n` small chats.
import type { ChatMessage, Conversation, DiffLine } from "../core/types";
import { uid } from "../core/format";
import { convStore } from "../state/stores";
import { base64ToBytes, ingestBytesFull } from "./blobs";
import { deriveStats, writeBatch } from "./migrate";
import { DEFAULT_SETTINGS } from "./settings";

// 1×1 white JPEG
const TINY_JPEG =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=";

const PROSE = [
  "Here is a summary of the trade-offs. The first option is simpler to maintain, while the second scales better under load.",
  "Sure. The key idea is to split the state so that a streaming token only wakes one component instead of the whole tree.",
  "You can think of it like a library index card: the sidebar reads the cards, and only opening a book loads its pages.",
];

const CODE = "```ts\nexport function fib(n: number): number {\n  let a = 0, b = 1;\n  for (let i = 0; i < n; i++) [a, b] = [b, a + b];\n  return a;\n}\n```";
const MATH = "The integral is $\\int_0^1 x^2\\,dx = \\tfrac13$ and more generally\n\n$$\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}$$";
const TABLE = "| Model | Context | Price |\n|---|---|---|\n| small | 128k | $0.15/M |\n| large | 200k | $3/M |";

function hunks(i: number): DiffLine[] {
  return [
    { type: "ctx", text: "import { x } from './x';", a: 1, b: 1 },
    { type: "del", text: `const value = ${i};`, a: 2 },
    { type: "add", text: `const value = ${i + 1};`, b: 2 },
    { type: "ctx", text: "export default value;", a: 3, b: 3 },
  ];
}

function makeConv(id: string, title: string, t: number): Conversation {
  return {
    id,
    title,
    titleSource: "user",
    mode: "chat",
    model: DEFAULT_SETTINGS.defaultModels.chat,
    systemPrompt: "",
    params: { enabled: {}, values: {}, extraBody: "" },
    tools: { web: false, connectors: [], computer: false },
    createdAt: t,
    updatedAt: t,
    currentLeafId: null,
    messageCount: 0,
    nextSeq: 0,
    preview: "",
    totalCost: 0,
    totalTokens: 0,
    lastContextTokens: 0,
  };
}

export async function seedPerfFixtures(n: number): Promise<{ bigConvId: string; smallConvIds: string[] }> {
  const count = Math.max(1, Math.floor(n));
  const shot = await ingestBytesFull(base64ToBytes(TINY_JPEG), "image/jpeg", { thumb: false });
  const t0 = Date.now() - count * 60_000;
  const bigId = uid();
  const rows: ChatMessage[] = [];
  let prev: string | null = null;
  let turn: string | undefined;
  let tools = 0;
  let shots = 0;
  for (let i = 0; i < count; i++) {
    const id = uid();
    const createdAt = t0 + i * 1000;
    let m: ChatMessage;
    const kind = i % 10;
    if (kind === 0 || kind === 5) {
      m = { id, convId: bigId, parentId: prev, seq: i, role: "user", content: `Question ${i}: how does this part work?`, createdAt };
      turn = id;
    } else if (kind === 3 && tools < 40) {
      tools++;
      const callId = `call_${i}`;
      m = {
        id,
        convId: bigId,
        parentId: prev,
        seq: i,
        role: "tool",
        content: "Edited src/value.ts",
        toolCallId: callId,
        toolName: "edit_file",
        toolStatus: "ok",
        toolMeta: { path: "src/value.ts", hunks: hunks(i), added: 1, removed: 1 },
        createdAt,
      };
    } else if (kind === 7 && shots < 30) {
      shots++;
      m = { id, convId: bigId, parentId: prev, seq: i, role: "tool", content: "Screenshot taken", toolName: "computer", toolStatus: "ok", toolImages: [shot.ref], createdAt };
    } else {
      const body = [PROSE[i % PROSE.length], kind === 1 ? CODE : kind === 2 ? MATH : kind === 4 ? TABLE : ""].filter(Boolean).join("\n\n");
      m = {
        id,
        convId: bigId,
        parentId: prev,
        seq: i,
        role: "assistant",
        content: body,
        createdAt,
        stats: { model: "openai/gpt-4o-mini", providerId: "openrouter", promptTokens: 1000 + i, completionTokens: 200, cost: 0.0002 },
      };
    }
    if (turn && m.role !== "user") m.turnId = turn;
    else if (m.role === "user") m.turnId = id;
    rows.push(m);
    prev = id;
  }
  const big: Conversation = { ...makeConv(bigId, `Perf fixture · ${count} messages`, t0 + count * 1000), currentLeafId: prev, ...deriveStats(rows, rows) };
  const smalls: Conversation[] = [];
  const smallRows: ChatMessage[] = [];
  for (let i = 0; i < count; i++) {
    const id = uid();
    const t = t0 - i * 3_600_000;
    const u = uid();
    const a = uid();
    const r: ChatMessage[] = [
      { id: u, convId: id, parentId: null, seq: 0, role: "user", content: `Small chat ${i}`, createdAt: t, turnId: u },
      { id: a, convId: id, parentId: u, seq: 1, role: "assistant", content: PROSE[i % PROSE.length], createdAt: t + 1000, turnId: u },
    ];
    smallRows.push(...r);
    smalls.push({ ...makeConv(id, `Fixture chat ${i + 1}`, t + 1000), currentLeafId: a, ...deriveStats(r, r) });
  }
  // write in chunks so one transaction never gets huge
  await writeBatch({ blobs: [], convs: [big], messages: rows });
  for (let i = 0; i < smalls.length; i += 200) {
    const part = smalls.slice(i, i + 200);
    const ids = new Set(part.map((c) => c.id));
    await writeBatch({ blobs: [], convs: part, messages: smallRows.filter((m) => ids.has(m.convId)) });
  }
  convStore.set((s) => {
    const byId = { ...s.byId, [big.id]: big };
    for (const c of smalls) byId[c.id] = c;
    return { ...s, byId };
  });
  return { bigConvId: bigId, smallConvIds: smalls.map((c) => c.id) };
}
