import { expect, test } from "vitest";
import { parseDemoSchedule } from "./schedule-language.js";

test("explicit English recurrence converts to a schedule in the requested timezone", () => {
  expect(parseDemoSchedule("Send me a morning brief every day at 9 AM India time.")).toEqual({prompt:"Send me a morning brief",cron:"0 9 * * *",timezone:"Asia/Kolkata"});
  expect(parseDemoSchedule("Every weekday at 5:30 PM in America/New_York, remind me to wrap up.")).toEqual({prompt:"Remind me to wrap up",cron:"30 17 * * 1-5",timezone:"America/New_York"});
});
test("ambiguous time, missing timezone and discussion do not create a schedule", () => {
  expect(parseDemoSchedule("Send me a digest every day at 9 India time.")).toMatchObject({question:expect.any(String)});
  expect(parseDemoSchedule("Send me a digest every day at 9 AM.")).toMatchObject({question:expect.stringContaining("timezone")});
  expect(parseDemoSchedule("What happens every day at 9 AM India time?")).toBeUndefined();
});
