import { displayKeyParts } from "./registry/accelerator";

/** "Ctrl+Shift+K" → styled keys */
export function Kbd(p: { keys: string }): JSX.Element {
  const parts = displayKeyParts(p.keys);
  return (
    <span className="ui-kbd" aria-label={parts.join(" ")}>
      {parts.map((k, i) => (
        <kbd key={i}>{k}</kbd>
      ))}
    </span>
  );
}
