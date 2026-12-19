/** Group nearby turns, always marking a new local calendar day. */
export function startsGroup(at: string, previous?: string) {
  if (!previous) return true;
  const current = new Date(at);
  const last = new Date(previous);
  return current.getTime() - last.getTime() >= 30 * 60_000 || current.toDateString() !== last.toDateString();
}

/** Compare calendar dates so yesterday still works across daylight saving changes. */
export function messageTime(at: string, now = new Date()) {
  const date = new Date(at);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const day = date.toDateString() === now.toDateString() ? "Today"
    : date.toDateString() === yesterday.toDateString() ? "Yesterday"
    : date.toLocaleDateString("en", {
      weekday: "short", month: "short", day: "numeric",
      year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
    });
  return day + " " + date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}
