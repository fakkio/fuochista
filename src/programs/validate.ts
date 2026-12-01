import { inRange, type StoveRanges } from "../cloud/cloud.ts";

/** Weekdays, Monday first; Step times are local (Europe/Rome) wall-clock times. */
export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** The Step fields that carry a value, each with the Stove range that bounds it. */
const FIELD_RANGE = { power: "power", fan: "fan", waterTemperature: "waterSetpoint" } as const satisfies Record<string, keyof StoveRanges>;
export type StepField = keyof typeof FIELD_RANGE;

/** Minimum gap between an ignition and a shutdown, in either order: the one source for Program validation and the core's protection. */
export const MIN_ON_OFF_GAP_MINUTES = 30;

/** A Step either switches the Stove off, or sets a non-empty subset of {on, power, fan, water temperature}. */
export type Step =
  | { time: string; off: true }
  | { time: string; on?: true; power?: number; fan?: number; waterTemperature?: number };

export interface DayGroup {
  days: Weekday[];
  steps: Step[];
}

export interface ProgramInput {
  name: string;
  dayGroups: DayGroup[];
}

type At = { day: Weekday; time: string };

export type Problem =
  | { code: "invalid_shape" }
  | { code: "name_required" }
  | { code: "invalid_day"; group: number; day: unknown }
  | { code: "day_in_two_groups"; day: Weekday }
  | { code: "invalid_time"; group: number; time: unknown }
  | { code: "empty_step"; group: number; time: string }
  | { code: "off_with_values"; group: number; time: string }
  | { code: "invalid_value"; group: number; time: string; field: string }
  | { code: "out_of_range"; group: number; time: string; field: StepField; min: number; max: number }
  | { code: "duplicate_time"; group: number; time: string }
  | { code: "too_close"; first: At; second: At; minGap: number };

export type ValidationResult = { ok: true; program: ProgramInput } | { ok: false; problems: Problem[] };

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MINUTES_PER_DAY = 24 * 60;
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;
const FIELDS = Object.keys(FIELD_RANGE) as StepField[];
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Checks untrusted input against every Program rule, its values against the ranges of the Stove it is for;
 * on success returns it normalised (Steps sorted by time).
 */
export function validateProgram(input: unknown, ranges: StoveRanges): ValidationResult {
  if (!isObject(input) || typeof input.name !== "string" || !Array.isArray(input.dayGroups)) {
    return { ok: false, problems: [{ code: "invalid_shape" }] };
  }
  const problems: Problem[] = [];
  const name = input.name.trim();
  if (!name) problems.push({ code: "name_required" });

  const seenDays = new Set<Weekday>();
  const dayGroups: DayGroup[] = [];
  for (const [g, raw] of input.dayGroups.entries()) {
    if (!isObject(raw) || !Array.isArray(raw.days) || !Array.isArray(raw.steps)) {
      problems.push({ code: "invalid_shape" });
      continue;
    }
    const days: Weekday[] = [];
    for (const day of raw.days) {
      if (!WEEKDAYS.includes(day)) problems.push({ code: "invalid_day", group: g, day });
      else if (seenDays.has(day)) problems.push({ code: "day_in_two_groups", day });
      else {
        seenDays.add(day);
        days.push(day);
      }
    }
    const steps: Step[] = [];
    for (const s of raw.steps) {
      const step = checkStep(s, g, ranges, problems);
      if (step) steps.push(step);
    }
    steps.sort((a, b) => a.time.localeCompare(b.time));
    for (let i = 1; i < steps.length; i++) {
      if (steps[i].time === steps[i - 1].time) problems.push({ code: "duplicate_time", group: g, time: steps[i].time });
    }
    dayGroups.push({ days: WEEKDAYS.filter((d) => days.includes(d)), steps });
  }

  problems.push(...tooClose(dayGroups));
  return problems.length > 0 ? { ok: false, problems } : { ok: true, program: { name, dayGroups } };
}

function checkStep(s: unknown, group: number, ranges: StoveRanges, problems: Problem[]): Step | null {
  if (!isObject(s) || typeof s.time !== "string" || !TIME.test(s.time)) {
    problems.push({ code: "invalid_time", group, time: isObject(s) ? s.time : undefined });
    return null;
  }
  const time = s.time;
  const present = FIELDS.filter((f) => s[f] !== undefined);
  if (s.off !== undefined) {
    if (s.off !== true) return invalid("off");
    if (s.on !== undefined || present.length > 0) {
      problems.push({ code: "off_with_values", group, time });
      return null;
    }
    return { time, off: true };
  }
  if (s.on !== undefined && s.on !== true) return invalid("on");
  if (s.on === undefined && present.length === 0) {
    problems.push({ code: "empty_step", group, time });
    return null;
  }
  const step: Step = { time };
  if (s.on === true) step.on = true;
  let ok = true;
  for (const field of present) {
    const value = s[field];
    const range = ranges[FIELD_RANGE[field]];
    if (!inRange(value, range)) {
      problems.push({ code: "out_of_range", group, time, field, min: range.min, max: range.max });
      ok = false;
    } else step[field] = value;
  }
  return ok ? step : null;

  function invalid(field: string) {
    problems.push({ code: "invalid_value", group, time, field });
    return null;
  }
}

/** Where the clocks jump from 02:00 to 03:00 on the last Sunday of March (EU rule), in minutes since Monday 00:00. */
const LOST_HOUR_START = WEEKDAYS.indexOf("sun") * MINUTES_PER_DAY + 2 * 60;
const LOST_HOUR = 60;
/** The week whose Sunday the clocks go forward is the shortest: every gap in it is at its shortest in real time. */
const MINUTES_PER_SHORT_WEEK = MINUTES_PER_WEEK - LOST_HOUR;

/**
 * A wall-clock minute of the week, as real minutes since Monday 00:00 on the week the clocks go forward.
 * A Step timed in the lost hour runs at the jump, as the Step runner does; later Sunday Steps run an hour sooner.
 */
function realMinute(wallMinute: number): number {
  return wallMinute < LOST_HOUR_START ? wallMinute : Math.max(LOST_HOUR_START, wallMinute - LOST_HOUR);
}

/**
 * Every ignition/shutdown pair closer than the minimum gap in real time, on the weekly timeline that wraps from Sunday
 * to Monday. Gaps are measured on the week the clocks go forward, where none is longer than on any other week.
 */
function tooClose(dayGroups: DayGroup[]): Problem[] {
  const events: { at: At; minute: number; kind: "on" | "off" }[] = [];
  for (const group of dayGroups) {
    for (const day of group.days) {
      for (const step of group.steps) {
        const kind = "off" in step ? "off" : step.on ? "on" : null;
        if (!kind) continue;
        const [h, m] = step.time.split(":").map(Number);
        events.push({ at: { day, time: step.time }, minute: WEEKDAYS.indexOf(day) * MINUTES_PER_DAY + h * 60 + m, kind });
      }
    }
  }
  events.sort((a, b) => a.minute - b.minute);
  const problems: Problem[] = [];
  for (let i = 0; i < events.length; i++) {
    for (let j = i + 1; j < events.length; j++) {
      const [a, b] = [events[i], events[j]];
      if (a.kind === b.kind) continue;
      const gap = realMinute(b.minute) - realMinute(a.minute);
      if (gap < MIN_ON_OFF_GAP_MINUTES) problems.push({ code: "too_close", first: a.at, second: b.at, minGap: MIN_ON_OFF_GAP_MINUTES });
      else if (MINUTES_PER_SHORT_WEEK - gap < MIN_ON_OFF_GAP_MINUTES) problems.push({ code: "too_close", first: b.at, second: a.at, minGap: MIN_ON_OFF_GAP_MINUTES });
    }
  }
  return problems;
}
