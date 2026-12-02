import { describe, expect, it } from "vitest";
import { createCore, type StoveMemory } from "./core.ts";
import { createFakeStoveMemory } from "../testing/fake-stove-memory.ts";
import { createFakeCloud, type FakeCloud } from "../cloud/fake-cloud.ts";
import { createFakeClock } from "../testing/fake-clock.ts";
import { createFakeNotifier } from "../testing/fake-notifier.ts";

const MIN = 60_000;

/** A Stove whose Chrono is on, as the household's was before Fuochista. */
function chronoOnCloud() {
  const cloud = createFakeCloud([{ id: "s1", name: "Basement" }]);
  cloud.setState("s1", { chronoEnabled: true });
  return cloud;
}

async function startCore(cloud: FakeCloud, memory: StoveMemory) {
  const clock = createFakeClock(Date.parse("2026-11-27T08:00:00Z"));
  const notifier = createFakeNotifier();
  const core = createCore({ cloud, clock, notifier, memory });
  await core.start();
  return { clock, core, notifier };
}

describe("Stove Chrono", () => {
  it("switches the Chrono off at first start-up and confirms it with a read", async () => {
    const cloud = chronoOnCloud();
    const { core, clock, notifier } = await startCore(cloud, createFakeStoveMemory());
    expect(cloud.writes("s1")).toEqual([{ chronoEnabled: false }]);
    expect(core.stoves()[0].command?.status).toBe("pending");
    await clock.advance(30_000);
    expect(core.stoves()[0].command?.status).toBe("confirmed");
    expect(core.stoves()[0].reading?.chronoEnabled).toBe(false);
    expect(notifier.sent).toEqual([]);
  });

  it("doesn't write the Chrono again after a restart, even when it finds it on", async () => {
    const cloud = chronoOnCloud();
    const memory = createFakeStoveMemory();
    const first = await startCore(cloud, memory);
    await first.clock.advance(30_000);
    first.core.stop();
    cloud.setState("s1", { chronoEnabled: true }); // re-enabled at the panel while the service was down

    const { core } = await startCore(cloud, memory);
    expect(cloud.writes("s1")).toEqual([{ chronoEnabled: false }]);
    expect(core.stoves()[0].reading?.chronoEnabled).toBe(true);
  });

  it("records a Chrono already off at first start-up without writing it", async () => {
    const cloud = createFakeCloud([{ id: "s1", name: "Basement" }]); // Chrono off
    const memory = createFakeStoveMemory();
    (await startCore(cloud, memory)).core.stop();
    cloud.setState("s1", { chronoEnabled: true });
    await startCore(cloud, memory);
    expect(cloud.writes("s1")).toEqual([]);
  });

  it("notifies once when a later read finds the Chrono re-enabled, and never switches it off by itself", async () => {
    const cloud = chronoOnCloud();
    const { clock, notifier } = await startCore(cloud, createFakeStoveMemory());
    await clock.advance(30_000);
    cloud.setState("s1", { chronoEnabled: true });
    await clock.advance(5 * MIN);
    await clock.advance(15 * MIN);
    expect(notifier.sent.map((n) => n.kind)).toEqual(["chrono_enabled"]);
    expect(notifier.sent[0].body).toMatch(/Basement/);
    expect(notifier.sent[0].tag).toBe("chrono:s1");
    expect(cloud.writes("s1")).toEqual([{ chronoEnabled: false }]);
  });

  it("notifies again when the Chrono is re-enabled after being switched off by hand", async () => {
    const cloud = chronoOnCloud();
    const { clock, notifier } = await startCore(cloud, createFakeStoveMemory());
    await clock.advance(30_000);
    cloud.setState("s1", { chronoEnabled: true });
    await clock.advance(5 * MIN);
    cloud.setState("s1", { chronoEnabled: false });
    await clock.advance(5 * MIN);
    cloud.setState("s1", { chronoEnabled: true });
    await clock.advance(5 * MIN);
    expect(notifier.sent.map((n) => n.kind)).toEqual(["chrono_enabled", "chrono_enabled"]);
  });

  it("notifies a Chrono found on at a restart", async () => {
    const cloud = chronoOnCloud();
    const memory = createFakeStoveMemory();
    const first = await startCore(cloud, memory);
    await first.clock.advance(30_000);
    first.core.stop();
    cloud.setState("s1", { chronoEnabled: true });
    const { notifier } = await startCore(cloud, memory);
    expect(notifier.sent.map((n) => n.kind)).toEqual(["chrono_enabled"]);
  });

  it("tries the switch-off once per run when it can't be confirmed, then again after a restart", async () => {
    const cloud = chronoOnCloud();
    cloud.setIgnoreWrites(true);
    const memory = createFakeStoveMemory();
    const first = await startCore(cloud, memory);
    await first.clock.advance(30 * MIN);
    expect(cloud.writes("s1")).toEqual([{ chronoEnabled: false }, { chronoEnabled: false }]); // one retry, like any command
    expect(first.notifier.sent.map((n) => n.kind)).toEqual(["command_unconfirmed"]);
    expect(first.notifier.sent[0].title).toBe("Chrono non spento"); // not mistaken for a command the household sent
    expect(first.notifier.sent[0].body).toMatch(/Basement.*Chrono/);
    first.core.stop();

    cloud.setIgnoreWrites(false);
    const { clock, core } = await startCore(cloud, memory);
    await clock.advance(30_000);
    expect(cloud.writes("s1")).toHaveLength(3);
    expect(core.stoves()[0].reading?.chronoEnabled).toBe(false);
  });

  it("tries the switch-off again when a manual command takes over before it was confirmed", async () => {
    const cloud = chronoOnCloud();
    cloud.setIgnoreWrites(true); // the first switch-off doesn't take
    const { core, clock } = await startCore(cloud, createFakeStoveMemory());
    cloud.setIgnoreWrites(false);
    await core.command("s1", { power: 5 });
    await clock.advance(30_000);
    expect(core.stoves()[0].command).toMatchObject({ changes: { power: 5 }, status: "confirmed" });
    await clock.advance(5 * MIN);
    expect(cloud.writes("s1")).toEqual([{ chronoEnabled: false }, { power: 5 }, { chronoEnabled: false }]);
    await clock.advance(30_000);
    expect(core.stoves()[0].reading?.chronoEnabled).toBe(false);
  });

  it("holds the switch-off while a protection refuses it or a command is being confirmed", async () => {
    const cloud = chronoOnCloud();
    cloud.setState("s1", { statusCode: 10, alarmCode: 4 }); // in alarm only a shutdown is allowed
    const { core, clock } = await startCore(cloud, createFakeStoveMemory());
    expect(cloud.writes("s1")).toEqual([]);

    await core.command("s1", { on: false });
    cloud.setState("s1", { alarmCode: 0 });
    await clock.advance(30_000); // the confirming read finds the Chrono on, but the shutdown still holds the Stove
    expect(core.stoves()[0].command).toMatchObject({ changes: { on: false }, status: "confirmed" });
    expect(cloud.writes("s1")).toEqual([{ on: false }]);

    await clock.advance(2 * MIN); // the next read, the Stove shutting down
    expect(cloud.writes("s1")).toEqual([{ on: false }, { chronoEnabled: false }]);
  });
});
