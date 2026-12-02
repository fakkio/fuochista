import { describe, expect, it } from "vitest";
import { CommandRefusedError, createCore, type StoveMemory } from "./core.ts";
import { createFakeStoveMemory } from "../testing/fake-stove-memory.ts";
import { createFakeCloud, type FakeCloud } from "../cloud/fake-cloud.ts";
import { createFakeClock, type FakeClock } from "../testing/fake-clock.ts";
import { createFakeNotifier } from "../testing/fake-notifier.ts";
import { openDatabase } from "../db.ts";
import { createStoveMemory } from "../stove-memory.ts";

const MIN = 60_000;

async function setup(stoves = [{ id: "s1", name: "Basement" }]) {
  const clock = createFakeClock(Date.parse("2026-11-27T08:00:00Z"));
  const cloud = createFakeCloud(stoves);
  const notifier = createFakeNotifier();
  const core = createCore({ cloud, clock, notifier, memory: createFakeStoveMemory() });
  await core.start();
  return { clock, cloud, core, notifier };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** Puts the fake Stove in a state and lets the core read it. */
async function stoveIs({ cloud, core }: Setup, statusCode: number, alarmCode = 0) {
  cloud.setState("s1", { statusCode, alarmCode });
  await core.refresh("s1", { force: true });
}

async function refusal(promise: Promise<unknown>) {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CommandRefusedError);
  return (err as CommandRefusedError).reason;
}

describe("30 minutes between ignition and shutdown", () => {
  it("refuses a shutdown 29 minutes after an ignition, accepts it at 30", async () => {
    const s = await setup();
    await s.core.command("s1", { on: true });
    await s.clock.advance(29 * MIN);
    await stoveIs(s, 4);
    expect(await refusal(s.core.command("s1", { on: false }))).toBe("too_soon");
    await s.clock.advance(MIN);
    await s.core.command("s1", { on: false });
    expect(s.cloud.writes("s1")).toEqual([{ on: true }, { on: false }]);
  });

  it("refuses an ignition 29 minutes after a shutdown, accepts it at 30", async () => {
    const s = await setup();
    await stoveIs(s, 4);
    await s.clock.advance(30 * MIN);
    await s.core.command("s1", { on: false });
    await s.clock.advance(29 * MIN);
    await stoveIs(s, 0);
    expect(await refusal(s.core.command("s1", { on: true }))).toBe("too_soon");
    await s.clock.advance(MIN);
    await s.core.command("s1", { on: true });
    expect(s.cloud.writes("s1")).toEqual([{ on: false }, { on: true }]);
  });

  it("counts an ignition from outside Fuochista once a read reveals it", async () => {
    const s = await setup();
    await s.clock.advance(MIN);
    await stoveIs(s, 1); // someone switched it on at the panel
    await s.clock.advance(29 * MIN);
    await stoveIs(s, 4);
    expect(await refusal(s.core.command("s1", { on: false }))).toBe("too_soon");
    await s.clock.advance(MIN);
    await s.core.command("s1", { on: false });
  });

  it("counts a shutdown from outside Fuochista once a read reveals it", async () => {
    const s = await setup();
    await stoveIs(s, 4);
    await s.clock.advance(MIN);
    await stoveIs(s, 6);
    await s.clock.advance(29 * MIN);
    await stoveIs(s, 0);
    expect(await refusal(s.core.command("s1", { on: true }))).toBe("too_soon");
  });

  it("after a restart, counts a Stove found shutting down as just shut down", async () => {
    const clock = createFakeClock(0);
    const cloud = createFakeCloud([{ id: "s1", name: "Basement" }]);
    cloud.setState("s1", { statusCode: 6 });
    const core = createCore({ cloud, clock, memory: createFakeStoveMemory() });
    await core.start();
    await clock.advance(10 * MIN);
    cloud.setState("s1", { statusCode: 0 });
    await core.refresh("s1", { force: true });
    expect(await refusal(core.command("s1", { on: true }))).toBe("too_soon");
    core.stop();
  });

  describe.each([
    ["in memory", createFakeStoveMemory],
    ["in SQLite", () => createStoveMemory(openDatabase(":memory:"))],
  ])("across a restart, remembered %s", (_, createMemory: () => StoveMemory) => {
    /** A core on a shared clock, cloud and memory, as the service is after a restart. */
    async function boot(clock: FakeClock, cloud: FakeCloud, memory: StoveMemory) {
      const core = createCore({ cloud, clock, memory });
      await core.start();
      return core;
    }

    it("refuses an ignition 29 minutes after a shutdown sent before the restart, accepts it at 30", async () => {
      const clock = createFakeClock(Date.parse("2026-11-27T08:00:00Z"));
      const cloud = createFakeCloud([{ id: "s1", name: "Basement" }]);
      const memory = createMemory();
      cloud.setState("s1", { statusCode: 4 });
      const first = await boot(clock, cloud, memory);
      await clock.advance(30 * MIN);
      await first.command("s1", { on: false });
      first.stop();

      cloud.setState("s1", { statusCode: 0 }); // the shutdown finished while the service was down
      await clock.advance(29 * MIN);
      const core = await boot(clock, cloud, memory);
      expect(await refusal(core.command("s1", { on: true }))).toBe("too_soon");
      await clock.advance(MIN);
      await core.command("s1", { on: true });
      expect(cloud.writes("s1")).toEqual([{ on: false }, { on: true }]);
      core.stop();
    });

    it("refuses a shutdown 29 minutes after an ignition sent before the restart, accepts it at 30", async () => {
      const clock = createFakeClock(Date.parse("2026-11-27T08:00:00Z"));
      const cloud = createFakeCloud([{ id: "s1", name: "Basement" }]);
      const memory = createMemory();
      const first = await boot(clock, cloud, memory);
      await first.command("s1", { on: true });
      first.stop();

      cloud.setState("s1", { statusCode: 4 }); // the ignition finished while the service was down
      await clock.advance(29 * MIN);
      const core = await boot(clock, cloud, memory);
      expect(await refusal(core.command("s1", { on: false }))).toBe("too_soon");
      await clock.advance(MIN);
      await core.command("s1", { on: false });
      expect(cloud.writes("s1")).toEqual([{ on: true }, { on: false }]);
      core.stop();
    });

    it("remembers a shutdown from outside Fuochista that a read revealed before the restart", async () => {
      const clock = createFakeClock(Date.parse("2026-11-27T08:00:00Z"));
      const cloud = createFakeCloud([{ id: "s1", name: "Basement" }]);
      const memory = createMemory();
      cloud.setState("s1", { statusCode: 4 });
      const first = await boot(clock, cloud, memory);
      await clock.advance(MIN);
      cloud.setState("s1", { statusCode: 6 }); // switched off at the panel
      await first.refresh("s1", { force: true });
      first.stop();

      cloud.setState("s1", { statusCode: 0 });
      await clock.advance(29 * MIN);
      const core = await boot(clock, cloud, memory);
      expect(await refusal(core.command("s1", { on: true }))).toBe("too_soon");
      core.stop();
    });
  });

  it("keeps confirming the previous command when a new one is refused", async () => {
    const s = await setup();
    await s.core.command("s1", { on: true });
    await refusal(s.core.command("s1", { on: false }));
    expect(s.core.stoves()[0].command).toMatchObject({ changes: { on: true }, status: "pending" });
    await s.clock.advance(30_000);
    expect(s.core.stoves()[0].command?.status).toBe("confirmed");
  });

  it("doesn't limit other values right after an ignition", async () => {
    const s = await setup();
    await s.core.command("s1", { on: true });
    await s.core.command("s1", { power: 5 });
    expect(s.cloud.writes("s1")).toEqual([{ on: true }, { power: 5 }]);
  });
});

describe("ignition only from OFF", () => {
  it.each([
    ["shutting down", 6],
    ["unknown", 42],
  ])("refuses an ignition while the Stove is %s", async (_, code) => {
    const s = await setup();
    await stoveIs(s, code);
    expect(await refusal(s.core.command("s1", { on: true }))).toBe("wrong_state");
    expect(s.cloud.writes("s1")).toEqual([]);
  });

});

describe("alarm", () => {
  it("refuses everything but switching off while the Stove is in alarm", async () => {
    const s = await setup();
    await stoveIs(s, 10, 4);
    expect(await refusal(s.core.command("s1", { power: 2 }))).toBe("alarm");
    expect(await refusal(s.core.command("s1", { on: true }))).toBe("alarm");
    expect(await refusal(s.core.command("s1", { on: false, fan: 0 }))).toBe("alarm");
    await s.core.command("s1", { on: false });
    expect(s.cloud.writes("s1")).toEqual([{ on: false }]);
  });

  it("doesn't retry a command once the confirming read finds the Stove in alarm", async () => {
    const s = await setup();
    await stoveIs(s, 4);
    s.cloud.setIgnoreWrites(true);
    await s.core.command("s1", { power: 2 });
    s.cloud.setState("s1", { statusCode: 10, alarmCode: 4 });
    await s.clock.advance(2 * MIN);
    expect(s.cloud.writes("s1")).toEqual([{ power: 2 }]);
    expect(s.core.stoves()[0].command?.status).toBe("failed");
  });

  it("still retries a shutdown the Stove in alarm ignored", async () => {
    const s = await setup();
    await stoveIs(s, 4);
    await s.clock.advance(30 * MIN);
    await stoveIs(s, 10, 4);
    s.cloud.setIgnoreWrites(true);
    await s.core.command("s1", { on: false });
    await s.clock.advance(MIN);
    expect(s.cloud.writes("s1")).toEqual([{ on: false }, { on: false }]);
  });
});

describe("20 writes per hour", () => {
  it("sends the 20th write in an hour, refuses the 21st and notifies once", async () => {
    const s = await setup();
    for (let i = 0; i < 20; i++) {
      await s.core.command("s1", { fan: i % 2 });
      await s.clock.advance(MIN);
    }
    expect(s.cloud.writes("s1")).toHaveLength(20);
    expect(await refusal(s.core.command("s1", { fan: 5 }))).toBe("rate_limit");
    expect(await refusal(s.core.command("s1", { fan: 4 }))).toBe("rate_limit");
    expect(s.cloud.writes("s1")).toHaveLength(20);
    expect(s.notifier.sent.filter((n) => n.kind === "write_cap")).toHaveLength(1);
  });

  it("accepts writes again once the oldest leave the hour", async () => {
    const s = await setup();
    for (let i = 0; i < 20; i++) await s.core.command("s1", { fan: i % 2 });
    await s.clock.advance(60 * MIN - 1);
    expect(await refusal(s.core.command("s1", { fan: 5 }))).toBe("rate_limit");
    await s.clock.advance(1);
    await s.core.command("s1", { fan: 5 });
    expect(s.cloud.writes("s1")).toHaveLength(21);
  });

  it("counts writes across the account's Stoves", async () => {
    const s = await setup([
      { id: "s1", name: "Basement" },
      { id: "s2", name: "Garage" },
    ]);
    for (let i = 0; i < 20; i++) await s.core.command(i < 10 ? "s1" : "s2", { fan: i % 2 });
    expect(await refusal(s.core.command("s2", { fan: 5 }))).toBe("rate_limit");
  });

  it("doesn't send a confirmation retry beyond the cap", async () => {
    const s = await setup();
    s.cloud.setIgnoreWrites(true);
    for (let i = 0; i < 20; i++) await s.core.command("s1", { fan: i % 2 ? 0 : 6 });
    await s.clock.advance(2 * MIN);
    expect(s.cloud.writes("s1")).toHaveLength(20);
    expect(s.core.stoves()[0].command?.status).toBe("failed");
  });
});
