import type { Tool } from "./types";

function pad(n: number) {
  return String(n).padStart(2, "0");
}

/** Local ISO-8601 timestamp with offset, e.g. 2026-09-27T19:30:05+12:00 */
export function localIso(d: Date): string {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

export const datetimeTool: Tool = {
  definition: {
    name: "get_current_datetime",
    description:
      "Get the user's current local date, time, weekday and timezone. Call this whenever the answer depends on today's date or the current time.",
    parameters: { type: "object", properties: {} },
  },
  async run() {
    const now = new Date();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "unknown";
    const human = now.toLocaleString(undefined, {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    return `${human}\nISO: ${localIso(now)}\nTimezone: ${tz}\nUTC: ${now.toISOString()}`;
  },
};
