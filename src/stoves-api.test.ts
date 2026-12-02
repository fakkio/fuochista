import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { openDatabase } from "./db.ts";
import { createUser } from "./auth.ts";
import { createCore } from "./core/core.ts";
import { createFakeCloud } from "./cloud/fake-cloud.ts";
import { createFakeStoveMemory } from "./testing/fake-stove-memory.ts";
import { createFakeClock } from "./testing/fake-clock.ts";

const SECRET = "test-session-secret-at-least-32-chars!";
const T0 = Date.parse("2026-11-27T08:00:00Z");

async function setup() {
  const db = openDatabase(":memory:");
  const cloud = createFakeCloud([{ id: "s1", name: "Basement" }]);
  const clock = createFakeClock(T0);
  const core = createCore({ cloud, clock, memory: createFakeStoveMemory() });
  await core.start();
  const app = createApp({ db, sessionSecret: SECRET, secureCookies: false, core });
  await createUser(db, "anna", "correct horse");
  const res = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "anna", password: "correct horse" }),
  });
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
  return { app, cloud, clock, cookie };
}

type App = Awaited<ReturnType<typeof setup>>["app"];

/** Asks for a fresh reading of a Stove; `body` carries `{ force: true }` for the "refresh" button. */
const refresh = (app: App, cookie: string, stoveId: string, body?: unknown) =>
  app.request(`/api/stoves/${stoveId}/refresh`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

describe("stoves API", () => {
  it("lists the Stoves with their last status", async () => {
    const { app, cookie } = await setup();
    const res = await app.request("/api/stoves", { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      {
        id: "s1",
        name: "Basement",
        // What the PWA offers: the Stove's declared ranges, fan 0 allowed by Fuochista.
        ranges: { power: { min: 1, max: 5 }, fan: { min: 0, max: 6 }, waterTemperature: { min: 55, max: 80 } },
        state: "off",
        power: 3,
        fan: 3,
        waterTemperature: 70,
        measuredWaterTemperature: 40,
        chronoEnabled: false,
        readAt: "2026-11-27T08:00:00.000Z",
        error: null,
        command: null,
      },
    ]);
  });

  it("refreshes a Stove on demand", async () => {
    const { app, cloud, clock, cookie } = await setup();
    await clock.advance(60_000);
    cloud.setState("s1", { statusCode: 4, power: 5 });
    const res = await refresh(app, cookie, "s1");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ state: "on", power: 5, readAt: "2026-11-27T08:01:00.000Z" });
    expect(cloud.reads("s1")).toBe(2);
  });

  it("reuses a fresh reading when the app opens again", async () => {
    const { app, cloud, clock, cookie } = await setup();
    await clock.advance(60_000);
    await refresh(app, cookie, "s1"); // the app opens
    await clock.advance(5_000);
    cloud.setState("s1", { power: 5 });
    expect(await (await refresh(app, cookie, "s1")).json()).toMatchObject({ power: 3, readAt: "2026-11-27T08:01:00.000Z" });
    expect(cloud.reads("s1")).toBe(2); // start-up, then the first opening
  });

  it("reads the Stove on a forced refresh, however fresh the last reading", async () => {
    const { app, cloud, clock, cookie } = await setup();
    await clock.advance(60_000);
    await refresh(app, cookie, "s1"); // the app opens
    await clock.advance(5_000);
    cloud.setState("s1", { power: 5 });
    const res = await refresh(app, cookie, "s1", { force: true }); // "refresh" tapped
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ power: 5, readAt: "2026-11-27T08:01:05.000Z" });
    expect(cloud.reads("s1")).toBe(3); // start-up, the opening, the tap
  });

  it("answers 404 for a forced refresh of an unknown Stove", async () => {
    const { app, cookie } = await setup();
    expect((await refresh(app, cookie, "nope", { force: true })).status).toBe(404);
  });

  it("shows when the Stove's Chrono is on", async () => {
    const { app, cloud, clock, cookie } = await setup();
    await clock.advance(60_000);
    cloud.setState("s1", { chronoEnabled: true });
    const res = await refresh(app, cookie, "s1");
    expect(await res.json()).toMatchObject({ chronoEnabled: true });
  });

  it("refuses a manual command that touches the Chrono", async () => {
    const { app, cloud, cookie } = await setup();
    expect((await post(app, cookie, { chronoEnabled: true })).status).toBe(400);
    expect(cloud.writes("s1")).toEqual([]);
  });

  it("answers 404 for an unknown Stove and 401 without a session", async () => {
    const { app, cookie } = await setup();
    expect((await refresh(app, cookie, "nope")).status).toBe(404);
    expect((await app.request("/api/stoves")).status).toBe(401);
  });

  const post = (app: App, cookie: string, body: unknown) =>
    app.request("/api/stoves/s1/command", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("sends a command and shows it pending, then confirmed after the confirming read", async () => {
    const { app, cloud, clock, cookie } = await setup();
    const res = await post(app, cookie, { fan: 0 });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ changes: { fan: 0 }, status: "pending", issuedAt: "2026-11-27T08:00:00.000Z" });
    expect(cloud.writes("s1")).toEqual([{ fan: 0 }]);
    await clock.advance(30_000);
    const [stove] = await (await app.request("/api/stoves", { headers: { cookie } })).json();
    expect(stove).toMatchObject({ fan: 0, command: { status: "confirmed" } });
  });

  it("refuses an out-of-range command with 400, writing nothing", async () => {
    const { app, cloud, cookie } = await setup();
    const res = await post(app, cookie, { waterTemperature: 90 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid command" });
    expect((await post(app, cookie, "nope")).status).toBe(400);
    expect(cloud.writes("s1")).toEqual([]);
  });

  it("refuses a command a protection blocks with 409 and its reason", async () => {
    const { app, cloud, cookie } = await setup();
    expect((await post(app, cookie, { on: true })).status).toBe(202);
    const res = await post(app, cookie, { on: false });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "command refused", reason: "too_soon", message: expect.stringMatching(/30 minuti/) });
    expect(cloud.writes("s1")).toEqual([{ on: true }]);
  });

  it("answers 404 for a command to an unknown Stove", async () => {
    const { app, cookie } = await setup();
    const res = await app.request("/api/stoves/nope/command", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ power: 2 }),
    });
    expect(res.status).toBe(404);
  });
});
