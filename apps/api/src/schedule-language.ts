/** A narrow, deterministic English schedule path for the local demo. Live bots use the model's scheduling tools. */
import { validateTimezone } from "./state.js";

const dayNumbers: Record<string, string> = {
  sunday:"0", monday:"1", tuesday:"2", wednesday:"3", thursday:"4", friday:"5", saturday:"6",
};
const repeat = /\b(every day|daily|every weekday|weekdays|every (?:sunday|monday|tuesday|wednesday|thursday|friday|saturday))\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i;
const zone = /(?:\s+(?:in\s+)?(?:india(?:n standard)? time|IST|UTC|[A-Za-z_]+(?:\/[A-Za-z_+\-]+)+))(?:\s+time)?(?=\s*[,.;!?]|\s*$)/i;

export type DemoSchedule = { prompt: string; cron: string; timezone: string };
export function parseDemoSchedule(input: string): DemoSchedule | { question: string } | undefined {
  const text = input.trim();
  // Do not turn general discussion about schedules into side effects.
  if (!/^(?:please\s+)?(?:every\s|daily\s|weekdays\s|send me\b|give me\b|remind me\b|schedule\b)/i.test(text)) return undefined;
  const match = repeat.exec(text);
  if (!match) return undefined;
  const [, recurrence, hours, minutes = "0", period] = match;
  const hour = Number(hours);
  const minute = Number(minutes);
  if (minute > 59 || (period ? hour < 1 || hour > 12 : hour > 23)) return { question:"What time would you like this to run?" };
  if (!period && !match[0].includes(":")) return { question:"Please include AM or PM, or specify a 24-hour time." };
  const remainder = (text.slice(0, match.index) + text.slice(match.index + match[0].length)).trim();
  const zoneMatch = zone.exec(" " + remainder);
  if (!zoneMatch) return { question:"Please include the timezone in your schedule request, such as India time." };
  const label = zoneMatch[0].trim().replace(/^in\s+/i,"").replace(/\s+time$/i,"");
  const timezone = /^(?:india|indian standard|IST)$/i.test(label) ? "Asia/Kolkata" : /^UTC$/i.test(label) ? "UTC" : label;
  try { validateTimezone(timezone); } catch { return { question:"Which valid timezone should I use?" }; }
  const task = (" " + remainder).replace(zoneMatch[0], " ").trim().replace(/^[,.;\s]+|[.?!\s]+$/g,"").replace(/^please\s+/i,"");
  if (!task || /^(?:schedule|send me|give me|remind me)$/i.test(task)) return { question:"What would you like me to do on this schedule?" };
  const day = recurrence.toLowerCase();
  const weekdays = day.includes("weekday") ? "1-5" : dayNumbers[day.replace(/^every /,"")] ?? "*";
  return { prompt: task[0].toUpperCase() + task.slice(1), cron: `${minute} ${period ? hour % 12 + (period.toLowerCase() === "pm" ? 12 : 0) : hour} * * ${weekdays}`, timezone };
}
