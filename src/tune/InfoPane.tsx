// Inspector pane "info" (Alt+7; Chat order 15, Workspace 70): model card, conversation stats (cost by model), dates,
// project/assistant/workspace, and Context (W11): one bar per system-prompt part, tool definitions and messages, as a
// share of the model context, with "Compact now". Stats refresh on message:done and when the pane opens.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { engine, hasEngine } from "../core/engine";
import { fmtCost, fmtTokens, folderName, perMillion, relativeTime, shortModelName } from "../core/format";
import { errorText } from "../core/tauri";
import { MODE_INFO } from "../core/toolinfo";
import type { ModelInfo } from "../core/types";
import { useModel } from "../providers";
import { ensureMessages } from "../state/actions";
import { useStore } from "../state/createStore";
import { useConversation, useRun, useSettings } from "../state/hooks";
import { libraryStore, msgStore } from "../state/stores";
import { openLibrary } from "../state/ui";
import type { PaneProps } from "../ui/registry/panes";
import { Badge, Button, EmptyState, IconButton, ModelBadge, ProgressRing, Skeleton, toast } from "../ui";
import { aggregateStats, contextSummary, SOURCE_LABEL, type ConvStats } from "./model";
import { useContextBreakdown } from "./useContextBreakdown";
import "./tune.css";

function Block(p: { title: string; right?: ReactNode; children: ReactNode }): JSX.Element {
  return (
    <section className="tn-section tn-info-block">
      <div className="tn-section-head">
        <h3 className="tn-section-title">{p.title}</h3>
        <span className="tn-grow" />
        {p.right}
      </div>
      <div className="tn-section-body">{p.children}</div>
    </section>
  );
}

function Fact(p: { label: string; children: ReactNode; title?: string }): JSX.Element {
  return (
    <>
      <dt className="tn-fact-label">{p.label}</dt>
      <dd className="tn-fact-value" title={p.title}>
        {p.children}
      </dd>
    </>
  );
}

function pctText(tokens: number, share: number): string {
  if (tokens <= 0) return "—";
  const pct = share * 100;
  if (pct < 0.1) return "<0.1%";
  return pct < 10 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
}

function fullDate(ts: number | undefined): string {
  return ts ? new Date(ts).toLocaleString() : "";
}

function capsList(m: ModelInfo): string[] {
  const out: string[] = [];
  const c = m.caps;
  if (!c || c.source === "default") return out;
  if (c.tools) out.push("tools");
  if (c.reasoning) out.push("reasoning");
  if (c.input.includes("image")) out.push("vision");
  if (c.structured) out.push("structured output");
  if (c.webSearch) out.push("web search");
  if (c.promptCaching) out.push("prompt caching");
  if (c.output.includes("image")) out.push("image output");
  return out;
}

function ModelCard(p: { refStr: string; model: ModelInfo | undefined; providerLabel: string }): JSX.Element {
  const [more, setMore] = useState(false);
  const m = p.model;
  const providerId = m?.providerId ?? p.refStr.split(":")[0];
  const desc = m?.description?.trim() ?? "";
  const long = desc.length > 280;
  const ctx = m?.caps?.contextLength ?? m?.context_length ?? m?.top_provider?.context_length ?? undefined;
  const maxOut = m?.caps?.maxOutput ?? m?.top_provider?.max_completion_tokens ?? undefined;
  const inputs = m?.caps && m.caps.source !== "default" ? m.caps.input : m?.architecture?.input_modalities;
  const outputs = m?.caps && m.caps.source !== "default" ? m.caps.output : m?.architecture?.output_modalities;
  const caps = m ? capsList(m) : [];
  return (
    <div className="tn-model">
      <div className="tn-model-head">
        <ModelBadge providerId={providerId} size={24} />
        <div className="tn-model-names">
          <div className="tn-model-name">{shortModelName(p.refStr, m?.name)}</div>
          <div className="tn-muted tn-mono tn-ellipsis" title={p.refStr}>
            {p.providerLabel} · {m?.id ?? p.refStr}
          </div>
        </div>
        {m?.free && <Badge tone="ok">free</Badge>}
        {m?.local && <Badge tone="info">local</Badge>}
      </div>
      {!m && <div className="tn-note">This model isn't in the catalog right now, so its details are unknown.</div>}
      {desc && (
        <div className="tn-model-desc-wrap">
          <div className={`tn-model-desc${more || !long ? "" : " is-clamped"}`}>{desc}</div>
          {long && (
            <button type="button" className="tn-link tn-model-more" onClick={() => setMore((x) => !x)}>
              {more ? "Less" : "More"}
            </button>
          )}
        </div>
      )}
      {m && (
        <dl className="tn-facts">
          <Fact label="Context">{ctx ? `${fmtTokens(ctx)} tokens` : "—"}</Fact>
          {maxOut ? <Fact label="Max output">{`${fmtTokens(maxOut)} tokens`}</Fact> : null}
          <Fact label="Price">
            {m.free ? "free" : `${perMillion(m.price?.input)} in · ${perMillion(m.price?.output)} out`}
          </Fact>
          {m.price?.cacheRead !== undefined && <Fact label="Cached input">{perMillion(m.price.cacheRead)}</Fact>}
          {inputs?.length ? <Fact label="Input">{inputs.join(", ")}</Fact> : null}
          {outputs?.length ? <Fact label="Output">{outputs.join(", ")}</Fact> : null}
          {caps.length > 0 && <Fact label="Supports">{caps.join(", ")}</Fact>}
          {m.created ? (() => {
            const ms = m.created > 1e12 ? m.created : m.created * 1000;
            return (
              <Fact label="Released" title={new Date(ms).toLocaleString()}>
                {new Date(ms).toLocaleDateString()}
              </Fact>
            );
          })() : null}
        </dl>
      )}
    </div>
  );
}

function CostByModel(p: { stats: ConvStats; names: (ref: string | undefined, model: string | undefined) => string }): JSX.Element | null {
  if (!p.stats.byModel.length) return null;
  return (
    <div className="tn-bymodel" role="table" aria-label="Cost by model">
      <div className="tn-bymodel-row tn-bymodel-head" role="row">
        <span role="columnheader">Model</span>
        <span role="columnheader" className="tn-num-cell">Replies</span>
        <span role="columnheader" className="tn-num-cell" title="Input / output tokens">Tokens</span>
        <span role="columnheader" className="tn-num-cell">Cost</span>
      </div>
      {p.stats.byModel.map((u) => (
        <div key={u.key} className="tn-bymodel-row" role="row">
          <span role="cell" className="tn-ellipsis" title={u.ref ?? u.model}>
            {p.names(u.ref, u.model)}
          </span>
          <span role="cell" className="tn-num-cell">{u.replies.toLocaleString()}</span>
          <span role="cell" className="tn-num-cell">
            {fmtTokens(u.promptTokens)} / {fmtTokens(u.completionTokens)}
          </span>
          <span role="cell" className="tn-num-cell">{u.hasCost ? fmtCost(u.cost, u.estimated) : "—"}</span>
        </div>
      ))}
    </div>
  );
}

function ContextBlock(p: { convId: string; active: boolean; running: boolean; messageCount: number }): JSX.Element | null {
  const bd = useContextBreakdown(p.convId, p.active);
  const [compacting, setCompacting] = useState(false);
  const sum = useMemo(() => (bd.data ? contextSummary(bd.data) : null), [bd.data]);
  if (!hasEngine()) return null;
  const compact = async () => {
    setCompacting(true);
    try {
      await engine().compact(p.convId);
      toast.show({ text: "Conversation compacted", tone: "ok" });
    } catch (e) {
      toast.show({ text: `Couldn't compact: ${errorText(e)}`, tone: "danger" });
    } finally {
      setCompacting(false);
      bd.refresh();
    }
  };
  const used = sum?.used ?? null;
  const tone = used !== null && used >= 0.9 ? "danger" : used !== null && used >= 0.7 ? "warn" : "neutral";
  return (
    <Block
      title="Context"
      right={<IconButton icon="refresh" label="Recalculate context" size="xs" onClick={bd.refresh} disabled={bd.loading} />}
    >
      {!sum ? (
        bd.error ? <div className="tn-row-error">{bd.error}</div> : <Skeleton rows={3} />
      ) : (
        <>
          <div className="tn-ctx-total">
            {used !== null && <ProgressRing value={used} size={20} tone={tone} label={`${Math.round(used * 100)}% of the context window`} />}
            <span>
              <strong>{fmtTokens(sum.total)}</strong> tokens
              {sum.contextLength ? (
                <span className="tn-muted">
                  {" "}
                  · {pctText(sum.total, used ?? 0)} of {fmtTokens(sum.contextLength)}
                </span>
              ) : (
                <span className="tn-muted"> · context size unknown</span>
              )}
            </span>
          </div>
          <ul className="tn-bars" aria-label="Context breakdown">
            {sum.bars.map((bar) => (
              <li key={bar.key} className={`tn-bar tn-bar--${bar.source === "tool-schemas" ? "tools" : bar.source === "messages" ? "messages" : "prompt"}`}>
                <span className="tn-bar-label" title={bar.source in SOURCE_LABEL ? SOURCE_LABEL[bar.source as keyof typeof SOURCE_LABEL] : bar.label}>
                  {bar.label}
                </span>
                <span className="tn-bar-tokens">{fmtTokens(bar.tokens)}</span>
                <span className="tn-bar-track" aria-hidden="true">
                  <span className="tn-bar-fill" style={{ width: `${Math.min(100, bar.share * 100)}%` }} />
                </span>
                <span className="tn-bar-pct">{pctText(bar.tokens, bar.share)}</span>
              </li>
            ))}
          </ul>
          <div className="tn-ctx-actions">
            <span className="tn-muted">Estimates (about 4 characters per token)</span>
            <span className="tn-grow" />
            <Button size="sm" icon="archive" loading={compacting} disabled={p.running || compacting || p.messageCount < 2} onClick={() => void compact()} title="Summarize the conversation so far into a new starting point">
              Compact now
            </Button>
          </div>
        </>
      )}
    </Block>
  );
}

export default function InfoPane(p: PaneProps): JSX.Element {
  const convId = p.convId;
  const conv = useConversation(convId);
  const model = useModel(conv?.model);
  const configs = useSettings((s) => s.providers);
  const run = useRun(convId);
  const project = useStore(libraryStore, (s) => (conv?.projectId ? s.projects[conv.projectId] : undefined));
  const assistant = useStore(libraryStore, (s) => (conv?.assistantId ? s.assistants[conv.assistantId] : undefined));
  const [stats, setStats] = useState<ConvStats | null>(null);

  const compute = useCallback(() => {
    if (!convId) return;
    const entry = msgStore.get().byConv[convId];
    if (entry?.status === "ready") setStats(aggregateStats(Object.values(entry.byId)));
  }, [convId]);

  // when opened, on conversation switch and when the message count changes: (load and) recompute
  const messageCount = conv?.messageCount ?? 0;
  useEffect(() => {
    setStats(null);
  }, [convId]);
  useEffect(() => {
    if (!convId || !p.active) return;
    let alive = true;
    compute();
    if (messageCount > 0) {
      void ensureMessages(convId)
        .then(() => {
          if (alive) compute();
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
  }, [convId, p.active, messageCount, compute]);

  // message:done for this conversation
  useEffect(() => {
    if (!convId || !hasEngine()) return;
    return engine().on((e) => {
      if (e.type === "message:done" && e.convId === convId) compute();
    });
  }, [convId, compute]);

  const providerLabelOf = useCallback(
    (ref: string): string => {
      const id = ref.split(":")[0];
      return configs.find((c) => c.id === id)?.label ?? id;
    },
    [configs],
  );

  if (!convId || !conv) {
    return (
      <div className="tn-pane">
        <EmptyState icon="info" title="No conversation" description="Open a conversation to see its model, usage and context." compact />
      </div>
    );
  }

  const names = (ref: string | undefined, m: string | undefined) => (ref ? shortModelName(ref) : m ? shortModelName(m) : "Unknown model");
  const empty = conv.messageCount === 0;
  const running = !!run && (run.status === "running" || run.status === "waiting");

  return (
    <div className="tn-pane tn-info">
      <Block title="Model">
        <ModelCard refStr={conv.model} model={model} providerLabel={providerLabelOf(conv.model)} />
      </Block>

      {empty ? (
        <div className="tn-muted tn-pad">Stats appear after the first reply.</div>
      ) : (
        <>
          <Block title="Conversation">
            <dl className="tn-facts">
              <Fact label="Messages">{conv.messageCount.toLocaleString()}</Fact>
              {stats && <Fact label="Replies">{`${stats.replies.toLocaleString()}${stats.toolCalls ? ` · ${stats.toolCalls.toLocaleString()} tool calls` : ""}`}</Fact>}
              <Fact label="Tokens">{fmtTokens(conv.totalTokens)}</Fact>
              <Fact label="Cost">{conv.totalCost > 0 ? fmtCost(conv.totalCost, stats?.estimated) : stats?.hasCost ? fmtCost(0) : "—"}</Fact>
              {conv.lastContextTokens > 0 && <Fact label="Last prompt">{`${fmtTokens(conv.lastContextTokens)} tokens`}</Fact>}
              {stats?.avgTtftMs !== undefined && <Fact label="Avg. first token">{`${(stats.avgTtftMs / 1000).toFixed(1)} s`}</Fact>}
            </dl>
            {stats ? <CostByModel stats={stats} names={names} /> : <Skeleton rows={2} />}
          </Block>

          <ContextBlock convId={convId} active={p.active} running={running} messageCount={conv.messageCount} />
        </>
      )}

      <Block title="Details">
        <dl className="tn-facts">
          <Fact label="Created" title={fullDate(conv.createdAt)}>
            {new Date(conv.createdAt).toLocaleDateString()} ({relativeTime(conv.createdAt)})
          </Fact>
          <Fact label="Updated" title={fullDate(conv.updatedAt)}>
            {relativeTime(conv.updatedAt)}
          </Fact>
          {conv.lastRunAt ? (
            <Fact label="Last run" title={fullDate(conv.lastRunAt)}>
              {relativeTime(conv.lastRunAt)}
            </Fact>
          ) : null}
          <Fact label="Mode">{conv.mode === "workspace" ? `Workspace${conv.agentMode ? ` · ${MODE_INFO[conv.agentMode].label}` : ""}` : "Chat"}</Fact>
          {conv.workspace && (
            <Fact label="Folder" title={conv.workspace}>
              {folderName(conv.workspace)}
            </Fact>
          )}
          {conv.projectId && (
            <Fact label="Project">
              {project ? (
                <button type="button" className="tn-link" onClick={() => openLibrary("projects", project.id)}>
                  {project.emoji ? `${project.emoji} ` : ""}
                  {project.name}
                </button>
              ) : (
                <span className="tn-muted">Deleted project</span>
              )}
            </Fact>
          )}
          <Fact label="Assistant">
            {assistant ? (
              <button type="button" className="tn-link" onClick={() => openLibrary("assistants", assistant.id)}>
                {assistant.emoji} {assistant.name}
              </button>
            ) : conv.assistantId ? (
              <span className="tn-muted">Deleted assistant</span>
            ) : (
              "Default"
            )}
          </Fact>
          {conv.tags && conv.tags.length > 0 && <Fact label="Tags">{conv.tags.join(", ")}</Fact>}
          {conv.incognito && <Fact label="Privacy">Incognito · not saved</Fact>}
        </dl>
      </Block>
    </div>
  );
}
