// Small display helpers shared across the app.

export const base = (p: string) => p.split("/").filter(Boolean).at(-1) ?? p;
export const modelName = (m: string) => m.replace(/^[^:]+:/, "").replace(/^hf\.co\/[^/]+\//, "");

/** A stable color per workspace, so its conversations are easy to spot. */
const HUES = ["#2bb3a8", "#d9a62e", "#e0735a", "#5b8def", "#9b7be0", "#4cbf7f", "#d9628f"];
export function hueFor(s: string): string {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return HUES[h % HUES.length]!;
}
export function initials(s: string): string {
  const words = base(s).replace(/[-_.]+/g, " ").trim().split(/\s+/);
  return ((words[0]?.[0] ?? "?") + (words[1]?.[0] ?? "")).toUpperCase();
}
export function ago(t: number): string {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
/** "in 5m", "in 3h", "Wed 08:30" */
export function until(t: number): string {
  const s = Math.round((t - Date.now()) / 1000);
  if (s < 60) return "any moment";
  if (s < 3600) return `in ${Math.ceil(s / 60)}m`;
  if (s < 6 * 3600) {
    const m = Math.round(s / 60);
    return m % 60 ? `in ${Math.floor(m / 60)}h ${m % 60}m` : `in ${m / 60}h`;
  }
  return new Date(t).toLocaleString([], { weekday: "short", month: s > 6 * 86400 ? "short" : undefined, day: s > 6 * 86400 ? "numeric" : undefined, hour: "2-digit", minute: "2-digit" });
}
