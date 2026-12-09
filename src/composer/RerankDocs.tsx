// Candidate documents editor for Rerank models (lazy-loaded chunk).
import { useState } from "react";
import { setRerankDocs } from "../state/actions";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";
import { Icon } from "../ui/icons";

export interface RerankDocsProps {
  convId: string;
  docs: string[];
  onCollapse: () => void;
}

export function splitBulkDocs(raw: string): string[] {
  return raw
    .split(/\r?\n\s*\r?\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export default function RerankDocs({ convId, docs, onCollapse }: RerankDocsProps): JSX.Element {
  const [bulkMode, setBulkMode] = useState(false);
  const [bulkText, setBulkText] = useState("");

  const commit = (next: string[]) => {
    setRerankDocs(convId, next);
  };

  const addDoc = () => {
    commit([...docs, ""]);
  };

  const updateDoc = (index: number, value: string) => {
    const next = [...docs];
    next[index] = value;
    commit(next);
  };

  const removeDoc = (index: number) => {
    commit(docs.filter((_, i) => i !== index));
  };

  const applyBulk = (replace: boolean) => {
    const parsed = splitBulkDocs(bulkText);
    if (!parsed.length) return;
    commit(replace ? parsed : [...docs.filter((d) => d.trim()), ...parsed]);
    setBulkText("");
    setBulkMode(false);
  };

  const nonEmptyCount = docs.filter((d) => d.trim()).length;

  return (
    <div className="cp-panel" role="region" aria-label="Rerank candidate documents">
      <div className="cp-panel-head">
        <Icon name="sort" size={14} className="cp-panel-icon" />
        <span className="cp-panel-title">Candidate Documents</span>
        <span className="cp-panel-meta">
          {nonEmptyCount} {nonEmptyCount === 1 ? "doc" : "docs"}
        </span>
        <span className="cp-grow" />
        <button
          type="button"
          className={`cp-mini-chip${bulkMode ? " is-active" : ""}`}
          onClick={() => setBulkMode((b) => !b)}
        >
          {bulkMode ? "Cards" : "Bulk paste"}
        </button>
        {docs.length > 0 && (
          <button type="button" className="cp-mini-chip" onClick={() => commit([])}>
            Clear
          </button>
        )}
        <IconButton icon="x" size="xs" label="Collapse candidate documents" onClick={onCollapse} />
      </div>

      {bulkMode ? (
        <div className="cp-panel-json">
          <textarea
            className="cp-panel-textarea"
            rows={6}
            value={bulkText}
            onChange={(e) => setBulkText(e.target.value)}
            placeholder="Paste candidate documents separated by blank lines…"
            aria-label="Bulk candidate documents"
          />
          <div className="cp-panel-foot">
            <Button size="sm" variant="primary" disabled={!splitBulkDocs(bulkText).length} onClick={() => applyBulk(false)}>
              Append ({splitBulkDocs(bulkText).length})
            </Button>
            <Button size="sm" variant="secondary" disabled={!splitBulkDocs(bulkText).length} onClick={() => applyBulk(true)}>
              Replace all
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setBulkMode(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="cp-rerank-list">
          {docs.length === 0 ? (
            <div className="cp-panel-empty">
              Add candidate documents below (or use Bulk paste) to rank against your query.
            </div>
          ) : (
            docs.map((doc, idx) => (
              <div key={idx} className="cp-rerank-card">
                <span className="cp-rerank-num">#{idx + 1}</span>
                <textarea
                  className="cp-panel-textarea cp-rerank-input"
                  rows={2}
                  value={doc}
                  placeholder={`Document ${idx + 1}…`}
                  aria-label={`Candidate document ${idx + 1}`}
                  onChange={(e) => updateDoc(idx, e.target.value)}
                />
                <IconButton icon="trash" size="xs" label={`Remove document ${idx + 1}`} onClick={() => removeDoc(idx)} />
              </div>
            ))
          )}
          <div className="cp-panel-foot">
            <button type="button" className="cp-mini-chip" onClick={addDoc}>
              <Icon name="plus" size={12} /> Add document
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
