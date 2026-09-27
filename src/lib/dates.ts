import type { Conversation } from "../engine/types";

export interface ConversationGroup {
  label: string;
  items: Conversation[];
}

const DAY = 24 * 60 * 60 * 1000;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Buckets conversations ChatGPT-style: Pinned, Today, Yesterday, Previous 7/30 Days, then by month. */
export function groupConversations(items: Conversation[], now = Date.now()): ConversationGroup[] {
  const today = startOfDay(now);
  const yesterday = today - DAY;
  const week = today - 7 * DAY;
  const month = today - 30 * DAY;
  const thisYear = new Date(now).getFullYear();

  const order: string[] = ["Pinned", "Today", "Yesterday", "Previous 7 Days", "Previous 30 Days"];
  const buckets = new Map<string, Conversation[]>();
  const put = (label: string, c: Conversation) => {
    if (!buckets.has(label)) {
      buckets.set(label, []);
      if (!order.includes(label)) order.push(label);
    }
    buckets.get(label)!.push(c);
  };

  for (const c of items) {
    if (c.pinned) {
      put("Pinned", c);
      continue;
    }
    const t = c.updatedAt;
    if (t >= today) put("Today", c);
    else if (t >= yesterday) put("Yesterday", c);
    else if (t >= week) put("Previous 7 Days", c);
    else if (t >= month) put("Previous 30 Days", c);
    else {
      const d = new Date(t);
      const label = d.getFullYear() === thisYear ? MONTHS[d.getMonth()] : `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
      put(label, c);
    }
  }

  return order.filter((l) => buckets.has(l)).map((label) => ({ label, items: buckets.get(label)! }));
}

export function relativeLabel(ts: number, now = Date.now()): string {
  const diff = Math.max(0, now - ts);
  const m = Math.floor(diff / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}
