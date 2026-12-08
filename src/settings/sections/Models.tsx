// Settings ▸ Models (§2.13): default models per mode, favorites (reorder by drag or ↑↓), hidden models, routing.
import { useState, type DragEvent } from "react";
import type { ModelRef } from "../../core/types";
import { shortModelName } from "../../core/format";
import { providers, useModel } from "../../providers";
import { updateSettings } from "../../state/actions";
import { useSettings } from "../../state/hooks";
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { Icon } from "../../ui/icons";
import { IconButton } from "../../ui/IconButton";
import { ModelBadge } from "../../ui/ModelBadge";
import { SettingGroup, SettingRow } from "../../ui/SettingRow";
import { Switch } from "../../ui/Switch";
import { ModelField, SectionHeader } from "../common";
import { sectionMeta } from "../entries";

/** move item `from` to index `to` */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const out = [...list];
  if (from < 0 || from >= out.length) return out;
  const [x] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(out.length, to)), 0, x);
  return out;
}

function ModelLine({ refId }: { refId: ModelRef }): JSX.Element {
  const m = useModel(refId);
  const providerId = providers.parseModelRef(refId).providerId;
  return (
    <span className="st-model">
      <ModelBadge providerId={providerId} size={20} />
      <span className="st-model-text">
        <span className="st-model-name">{m?.name ?? shortModelName(refId)}</span>
        <span className="st-model-ref ui-mono">{refId}</span>
      </span>
    </span>
  );
}

function Favorites({ favorites }: { favorites: ModelRef[] }): JSX.Element {
  const [drag, setDrag] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const write = (next: ModelRef[]) => updateSettings({ favorites: next });
  const move = (from: number, to: number) => {
    write(moveItem(favorites, from, to));
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-fav-index="${to}"] [data-fav-handle]`)?.focus());
  };

  if (!favorites.length)
    return <EmptyState compact icon="star" title="No favorites yet" description="Star models in the model picker to keep them at the top of the model menu." />;

  return (
    <ol className="st-list" aria-label="Favorite models">
      {favorites.map((ref, i) => (
        <li
          key={ref}
          data-fav-index={i}
          className={`st-list-row${drag === i ? " is-dragging" : ""}${over === i && drag !== null && drag !== i ? " is-over" : ""}`}
          draggable
          onDragStart={(e: DragEvent) => {
            setDrag(i);
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", ref);
          }}
          onDragOver={(e) => {
            if (drag === null) return;
            e.preventDefault();
            setOver(i);
          }}
          onDragLeave={() => setOver((o) => (o === i ? null : o))}
          onDrop={(e) => {
            e.preventDefault();
            if (drag !== null && drag !== i) write(moveItem(favorites, drag, i));
            setDrag(null);
            setOver(null);
          }}
          onDragEnd={() => {
            setDrag(null);
            setOver(null);
          }}
        >
          <span className="st-grip" aria-hidden="true">
            <Icon name="grip" size={14} />
          </span>
          <ModelLine refId={ref} />
          <span className="st-grow" />
          <IconButton
            icon="chevron-down"
            className="st-rot180"
            size="xs"
            label="Move up"
            data-fav-handle=""
            disabled={i === 0}
            onClick={() => move(i, i - 1)}
          />
          <IconButton icon="chevron-down" size="xs" label="Move down" disabled={i === favorites.length - 1} onClick={() => move(i, i + 1)} />
          <IconButton icon="x" size="xs" label={`Remove ${shortModelName(ref)} from favorites`} onClick={() => write(favorites.filter((f) => f !== ref))} />
        </li>
      ))}
    </ol>
  );
}

export default function ModelsSection(): JSX.Element {
  const defaults = useSettings((s) => s.defaultModels);
  const favorites = useSettings((s) => s.favorites);
  const hidden = useSettings((s) => s.hiddenModels);
  const preferDirect = useSettings((s) => s.preferDirect);
  const enrich = useSettings((s) => s.enrichFromOpenRouter);
  const routes = useSettings((s) => s.familyRoutes);
  const meta = sectionMeta("models")!;
  const routeCount = Object.keys(routes).length;

  return (
    <div className="st-section">
      <SectionHeader title={meta.title} description={meta.description} />

      <SettingGroup title="Defaults" description="New conversations start with these. A workspace or project can override them.">
        <SettingRow
          id="models-default-chat"
          label="Default model for Chat"
          control={<ModelField purpose="default-chat" value={defaults.chat} onChange={(ref) => ref && updateSettings((s) => ({ ...s, defaultModels: { ...s.defaultModels, chat: ref } }))} />}
        />
        <SettingRow
          id="models-default-workspace"
          label="Default model for Workspace"
          description="Agents work best with models that can use tools."
          control={
            <ModelField purpose="default-workspace" value={defaults.workspace} onChange={(ref) => ref && updateSettings((s) => ({ ...s, defaultModels: { ...s.defaultModels, workspace: ref } }))} />
          }
        />
      </SettingGroup>

      <SettingGroup title="Favorites" description="Shown first in the composer's model menu. Drag to reorder.">
        <div data-anchor="models-favorites" className="st-anchor st-pad">
          <Favorites favorites={favorites} />
        </div>
      </SettingGroup>

      <SettingGroup title="Hidden models">
        <div data-anchor="models-hidden" className="st-anchor st-pad">
          {hidden.length === 0 ? (
            <div className="st-hint">No hidden models. Hide models from the model picker's ⋯ menu.</div>
          ) : (
            <ul className="st-list" aria-label="Hidden models">
              {hidden.map((ref) => (
                <li key={ref} className="st-list-row">
                  <ModelLine refId={ref} />
                  <span className="st-grow" />
                  <Button size="sm" variant="ghost" icon="eye" onClick={() => updateSettings((s) => ({ ...s, hiddenModels: s.hiddenModels.filter((h) => h !== ref) }))}>
                    Unhide
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </SettingGroup>

      <SettingGroup title="Routing and metadata">
        <SettingRow
          id="models-prefer-direct"
          label="Prefer direct provider"
          description="When a model is available both directly (e.g. your Anthropic key) and through OpenRouter, use the direct API."
          control={<Switch checked={preferDirect} onChange={(v) => updateSettings({ preferDirect: v })} ariaLabel="Prefer direct provider" />}
        />
        {routeCount > 0 && (
          <SettingRow
            id="models-routes"
            label="Remembered provider choices"
            description={`${routeCount} model famil${routeCount === 1 ? "y has" : "ies have"} a provider you picked in the model picker.`}
            control={
              <Button size="sm" variant="ghost" onClick={() => updateSettings({ familyRoutes: {} })}>
                Forget
              </Button>
            }
          />
        )}
        <SettingRow
          id="models-enrich"
          label="Enrich metadata from OpenRouter"
          description="Fills in prices, context sizes and capabilities for direct and local providers using OpenRouter's public model list."
          control={<Switch checked={enrich} onChange={(v) => updateSettings({ enrichFromOpenRouter: v })} ariaLabel="Enrich metadata from OpenRouter" />}
        />
      </SettingGroup>
    </div>
  );
}
