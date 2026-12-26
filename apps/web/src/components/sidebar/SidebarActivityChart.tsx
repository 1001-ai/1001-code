import { secondTick } from "@t3tools/client-runtime/clock";
import { useState, useSyncExternalStore } from "react";

const sampleTime = () => Math.floor(secondTick.getSnapshot() / 5_000);
const MAX_SAMPLES = 31;

type Counts = { working: number; active: number };

export function SidebarActivityChart({ working, active }: Counts) {
  const time = useSyncExternalStore(secondTick.subscribe, sampleTime);
  const [history, setHistory] = useState([{ time, working, active }]);
  const last = history[history.length - 1]!;
  if (time !== last.time || working !== last.working || active !== last.active) {
    // Replace the live sample within a tick. Don't connect across a suspended client.
    const previous =
      time === last.time
        ? history.slice(0, -1)
        : time === last.time + 1
          ? history.slice(1 - MAX_SAMPLES)
          : [];
    setHistory([...previous, { time, working, active }]);
  }

  const peak = Math.max(1, ...history.map((point) => Math.max(point.working, point.active)));
  const y = (value: number) => 30 - (value * 23) / peak;
  const series = (key: keyof Counts) => {
    const step = 208 / Math.max(1, history.length - 1);
    let previous = y(history[0]![key]);
    let line = `M6 ${previous}`;
    if (history.length === 1) line += " H214";
    for (let index = 1; index < history.length; index++) {
      const next = y(history[index]![key]);
      const x = 6 + index * step;
      const mid = x - step / 2;
      line += ` C${mid} ${previous} ${mid} ${next} ${x} ${next}`;
      previous = next;
    }
    return (
      <g className={key === "working" ? "text-info-foreground" : "text-success-foreground"}>
        <path d={`${line} V35 H6 Z`} fill="currentColor" fillOpacity={0.1} />
        <path
          d={line}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <circle cx={214} cy={previous} r={5} fill="currentColor" fillOpacity={0.18} />
        <circle
          cx={214}
          cy={previous}
          r={key === "active" && working === active ? 4 : 2.5}
          fill="currentColor"
        />
      </g>
    );
  };

  return (
    <svg
      aria-hidden="true"
      className="pointer-events-none h-9 w-full"
      viewBox="0 0 220 36"
      preserveAspectRatio="none"
    >
      {series("active")}
      {series("working")}
    </svg>
  );
}
