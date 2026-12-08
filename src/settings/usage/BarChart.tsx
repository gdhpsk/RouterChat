// Daily spend bars as inline SVG (no chart library). Labels live in HTML so they don't stretch with the SVG.
import { useState } from "react";
import { fmtUsd, niceMax, type DayBucket } from "./aggregate";

function dayLabel(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function BarChart({ days, height = 140 }: { days: DayBucket[]; height?: number }): JSX.Element {
  const [hover, setHover] = useState<number | null>(null);
  const max = niceMax(Math.max(0, ...days.map((d) => d.cost)));
  const n = Math.max(1, days.length);
  const W = n * 10;
  const H = 100;
  const total = days.reduce((a, d) => a + d.cost, 0);
  const shown = hover !== null ? days[hover] : null;
  const ticks = [0, Math.floor((n - 1) / 2), n - 1].filter((v, i, a) => a.indexOf(v) === i);

  return (
    <figure className="st-chart" aria-label={`Daily spend, ${days.length} days, total ${fmtUsd(total)}`}>
      <div className="st-chart-top">
        <span className="st-muted">{shown ? `${dayLabel(shown.day)} · ${fmtUsd(shown.cost, shown.estimated)} · ${shown.requests.toLocaleString()} requests` : `Max ${fmtUsd(max)} / day`}</span>
      </div>
      <svg
        className="st-chart-svg"
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        style={{ height }}
        role="img"
        aria-hidden="true"
        onMouseLeave={() => setHover(null)}
      >
        <line className="st-chart-axis" x1={0} x2={W} y1={H - 0.5} y2={H - 0.5} vectorEffect="non-scaling-stroke" />
        <line className="st-chart-grid" x1={0} x2={W} y1={H / 2} y2={H / 2} vectorEffect="non-scaling-stroke" />
        {days.map((d, i) => {
          const h = max > 0 ? (d.cost / max) * (H - 2) : 0;
          return (
            <g key={d.day} onMouseEnter={() => setHover(i)}>
              <rect className="st-chart-hit" x={i * 10} y={0} width={10} height={H} />
              <rect
                className={`st-chart-bar${hover === i ? " is-hover" : ""}${d.estimated ? " is-estimated" : ""}`}
                x={i * 10 + 1.5}
                y={H - Math.max(d.cost > 0 ? 1 : 0, h)}
                width={7}
                height={Math.max(d.cost > 0 ? 1 : 0, h)}
              />
            </g>
          );
        })}
      </svg>
      <div className="st-chart-x" aria-hidden="true">
        {ticks.map((t, i) => {
          const isFirst = i === 0;
          const isLast = i === ticks.length - 1 && ticks.length > 1;
          const left = isFirst ? "0%" : isLast ? "100%" : `${((t + 0.5) / n) * 100}%`;
          return (
            <span key={t} style={{ left }}>
              {dayLabel(days[t]?.day ?? "")}
            </span>
          );
        })}
      </div>
      <table className="sr-only">
        <caption>Daily spend</caption>
        <tbody>
          {days.map((d) => (
            <tr key={d.day}>
              <th scope="row">{d.day}</th>
              <td>{fmtUsd(d.cost, d.estimated)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
