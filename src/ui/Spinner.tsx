export function Spinner(p: { size?: 12 | 14 | 16 | 20; label?: string }): JSX.Element {
  const size = p.size ?? 14;
  return (
    <span className="ui-spinner" role={p.label ? "status" : undefined} aria-label={p.label} aria-hidden={p.label ? undefined : true} style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2.5" />
        <path d="M12 3a9 9 0 0 1 9 9" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
      </svg>
    </span>
  );
}
