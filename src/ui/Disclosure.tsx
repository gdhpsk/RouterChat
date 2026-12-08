import type { ReactNode } from "react";
import { useControllable, useStableId } from "./hooks";
import { Icon } from "./icons";

export function Disclosure(p: { title: ReactNode; open?: boolean; defaultOpen?: boolean; onOpenChange?: (o: boolean) => void; right?: ReactNode; children: ReactNode }): JSX.Element {
  const [open, setOpen] = useControllable(p.open, p.defaultOpen ?? false, p.onOpenChange);
  const id = useStableId("ui-disc");
  return (
    <div className={`ui-disclosure${open ? " is-open" : ""}`}>
      <div className="ui-disclosure-head">
        <button type="button" className="ui-disclosure-btn" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
          <Icon name="chevron-right" size={14} className="ui-disclosure-chevron" />
          <span className="ui-disclosure-title">{p.title}</span>
        </button>
        {p.right && <div className="ui-disclosure-right">{p.right}</div>}
      </div>
      <div className="ui-disclosure-body" id={id} hidden={!open}>
        {open && p.children}
      </div>
    </div>
  );
}
