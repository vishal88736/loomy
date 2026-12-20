/** Project provider text into user-visible replies, including journals saved before filtering. */
import type { RunEvent } from "@loomy/contracts";

const tags = ["<thinking>", "</thinking>", "<think>", "</think>", "<analysis>", "</analysis>", "<response>", "</response>"];

/** Hold incomplete tags so a stream cannot publish a prefix that would need retracting. */
function replyReader() {
  let pending = "";
  let privateDepth = 0;
  let trimSeparator = false;
  return (chunk: string, partial: boolean) => {
    const text = pending + chunk;
    pending = "";
    let output = "";
    const append = (value: string) => {
      if (privateDepth) return;
      if (trimSeparator) value = value.trimStart();
      if (value) trimSeparator = false;
      output += value;
    };
    let offset = 0;
    for (const match of text.matchAll(/<\/?(?:thinking|think|analysis|response)>/gi)) {
      append(text.slice(offset, match.index));
      const tag = match[0].toLowerCase();
      if (!tag.includes("response")) {
        privateDepth = Math.max(0, privateDepth + (tag.startsWith("</") ? -1 : 1));
      }
      trimSeparator = true;
      offset = match.index + tag.length;
    }
    const tail = text.slice(offset);
    const index = tail.lastIndexOf("<");
    if (partial && index >= 0 && tags.some(tag => tag.startsWith(tail.slice(index).toLowerCase()))) {
      pending = tail.slice(index);
      append(tail.slice(0, index));
    } else append(tail);
    return output;
  };
}

/** Filter before the first UI chunk is committed to the run journal. */
export function visibleReply(text: string, partial = false) {
  return text.includes("<") ? replyReader()(text, partial) : text;
}

/** Preserve event IDs for quotes and reconnects. Apply cursors only after reconstructing tag state. */
export function visibleRunEvents(events: RunEvent[]): RunEvent[] {
  if (!events.some(e => e.type === "text" && e.text.includes("<"))) return events;
  const read = replyReader();
  let last = events.length - 1;
  while (last >= 0 && events[last].type !== "text") last--;
  return events.map((event, index) => event.type === "text" ? { ...event, text: read(event.text, index < last) } : event);
}
