import { describe, expect, it } from "vitest";
import { createCore } from "./core.ts";
import { createFakeCloud } from "../cloud/fake-cloud.ts";
import { createFakeStoveMemory } from "../testing/fake-stove-memory.ts";
import { createFakeClock } from "../testing/fake-clock.ts";
import { createFakeNotifier } from "../testing/fake-notifier.ts";

const MIN = 60_000;

async function setup(stoves = [{ id: "s1", name: "Basement" }]) {
  const clock = createFakeClock(Date.parse("2026-11-27T08:00:00Z"));
  const cloud = createFakeCloud(stoves);
  const notifier = createFakeNotifier();
  const core = createCore({ cloud, clock, notifier, memory: createFakeStoveMemory() });
  await core.start();
  return { clock, cloud, core, notifier };
}

describe("alarm notifications", () => {
  it("notifies once per alarm, not on every read", async () => {
    const { cloud, clock, notifier } = await setup();
    cloud.setState("s1", { statusCode: 10, alarmCode: 4 });
    await clock.advance(5 * MIN);
    await clock.advance(15 * MIN);
    expect(notifier.sent.map((n) => n.kind)).toEqual(["alarm"]);
    expect(notifier.sent[0].body).toMatch(/Basement/);
    expect(notifier.sent[0].tag).toBe("alarm:s1"); // two Stoves' alarms don't replace each other on the phone
  });

  it("notifies again for a new alarm after the Stove left the previous one", async () => {
    const { cloud, clock, notifier } = await setup();
    cloud.setState("s1", { statusCode: 10, alarmCode: 4 });
    await clock.advance(5 * MIN);
    cloud.setState("s1", { statusCode: 0, alarmCode: 0 });
    await clock.advance(5 * MIN);
    cloud.setState("s1", { statusCode: 9, alarmCode: 0 });
    await clock.advance(5 * MIN);
    expect(notifier.sent.map((n) => n.kind)).toEqual(["alarm", "alarm"]);
  });

  it("notifies an alarm already present at start-up", async () => {
    const clock = createFakeClock(0);
    const cloud = createFakeCloud([{ id: "s1", name: "Basement" }]);
    cloud.setState("s1", { statusCode: 10, alarmCode: 4 });
    const notifier = createFakeNotifier();
    await createCore({ cloud, clock, notifier, memory: createFakeStoveMemory() }).start();
    expect(notifier.sent.map((n) => n.kind)).toEqual(["alarm"]);
  });
});

describe("cloud outage notifications", () => {
  it("notifies once when the cloud has been unreachable for more than 20 minutes, suggesting the module's Wi-Fi", async () => {
    const { cloud, clock, notifier } = await setup();
    cloud.setReachable(false);
    await clock.advance(20 * MIN); // failed reads at 5, 10, 15, 20: not more than 20 yet
    expect(notifier.sent).toEqual([]);
    await clock.advance(5 * MIN);
    await clock.advance(30 * MIN);
    expect(notifier.sent.map((n) => n.kind)).toEqual(["cloud_down"]);
    expect(notifier.sent[0].body).toMatch(/Wi-Fi/);
    expect(notifier.sent[0].body).toMatch(/app ufficiale/);
  });

  it("notifies when the cloud is back after an outage it reported", async () => {
    const { cloud, clock, notifier } = await setup();
    cloud.setReachable(false);
    await clock.advance(25 * MIN);
    cloud.setReachable(true);
    await clock.advance(5 * MIN);
    await clock.advance(10 * MIN);
    expect(notifier.sent.map((n) => n.kind)).toEqual(["cloud_down", "cloud_back"]);
  });

  it("stays quiet for a short outage", async () => {
    const { cloud, clock, notifier } = await setup();
    cloud.setReachable(false);
    await clock.advance(15 * MIN);
    cloud.setReachable(true);
    await clock.advance(30 * MIN);
    expect(notifier.sent).toEqual([]);
  });

  it("counts one outage for the account, not one per Stove", async () => {
    const { cloud, clock, notifier } = await setup([
      { id: "s1", name: "Basement" },
      { id: "s2", name: "Cabin" },
    ]);
    cloud.setReachable(false);
    await clock.advance(30 * MIN);
    cloud.setReachable(true);
    await clock.advance(10 * MIN);
    expect(notifier.sent.map((n) => n.kind)).toEqual(["cloud_down", "cloud_back"]);
  });

  it("notifies an outage that starts before the Stoves could be discovered", async () => {
    const clock = createFakeClock(0);
    const cloud = createFakeCloud([{ id: "s1", name: "Basement" }]);
    cloud.setReachable(false);
    const notifier = createFakeNotifier();
    await createCore({ cloud, clock, notifier, memory: createFakeStoveMemory() }).start();
    await clock.advance(25 * MIN);
    expect(notifier.sent.map((n) => n.kind)).toEqual(["cloud_down"]);
    cloud.setReachable(true);
    await clock.advance(5 * MIN);
    expect(notifier.sent.map((n) => n.kind)).toEqual(["cloud_down", "cloud_back"]);
  });
});
