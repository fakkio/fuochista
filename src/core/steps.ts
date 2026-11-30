import type { StoveChanges } from "../cloud/cloud.ts";
import { WEEKDAYS, type DayGroup, type Step } from "../programs/validate.ts";

/** Step times are wall-clock times in the household's time zone, daylight saving included. */
export const TIME_ZONE = "Europe/Rome";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** One Step falling on one date: when it happens, and what it writes. */
export interface StepOccurrence {
  /** The instant the Step happens (epoch ms). */
  at: number;
  /** The Step's wall-clock time, as the household wrote it. */
  time: string;
  changes: StoveChanges;
}

/** What a Step asks of the Stove; the fields it leaves out stay as they are. */
function changesOf(step: Step): StoveChanges {
  if ("off" in step) return { on: false };
  const changes: StoveChanges = {};
  if (step.on) changes.on = true;
  if (step.power !== undefined) changes.power = step.power;
  if (step.fan !== undefined) changes.fan = step.fan;
  if (step.waterTemperature !== undefined) changes.waterSetpoint = step.waterTemperature;
  return changes;
}

const wallFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIME_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
});

/** The wall-clock time at `t`, written as if it were UTC: comparable, and free of offsets. */
function wall(t: number): number {
  const p = Object.fromEntries(wallFormat.formatToParts(t).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
}

/**
 * The instant a wall-clock time happens. A time the clock goes through twice (the repeated hour) happens
 * the first time; a time the clock skips (the lost hour) happens at the jump, so each Step runs once.
 */
function instantOf(wallTime: number): number {
  // Rome is one or two hours ahead of UTC: the earlier candidate is the first time through a repeated hour.
  for (const offset of [2 * HOUR, HOUR]) {
    if (wall(wallTime - offset) === wallTime) return wallTime - offset;
  }
  // Skipped: find the first minute whose wall time is past it, between the two candidates.
  let [before, after] = [wallTime - 2 * HOUR, wallTime - HOUR];
  while (after - before > MIN) {
    const mid = before + Math.floor((after - before) / 2 / MIN) * MIN;
    if (wall(mid) > wallTime) after = mid;
    else before = mid;
  }
  return after;
}

/** Every Step occurrence of a Program in the interval (from, to], in time order. */
export function occurrencesBetween(dayGroups: DayGroup[], from: number, to: number): StepOccurrence[] {
  const found: StepOccurrence[] = [];
  // The local dates the interval touches.
  const first = Math.floor(wall(from) / DAY) * DAY;
  const last = Math.floor(wall(to) / DAY) * DAY;
  for (let date = first; date <= last; date += DAY) {
    const weekday = WEEKDAYS[(new Date(date).getUTCDay() + 6) % 7];
    for (const group of dayGroups) {
      if (!group.days.includes(weekday)) continue;
      for (const step of group.steps) {
        const [h, m] = step.time.split(":").map(Number);
        const at = instantOf(date + h * HOUR + m * MIN);
        if (at > from && at <= to) found.push({ at, time: step.time, changes: changesOf(step) });
      }
    }
  }
  return found.sort((a, b) => a.at - b.at);
}
