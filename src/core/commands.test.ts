import { describe, expect, it } from "vitest";
import { createCore, InvalidCommandError } from "./core.ts";
import { createFakeCloud } from "../cloud/fake-cloud.ts";
import { createFakeStoveMemory } from "../testing/fake-stove-memory.ts";
import { createFakeClock } from "../testing/fake-clock.ts";
import { createFakeNotifier } from "../testing/fake-notifier.ts";

const MIN = 60_000;

async function setup() {
  const clock = createFakeClock(Date.parse("2026-11-27T08:00:00Z"));
  const cloud = createFakeCloud([{ id: "s1", name: "Basement" }]);
  const notifier = createFakeNotifier();
  const core = createCore({ cloud, clock, notifier, memory: createFakeStoveMemory() });
  await core.start();
  return { clock, cloud, core, notifier };
}

const commandOf = (core: Awaited<ReturnType<typeof setup>>["core"]) => core.stoves()[0].command;

describe("manual commands", () => {
  it("writes only the fields that change and confirms them with a read about 30 seconds later", async () => {
    const { core, cloud, clock, notifier } = await setup();
    await core.command("s1", { power: 5, fan: 3 }); // fan is already 3
    expect(cloud.writes("s1")).toEqual([{ power: 5 }]);
    expect(commandOf(core)?.status).toBe("pending");
    await clock.advance(30_000);
    expect(commandOf(core)?.status).toBe("confirmed");
    expect(core.stoves()[0].reading?.power).toBe(5);
    expect(notifier.sent).toEqual([]);
  });

  it("confirms at once, writing nothing, a command that changes nothing", async () => {
    const { core, cloud } = await setup();
    await core.command("s1", { power: 3, waterTemperature: 70 });
    expect(cloud.writes("s1")).toEqual([]);
    expect(commandOf(core)?.status).toBe("confirmed");
  });

  it("retries once a write the cloud ignores, then marks it failed and notifies", async () => {
    const { core, cloud, clock, notifier } = await setup();
    cloud.setIgnoreWrites(true);
    await core.command("s1", { fan: 0 });
    await clock.advance(30_000);
    expect(cloud.writes("s1")).toEqual([{ fan: 0 }, { fan: 0 }]);
    expect(commandOf(core)?.status).toBe("pending");
    await clock.advance(30_000);
    expect(commandOf(core)?.status).toBe("failed");
    expect(cloud.writes("s1")).toHaveLength(2);
    expect(notifier.sent.map((n) => n.kind)).toEqual(["command_unconfirmed"]);
  });

  it("confirms a command whose retry succeeds", async () => {
    const { core, cloud, clock, notifier } = await setup();
    cloud.setIgnoreWrites(true);
    await core.command("s1", { waterTemperature: 75, power: 2 });
    cloud.setIgnoreWrites(false);
    await clock.advance(30_000);
    await clock.advance(30_000);
    expect(commandOf(core)?.status).toBe("confirmed");
    expect(core.stoves()[0].reading).toMatchObject({ waterTemperature: 75, power: 2 });
    expect(notifier.sent).toEqual([]);
  });

  it("treats a write that fails at the cloud like an ignored one", async () => {
    const { core, cloud, clock } = await setup();
    cloud.setReachable(false);
    await core.command("s1", { power: 4 });
    cloud.setReachable(true);
    await clock.advance(30_000);
    await clock.advance(30_000);
    expect(commandOf(core)?.status).toBe("confirmed");
  });

  it("confirms a slow ignition once the Stove leaves OFF within 5 minutes, without retrying it", async () => {
    const { core, cloud, clock } = await setup();
    cloud.setIgnoreWrites(true); // the Stove takes its time
    await core.command("s1", { on: true });
    await clock.advance(30_000);
    expect(commandOf(core)?.status).toBe("pending");
    await clock.advance(3 * MIN);
    cloud.setState("s1", { statusCode: 1 });
    await clock.advance(90_000);
    expect(commandOf(core)?.status).toBe("confirmed");
    expect(cloud.writes("s1")).toEqual([{ on: true }]);
  });

  it("fails an ignition when the Stove is still OFF after 5 minutes", async () => {
    const { core, cloud, clock, notifier } = await setup();
    cloud.setIgnoreWrites(true);
    await core.command("s1", { on: true });
    await clock.advance(5 * MIN - 1);
    expect(commandOf(core)?.status).toBe("pending");
    await clock.advance(1);
    expect(commandOf(core)?.status).toBe("failed");
    expect(cloud.writes("s1")).toHaveLength(1);
    expect(notifier.sent.map((n) => n.kind)).toEqual(["command_unconfirmed"]);
  });

  it("confirms a shutdown when the Stove starts shutting down", async () => {
    const { core, cloud, clock } = await setup();
    cloud.setState("s1", { statusCode: 4 });
    await clock.advance(MIN);
    await core.refresh("s1");
    await clock.advance(30 * MIN); // the read revealed an ignition: wait out the gap
    await core.command("s1", { on: false });
    expect(cloud.writes("s1")).toEqual([{ on: false }]);
    await clock.advance(30_000);
    expect(commandOf(core)?.status).toBe("confirmed");
    expect(core.stoves()[0].reading?.state).toBe("shutting_down");
  });

  it("doesn't spend the retry on a confirming read that failed", async () => {
    const { core, cloud, clock } = await setup();
    await core.command("s1", { power: 4 });
    cloud.setReachable(false);
    await clock.advance(30_000);
    expect(cloud.writes("s1")).toHaveLength(1);
    cloud.setReachable(true);
    await clock.advance(30_000);
    expect(commandOf(core)?.status).toBe("confirmed");
    expect(cloud.writes("s1")).toHaveLength(1);
  });

  it("fails a command whose confirming reads keep failing, without writing blind", async () => {
    const { core, cloud, clock, notifier } = await setup();
    await core.command("s1", { power: 4 });
    cloud.setReachable(false);
    await clock.advance(2 * MIN);
    expect(commandOf(core)?.status).toBe("failed");
    expect(cloud.writes("s1")).toHaveLength(1);
    expect(notifier.sent.map((n) => n.kind)).toContain("command_unconfirmed");
  });

  it.each([
    [{ power: 0 }],
    [{ power: 6 }],
    [{ fan: -1 }],
    [{ fan: 7 }],
    [{ waterTemperature: 54 }],
    [{ waterTemperature: 81 }],
    [{ power: 2.5 }],
    [{}],
  ])("refuses out-of-range or empty commands before writing: %o", async (changes) => {
    const { core, cloud } = await setup();
    await expect(core.command("s1", changes)).rejects.toThrow(InvalidCommandError);
    expect(cloud.writes("s1")).toEqual([]);
  });

  it("checks commands against the Stove's own ranges, still allowing fan 0 where the map says min 1", async () => {
    const clock = createFakeClock(Date.parse("2026-11-27T08:00:00Z"));
    const ranges = { power: { min: 1, max: 9 }, fan: { min: 1, max: 3 }, waterTemperature: { min: 40, max: 70 } };
    const cloud = createFakeCloud([{ id: "s1", name: "Basement", ranges }]);
    const core = createCore({ cloud, clock, memory: createFakeStoveMemory() });
    await core.start();
    expect(core.stoves()[0].ranges).toEqual({ ...ranges, fan: { min: 0, max: 3 } });
    await core.command("s1", { power: 8, fan: 0, waterTemperature: 40 });
    await expect(core.command("s1", { waterTemperature: 75 })).rejects.toThrow("waterTemperature must be an integer from 40 to 70");
    await expect(core.command("s1", { fan: 4 })).rejects.toThrow(InvalidCommandError);
    expect(cloud.writes("s1")).toEqual([{ power: 8, fan: 0, waterTemperature: 40 }]);
  });

  it("accepts the range boundaries, fan 0 included", async () => {
    const { core, cloud } = await setup();
    await core.command("s1", { power: 1, fan: 0, waterTemperature: 55 });
    await core.command("s1", { power: 5, fan: 6, waterTemperature: 80 });
    expect(cloud.writes("s1")).toHaveLength(2);
  });
});
