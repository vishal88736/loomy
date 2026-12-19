/** Render stored cron expressions for people without exposing implementation syntax. */
import cronstrue from "cronstrue";

export function describeSchedule(cron: string): string {
  try { return cronstrue.toString(cron, { use24HourTimeFormat: false, verbose: true }); }
  catch { return "Custom recurring schedule"; }
}

/** Human-readable zone name while retaining the exact IANA zone in storage. */
export function describeTimeZone(timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en", { timeZone, timeZoneName: "longGeneric" })
      .formatToParts(new Date()).find(part => part.type === "timeZoneName")?.value ?? timeZone;
  } catch { return timeZone; }
}
