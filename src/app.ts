import { Hono } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { serveStatic } from "@hono/node-server/serve-static";
import { authenticate, endSession, SESSION_TTL_SECONDS, sessionUser, startSession } from "./auth.ts";
import type { Database } from "./db.ts";
import { CommandRefusedError, InvalidCommandError, UnknownStoveError, type CommandView, type Core, type StoveView } from "./core/core.ts";
import { createProgramStore } from "./programs/store.ts";
import { validateProgram, type Problem } from "./programs/validate.ts";
import type { FakeCloud } from "./cloud/fake-cloud.ts";
import type { SettableClock } from "./core/clock.ts";
import { createSubscriptionStore, parseSubscription } from "./notify/subscriptions.ts";

const COOKIE = "fuochista_session";
const PUBLIC_PATHS = new Set([
  "/login",
  "/login.js",
  "/style.css",
  "/manifest.webmanifest",
  "/sw.js",
  "/icon.svg",
  "/icon-192.png",
  "/icon-512.png",
  "/api/login",
]);

const MAX_LOGIN_FAILURES = 10;
const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;

export interface AppOptions {
  db: Database;
  sessionSecret: string;
  secureCookies?: boolean;
  publicDir?: string;
  core?: Core;
  /** Web Push settings; without them the PWA offers no notifications. */
  push?: { publicKey: string };
  /** The in-memory cloud, when running on it: exposes a control route for development and e2e tests. */
  fakeCloud?: FakeCloud;
  /** The core's clock, when running on the fake cloud: exposes a route that moves it. */
  devClock?: SettableClock;
}

const commandJson = (c: CommandView) => ({ changes: c.changes, status: c.status, issuedAt: new Date(c.issuedAt).toISOString() });

/** The API shape of a Stove's status: flat, with ISO times. */
function stoveJson(v: StoveView) {
  const r = v.reading;
  return {
    id: v.id,
    name: v.name,
    ranges: v.ranges,
    state: r?.state ?? null,
    power: r?.power ?? null,
    fan: r?.fan ?? null,
    waterTemperature: r?.waterTemperature ?? null,
    measuredWaterTemperature: r?.measuredWaterTemperature ?? null,
    chronoEnabled: r?.chronoEnabled ?? null,
    readAt: v.readAt === null ? null : new Date(v.readAt).toISOString(),
    error: v.error,
    command: v.command === null ? null : commandJson(v.command),
  };
}

type Env = { Variables: { userId: number; username: string } };

export function createApp({ db, sessionSecret, secureCookies = true, publicDir = "public", core, push, fakeCloud, devClock }: AppOptions) {
  const app = new Hono<Env>();
  // Failed logins per username, in memory: a restart resets them, which is fine at this scale.
  const loginFailures = new Map<string, number[]>();

  app.use("*", async (c, next) => {
    if (PUBLIC_PATHS.has(c.req.path)) return next();
    const token = await getSignedCookie(c, sessionSecret, COOKIE);
    const user = token ? sessionUser(db, token) : null;
    if (!user) {
      return c.req.path.startsWith("/api/") ? c.json({ error: "unauthorized" }, 401) : c.redirect("/login");
    }
    c.set("userId", user.id);
    c.set("username", user.username);
    return next();
  });

  app.post("/api/login", async (c) => {
    const body: unknown = await c.req.json().catch(() => ({}));
    const { username, password } = (body ?? {}) as { username?: unknown; password?: unknown };
    if (typeof username !== "string" || typeof password !== "string") {
      return c.json({ error: "invalid credentials" }, 401);
    }
    const now = Date.now();
    const recent = (loginFailures.get(username) ?? []).filter((t) => now - t < LOGIN_FAILURE_WINDOW_MS);
    if (recent.length >= MAX_LOGIN_FAILURES) return c.json({ error: "too many attempts" }, 429);
    const userId = await authenticate(db, username, password);
    if (userId === null) {
      loginFailures.set(username, [...recent, now]);
      return c.json({ error: "invalid credentials" }, 401);
    }
    loginFailures.delete(username);
    await setSignedCookie(c, COOKIE, startSession(db, userId), sessionSecret, {
      httpOnly: true,
      secure: secureCookies,
      sameSite: "Lax",
      path: "/",
      maxAge: SESSION_TTL_SECONDS,
    });
    return c.json({ username });
  });

  app.post("/api/logout", async (c) => {
    const token = await getSignedCookie(c, sessionSecret, COOKIE);
    if (token) endSession(db, token);
    deleteCookie(c, COOKIE, { path: "/" });
    return c.body(null, 204);
  });

  app.get("/api/me", (c) => c.json({ username: c.get("username") }));

  const subscriptions = createSubscriptionStore(db);

  app.get("/api/push/key", (c) => (push ? c.json({ publicKey: push.publicKey }) : c.json({ error: "push not configured" }, 404)));

  app.put("/api/push/subscriptions", async (c) => {
    const sub = parseSubscription(await c.req.json().catch(() => null));
    if (!sub) return c.json({ error: "invalid subscription" }, 400);
    subscriptions.save(c.get("userId"), sub);
    return c.body(null, 204);
  });

  app.delete("/api/push/subscriptions", async (c) => {
    const { endpoint } = ((await c.req.json().catch(() => null)) ?? {}) as { endpoint?: unknown };
    if (typeof endpoint !== "string") return c.json({ error: "invalid subscription" }, 400);
    subscriptions.remove(c.get("userId"), endpoint);
    return c.body(null, 204);
  });

  if (core) {
    app.get("/api/stoves", (c) => c.json(core.stoves().map(stoveJson)));

    // `{ "force": true }` reads the Stove even when the last reading is fresh ("refresh" tapped); without it
    // (the app opening), a reading younger than 30 s is reused.
    app.post("/api/stoves/:id/refresh", async (c) => {
      const { force } = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
      try {
        return c.json(stoveJson(await core.refresh(c.req.param("id"), { force: force === true })));
      } catch (err) {
        if (err instanceof UnknownStoveError) return c.json({ error: "unknown stove" }, 404);
        throw err;
      }
    });

    const programs = createProgramStore(db);
    const findStove = (id: string) => core.stoves().find((s) => s.id === id);
    const parseProgramId = (raw: string) => (/^\d+$/.test(raw) ? Number(raw) : null);
    // Only reached under the Stove check below, so the Stove is known.
    const rangesOf = (stoveId: string) => findStove(stoveId)!.ranges;
    const readProgram = async (req: Request, stoveId: string) => validateProgram(await req.json().catch(() => null), rangesOf(stoveId));
    const unknownProgram = () => ({ error: "unknown program" });
    const invalidProgram = (problems: Problem[]) => ({ error: "invalid program", problems });

    // Every route under a Stove answers 404 for a Stove the account doesn't have.
    app.use("/api/stoves/:id/*", async (c, next) =>
      findStove(c.req.param("id")) ? next() : c.json({ error: "unknown stove" }, 404),
    );

    app.post("/api/stoves/:id/command", async (c) => {
      const body: unknown = await c.req.json().catch(() => null);
      try {
        return c.json(commandJson(await core.command(c.req.param("id"), body)), 202);
      } catch (err) {
        if (err instanceof InvalidCommandError) return c.json({ error: "invalid command", reason: err.message }, 400);
        if (err instanceof CommandRefusedError) return c.json({ error: "command refused", reason: err.reason, message: err.message }, 409);
        throw err;
      }
    });

    app.get("/api/stoves/:id/programs", (c) => c.json(programs.list(c.req.param("id"))));

    app.post("/api/stoves/:id/programs", async (c) => {
      const result = await readProgram(c.req.raw, c.req.param("id"));
      if (!result.ok) return c.json(invalidProgram(result.problems), 400);
      return c.json(programs.create(c.req.param("id"), result.program), 201);
    });

    app.get("/api/stoves/:id/programs/:programId", (c) => {
      const id = parseProgramId(c.req.param("programId"));
      const program = id === null ? null : programs.get(c.req.param("id"), id);
      return program ? c.json(program) : c.json(unknownProgram(), 404);
    });

    app.put("/api/stoves/:id/programs/:programId", async (c) => {
      const id = parseProgramId(c.req.param("programId"));
      if (id === null) return c.json(unknownProgram(), 404);
      const result = await readProgram(c.req.raw, c.req.param("id"));
      if (!result.ok) return c.json(invalidProgram(result.problems), 400);
      if (!programs.update(c.req.param("id"), id, result.program)) return c.json(unknownProgram(), 404);
      return c.json({ id, ...result.program });
    });

    app.delete("/api/stoves/:id/programs/:programId", (c) => {
      const id = parseProgramId(c.req.param("programId"));
      return id !== null && programs.delete(c.req.param("id"), id) ? c.body(null, 204) : c.json(unknownProgram(), 404);
    });

    app.get("/api/stoves/:id/active-program", (c) => {
      return c.json(programs.activeProgramRef(c.req.param("id")));
    });

    app.put("/api/stoves/:id/active-program", async (c) => {
      const id = c.req.param("id");
      const body: unknown = await c.req.json().catch(() => null);
      const { programId, paused = false } = (body ?? {}) as { programId?: unknown; paused?: unknown };
      if ((programId !== null && !Number.isInteger(programId)) || typeof paused !== "boolean") {
        return c.json({ error: "invalid active program" }, 400);
      }
      const program = programId === null ? null : programs.get(id, programId as number);
      if (programId !== null && !program) return c.json(unknownProgram(), 404);
      // A Program saved under wider ranges is chosen or resumed only once it fits; pausing the current one is always allowed.
      const current = programs.activeProgramRef(id);
      if (program && (!paused || current.programId !== program.id)) {
        const result = validateProgram(program, rangesOf(id));
        if (!result.ok) return c.json(invalidProgram(result.problems), 400);
      }
      programs.setActive(id, { programId: programId as number | null, paused: programId !== null && paused });
      return c.json(programs.activeProgramRef(id));
    });
  }

  if (fakeCloud) {
    // Never mounted against the real cloud: lets e2e tests make the fake Stove ignore commands, switch its Chrono,
    // warm its water, or reset it.
    app.put("/api/dev/fake-cloud", async (c) => {
      const { ignoreWrites = false, reset = false, chronoEnabled, measuredWaterTemperature } = ((await c.req.json().catch(() => null)) ?? {}) as Record<
        string,
        unknown
      >;
      if (
        typeof ignoreWrites !== "boolean" ||
        typeof reset !== "boolean" ||
        (chronoEnabled !== undefined && typeof chronoEnabled !== "boolean") ||
        (measuredWaterTemperature !== undefined && typeof measuredWaterTemperature !== "number")
      ) {
        return c.json({ error: "invalid settings" }, 400);
      }
      fakeCloud.setIgnoreWrites(ignoreWrites);
      for (const s of await fakeCloud.listStoves()) {
        if (reset) fakeCloud.reset(s.id);
        if (chronoEnabled !== undefined) fakeCloud.setState(s.id, { chronoEnabled });
        if (reset || chronoEnabled !== undefined) await core?.refresh(s.id, { force: true });
        // The water warming up is the Stove changing on its own: the service only sees it at its next read.
        if (measuredWaterTemperature !== undefined) fakeCloud.setState(s.id, { measuredWaterTemperature });
      }
      return c.body(null, 204);
    });
  }

  if (devClock) {
    // Never mounted against the real cloud: lets e2e tests bring a Step's time forward.
    app.put("/api/dev/clock", async (c) => {
      const { now } = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
      const ms = typeof now === "string" ? Date.parse(now) : NaN;
      if (Number.isNaN(ms)) return c.json({ error: "invalid time" }, 400);
      devClock.set(ms);
      return c.body(null, 204);
    });
  }

  app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

  app.get("/login", serveStatic({ path: `${publicDir}/login.html` }));
  app.get("/", serveStatic({ path: `${publicDir}/index.html` }));
  app.use("*", serveStatic({ root: publicDir }));

  return app;
}
