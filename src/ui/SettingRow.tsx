import type { ReactNode } from "react";
import { useStableId } from "./hooks";

/** label + one-line description left, control right (§2.13). `id` is the settings-search anchor. */
export function SettingRow(p: { label: string; description?: ReactNode; control: ReactNode; id?: string; danger?: boolean; stacked?: boolean }): JSX.Element {
  const labelId = useStableId("ui-sr");
  return (
    <div
      className={`ui-setting-row${p.stacked ? " ui-setting-row--stacked" : ""}${p.danger ? " ui-setting-row--danger" : ""}`}
      id={p.id}
      data-anchor={p.id}
      role="group"
      aria-labelledby={labelId}
    >
      <div className="ui-setting-text">
        <div className="ui-setting-label" id={labelId}>
          {p.label}
        </div>
        {p.description && <div className="ui-setting-desc">{p.description}</div>}
      </div>
      <div className="ui-setting-control">{p.control}</div>
    </div>
  );
}

export function SettingGroup(p: { title?: string; description?: ReactNode; children: ReactNode }): JSX.Element {
  return (
    <section className="ui-setting-group">
      {(p.title || p.description) && (
        <header className="ui-setting-group-head">
          {p.title && <h3 className="ui-setting-group-title">{p.title}</h3>}
          {p.description && <div className="ui-setting-group-desc">{p.description}</div>}
        </header>
      )}
      <div className="ui-setting-group-body">{p.children}</div>
    </section>
  );
}
