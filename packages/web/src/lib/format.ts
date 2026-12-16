export const BODY_MIN = 500;
export const BODY_MAX = 1000;
export const BODY_HARD_MAX = 2000;
export const TITLE_MAX = 512;
export const KEYWORD_MAX = 128;
export const KEYWORDS_MAX = 64;

export function nonWhitespaceCount(text: string): number {
  let count = 0;
  for (const ch of text) {
    if (!/\s/u.test(ch)) count += 1;
  }
  return count;
}

export function projectLabel(projectId: string): string {
  const trimmed = projectId.replace(/\/+$/, "");
  const parts = trimmed.split("/");
  return parts[parts.length - 1] || projectId;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "从未";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

export function relativeTime(iso: string | null | undefined, nowMs: number = Date.now()): string {
  if (!iso) return "从未";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const diff = nowMs - date.getTime();
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return formatDateTime(iso).slice(0, 10);
}

export function stateLabel(state: string): string {
  switch (state) {
    case "published":
      return "已发布";
    case "medium_ready":
      return "待生成导航";
    case "archived":
      return "已归档";
    default:
      return state;
  }
}

export function kindLabel(kind: string): string {
  return kind === "hit" ? "命中" : kind === "access" ? "读取" : kind;
}

export function channelLabel(channel: string): string {
  switch (channel) {
    case "hotspot":
      return "热点注入";
    case "search":
      return "搜索";
    case "read":
      return "直接读取";
    default:
      return channel;
  }
}

export function sourceLabel(source: { provider: string; session_id: string; message_id: string }): string {
  return `${source.provider} · ${source.session_id.slice(0, 8)} · ${source.message_id.slice(0, 12)}`;
}

/** Case-insensitive subsequence match; returns a score (lower is better) or null. */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.trim().toLowerCase();
  if (q.length === 0) return 0;
  const t = text.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return direct;
  let ti = 0;
  let score = 1000;
  let gap = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found < 0) return null;
    score += found - ti;
    gap += 1;
    ti = found + 1;
  }
  return score + gap;
}
