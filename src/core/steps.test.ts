import { describe, expect, it } from "vitest";
import { createCore } from "./core.ts";
import { createFakeCloud, type FakeStove } from "../cloud/fake-cloud.ts";
import { createFakeStoveMemory } from "../testing/fake-stove-memory.ts";
import { createFakeClock } from "../testing/fake-clock.ts";
import { createFakeNotifier } from "../testing/fake-notifier.ts";
import { createFakePrograms } from "../testing/fake-programs.ts";
import { WEEKDAYS, type Step } from "../programs/validate.ts";

const MIN = 60_000;
const EVERY_DAY = [...WEEKDAYS];

/** Monday 30 November 2026, 07:00 in Rome (UTC+1). */
const MONDAY_7AM = Date.parse("2026-11-30T06:00:00Z");

async function setup({ start = MONDAY_7AM, stoves = [{ id: "s1", name: "Basement" }] as FakeStove[] } = {}) {
  const clock = createFakeClock(start);
  const cloud = createFakeCloud(stoves);
  const notifier = createFakeNotifier();
  const programs = createFakePrograms();
  const core = createCore({ cloud, clock, notifier, programs, memory: createFakeStoveMemory() });
  await core.start();
  return { clock, cloud, notifier, programs, core };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** Makes `steps`, every day of the week, the Active Program of `stoveId`. */
function follow(s: Setup, steps: Step[], stoveId = "s1") {
  s.programs.activate(stoveId, [{ days: EVERY_DAY, steps }]);
}

/** Moves the fake clock to a Rome wall-clock time of Monday 30 November 2026. */
async function until(s: Setup, hhmm: string, seconds = 0) {
  const [h, m] = hhmm.split(":").map(Number);
  const target = Date.parse(`2026-11-30T${String(h - 1).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`) + seconds * 1000;
  await s.clock.advance(target - s.clock.now());
}

describe("Steps at their time", () => {
  it("writes only the fields of a Step that differ from the Stove's state, at the Step's time", async () => {
    const s = await setup();
    follow(s, [{ time: "08:00", power: 5, fan: 3 }]); // fan is already 3
    await until(s, "07:59", 59);
    expect(s.cloud.writes("s1")).toEqual([]);
    await until(s, "08:00");
    expect(s.cloud.writes("s1")).toEqual([{ power: 5 }]);
    await until(s, "08:05");
    expect(s.cloud.writes("s1")).toEqual([{ power: 5 }]);
    expect(s.core.stoves()[0].reading?.power).toBe(5);
  });

  it("sends nothing for a Step that matches the Stove's state", async () => {
    const s = await setup();
    follow(s, [{ time: "08:00", power: 3, fan: 3, waterTemperature: 70 }]);
    await until(s, "08:05");
    expect(s.cloud.writes("s1")).toEqual([]);
  });

  it("keeps the Stove's current values for those an \"on\" Step leaves out", async () => {
    const s = await setup();
    s.cloud.setState("s1", { power: 2, fan: 0 }); // set at the panel
    follow(s, [{ time: "08:00", on: true, waterTemperature: 75 }]);
    await until(s, "08:05");
    expect(s.cloud.writes("s1")).toEqual([{ on: true, waterTemperature: 75 }]);
    expect(s.core.stoves()[0].reading).toMatchObject({ state: "starting", power: 2, fan: 0, waterTemperature: 75 });
  });

  it("switches the Stove off at a \"switch off\" Step", async () => {
    const s = await setup();
    s.cloud.setState("s1", { statusCode: 4 });
    follow(s, [{ time: "08:00", off: true }]);
    await until(s, "08:05");
    expect(s.cloud.writes("s1")).toEqual([{ on: false }]);
  });
});

describe("Steps that can't be applied", () => {
  const skipped = (s: Setup) => s.notifier.sent.filter((n) => n.kind === "skipped_step");

  it("retries a Step while the cloud is down and applies it once the cloud is back", async () => {
    const s = await setup();
    follow(s, [{ time: "08:00", power: 5 }]);
    await until(s, "07:59");
    s.cloud.setReachable(false);
    await until(s, "08:10");
    s.cloud.setReachable(true);
    await until(s, "08:20");
    expect(s.cloud.writes("s1")).toEqual([{ power: 5 }]);
    expect(s.core.stoves()[0].reading?.power).toBe(5);
    expect(skipped(s)).toEqual([]);
  });

  it("gives up on a Step 15 minutes after its time, and notifies it as skipped", async () => {
    const s = await setup();
    follow(s, [{ time: "08:00", power: 5 }]);
    await until(s, "07:59");
    s.cloud.setReachable(false);
    await until(s, "08:14", 59);
    expect(skipped(s)).toEqual([]);
    await until(s, "08:15");
    expect(skipped(s)).toEqual([expect.objectContaining({ body: expect.stringContaining("08:00") })]);
    s.cloud.setReachable(true);
    await until(s, "09:00");
    expect(s.cloud.writes("s1")).toEqual([]);
    expect(skipped(s)).toHaveLength(1);
  });

  it("skips at once, writing nothing, a Step with a value outside the Stove's ranges", async () => {
    const ranges = { power: { min: 1, max: 5 }, fan: { min: 1, max: 6 }, waterTemperature: { min: 55, max: 70 } };
    const s = await setup({ stoves: [{ id: "s1", name: "Basement", ranges }] });
    follow(s, [{ time: "08:00", power: 4, waterTemperature: 75 }]);
    await until(s, "08:00");
    expect(skipped(s)).toEqual([expect.objectContaining({ body: expect.stringContaining("fuori dai limiti") })]);
    await until(s, "08:30");
    expect(s.cloud.writes("s1")).toEqual([]);
    expect(skipped(s)).toHaveLength(1);
  });

  it("skips a Step a protection keeps refusing for 15 minutes", async () => {
    const s = await setup();
    s.cloud.setState("s1", { statusCode: 4 });
    follow(s, [{ time: "08:00", on: true, power: 4 }]);
    await until(s, "07:59");
    s.cloud.setState("s1", { statusCode: 6 }); // switched off at the panel: no ignition for 30 minutes
    await until(s, "08:05");
    s.cloud.setState("s1", { statusCode: 0 });
    await until(s, "08:30");
    expect(s.cloud.writes("s1")).toEqual([]);
    expect(skipped(s)).toHaveLength(1);
  });

  it("retries a \"switch off\" Step past 15 minutes, until it succeeds", async () => {
    const s = await setup();
    follow(s, [{ time: "22:00", off: true }]);
    await until(s, "21:59");
    await s.core.command("s1", { on: true }); // no shutdown before 22:29
    await until(s, "22:28", 59);
    expect(s.cloud.writes("s1")).toEqual([{ on: true }]);
    await until(s, "22:35");
    expect(s.cloud.writes("s1")).toEqual([{ on: true }, { on: false }]);
    expect(s.core.stoves()[0].reading?.state).toBe("shutting_down");
    expect(skipped(s)).toEqual([]);
  });

  it("keeps retrying a \"switch off\" Step through a manual change of values", async () => {
    const s = await setup();
    follow(s, [{ time: "22:00", off: true }]);
    await until(s, "21:59");
    await s.core.command("s1", { on: true });
    await until(s, "22:10");
    await s.core.command("s1", { fan: 1 });
    await until(s, "22:35");
    expect(s.cloud.writes("s1")).toEqual([{ on: true }, { fan: 1 }, { on: false }]);
  });

  it("keeps retrying a \"switch off\" Step through a later Step that doesn't switch on, skipping that one", async () => {
    const s = await setup();
    follow(s, [
      { time: "22:00", off: true },
      { time: "22:10", fan: 1 },
    ]);
    await until(s, "21:59");
    await s.core.command("s1", { on: true });
    await until(s, "22:35");
    expect(s.cloud.writes("s1")).toEqual([{ on: true }, { on: false }]);
    expect(skipped(s)).toEqual([expect.objectContaining({ body: expect.stringContaining("22:10") })]);
  });
});

describe("restarts, activation and pause", () => {
  it("doesn't replay, after a restart, a Step whose time has passed", async () => {
    const s = await setup({ start: Date.parse("2026-11-30T07:00:30Z") }); // 08:00:30 in Rome
    follow(s, [
      { time: "08:00", power: 5 },
      { time: "09:00", fan: 1 },
    ]);
    await until(s, "08:59");
    expect(s.cloud.writes("s1")).toEqual([]);
    await until(s, "09:05");
    expect(s.cloud.writes("s1")).toEqual([{ fan: 1 }]);
  });

  it("starts a Program activated between Steps at its next Step", async () => {
    const s = await setup();
    await until(s, "08:30");
    follow(s, [
      { time: "08:00", power: 5 },
      { time: "09:00", fan: 1 },
    ]);
    await until(s, "08:59");
    expect(s.cloud.writes("s1")).toEqual([]);
    await until(s, "09:05");
    expect(s.cloud.writes("s1")).toEqual([{ fan: 1 }]);
  });

  it("sends nothing while paused, and resumes at the next Step", async () => {
    const s = await setup();
    s.programs.activate("s1", [{ days: EVERY_DAY, steps: [{ time: "08:00", power: 5 }, { time: "09:00", fan: 1 }] }], { paused: true });
    await until(s, "08:10");
    s.programs.setPaused("s1", false);
    await until(s, "08:59");
    expect(s.cloud.writes("s1")).toEqual([]);
    await until(s, "09:05");
    expect(s.cloud.writes("s1")).toEqual([{ fan: 1 }]);
  });

  it("stops retrying a Step once its Program is paused", async () => {
    const s = await setup();
    follow(s, [{ time: "08:00", power: 5 }]);
    await until(s, "07:59");
    s.cloud.setReachable(false);
    await until(s, "08:05");
    s.programs.setPaused("s1", true);
    s.cloud.setReachable(true);
    await until(s, "08:30");
    expect(s.cloud.writes("s1")).toEqual([]);
  });

  it("lets a manual command take over from a Step being retried", async () => {
    const s = await setup();
    s.cloud.setState("s1", { statusCode: 10, alarmCode: 4 });
    follow(s, [{ time: "08:00", power: 5 }]);
    await until(s, "08:03"); // the Step is refused: the Stove is in alarm
    await s.core.command("s1", { on: false });
    s.cloud.setState("s1", { statusCode: 0, alarmCode: 0 });
    await until(s, "08:30");
    expect(s.cloud.writes("s1")).toEqual([{ on: false }]);
  });

  it("gives up a Step still being retried when the next one comes, as skipped", async () => {
    const s = await setup();
    follow(s, [
      { time: "08:00", power: 5 },
      { time: "08:05", fan: 1 },
    ]);
    await until(s, "07:59");
    s.cloud.setReachable(false);
    await until(s, "08:05");
    s.cloud.setReachable(true);
    await until(s, "08:30");
    expect(s.cloud.writes("s1")).toEqual([{ fan: 1 }]);
    expect(s.notifier.sent.filter((n) => n.kind === "skipped_step")).toEqual([expect.objectContaining({ body: expect.stringContaining("08:00") })]);
  });
});

describe("daylight saving", () => {
  const at = (s: Setup, iso: string) => s.clock.advance(Date.parse(iso) - s.clock.now());
  const sundaySteps = (s: Setup) => s.programs.activate("s1", [{ days: ["sun"], steps: [{ time: "02:30", power: 5 }] }]);

  it("runs once, at 03:00, a Step in the hour skipped when clocks go forward", async () => {
    const s = await setup({ start: Date.parse("2027-03-27T22:00:00Z") }); // Saturday 23:00 in Rome
    sundaySteps(s);
    await at(s, "2027-03-28T00:59:59Z"); // 01:59:59, then clocks jump to 03:00
    expect(s.cloud.writes("s1")).toEqual([]);
    await at(s, "2027-03-28T01:00:00Z");
    expect(s.cloud.writes("s1")).toEqual([{ power: 5 }]);
    await at(s, "2027-03-28T01:10:00Z");
    s.cloud.setState("s1", { power: 3 }); // a second run would write it again
    await at(s, "2027-03-28T22:00:00Z");
    expect(s.cloud.writes("s1")).toEqual([{ power: 5 }]);
  });

  it("runs once, the first time through, a Step in the hour repeated when clocks go back", async () => {
    const s = await setup({ start: Date.parse("2026-10-24T22:00:00Z") }); // Sunday 00:00 in Rome
    sundaySteps(s);
    await at(s, "2026-10-25T00:29:59Z");
    expect(s.cloud.writes("s1")).toEqual([]);
    await at(s, "2026-10-25T00:30:00Z"); // 02:30 summer time
    expect(s.cloud.writes("s1")).toEqual([{ power: 5 }]);
    await at(s, "2026-10-25T00:40:00Z");
    s.cloud.setState("s1", { power: 3 }); // a second run would write it again
    await at(s, "2026-10-25T03:00:00Z"); // past 02:30 winter time
    expect(s.cloud.writes("s1")).toEqual([{ power: 5 }]);
  });
});

describe("two Stoves", () => {
  it("follows each Stove's own Active Program", async () => {
    const s = await setup({
      stoves: [
        { id: "s1", name: "Basement" },
        { id: "s2", name: "Cabin" },
      ],
    });
    follow(s, [{ time: "08:00", power: 5 }], "s1");
    follow(s, [{ time: "09:00", fan: 0 }], "s2");
    await until(s, "08:05");
    expect([s.cloud.writes("s1"), s.cloud.writes("s2")]).toEqual([[{ power: 5 }], []]);
    await until(s, "09:05");
    expect([s.cloud.writes("s1"), s.cloud.writes("s2")]).toEqual([[{ power: 5 }], [{ fan: 0 }]]);
  });
});

describe("manual changes between Steps", () => {
  it("keeps a manual change until the next Step, which writes only its own fields", async () => {
    const s = await setup();
    follow(s, [
      { time: "08:00", power: 4 },
      { time: "09:00", fan: 1 },
    ]);
    await until(s, "08:30");
    await s.core.command("s1", { power: 1 });
    await until(s, "08:59", 59);
    expect(s.cloud.writes("s1")).toEqual([{ power: 4 }, { power: 1 }]);
    await until(s, "09:05");
    expect(s.cloud.writes("s1")).toEqual([{ power: 4 }, { power: 1 }, { fan: 1 }]);
    expect(s.core.stoves()[0].reading).toMatchObject({ power: 1, fan: 1 });
  });

  it("applies the next Step as written over a change made at the panel since the last read", async () => {
    const s = await setup();
    follow(s, [
      { time: "08:00", power: 4 },
      { time: "09:00", power: 4 },
    ]);
    await until(s, "08:58");
    s.cloud.setState("s1", { power: 1 }); // the 2-minute-old reading still says 4
    await until(s, "09:05");
    expect(s.cloud.writes("s1")).toEqual([{ power: 4 }, { power: 4 }]);
    expect(s.core.stoves()[0].reading?.power).toBe(4);
  });

  it("reads the Stove again before a Step even when the last reading is only seconds old", async () => {
    const s = await setup();
    follow(s, [
      { time: "08:00", power: 4 },
      { time: "09:00", power: 4 },
    ]);
    await until(s, "08:59", 40);
    await s.core.refresh("s1", { force: true });
    await until(s, "08:59", 50);
    s.cloud.setState("s1", { power: 1 });
    await until(s, "09:05");
    expect(s.cloud.writes("s1")).toEqual([{ power: 4 }, { power: 4 }]);
  });
});
