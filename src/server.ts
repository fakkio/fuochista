import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { loadConfig, loadEnvFile } from "./config.ts";
import { installationId, openDatabase } from "./db.ts";
import { createAguaClient } from "./cloud/agua-client.ts";
import { createFakeCloud } from "./cloud/fake-cloud.ts";
import { createCore } from "./core/core.ts";
import { createSettableClock, systemClock } from "./core/clock.ts";
import { createProgramStore } from "./programs/store.ts";
import { createStoveMemory } from "./stove-memory.ts";
import { silentNotifier } from "./notify/notifier.ts";
import { createPushNotifier } from "./notify/push.ts";

loadEnvFile();

const config = loadConfig();
const db = openDatabase(config.databasePath);
const fakeCloud = config.cloud.kind === "fake" ? createFakeCloud() : undefined;
const cloud =
  config.cloud.kind === "fake"
    ? fakeCloud!
    : createAguaClient({ email: config.cloud.email, password: config.cloud.password, appId: installationId(db) });
const notifier = config.vapid ? createPushNotifier({ db, vapid: config.vapid }) : silentNotifier;
// On the fake cloud the clock can be moved (e2e tests run a Step without waiting for its time); never against a real Stove.
const devClock = fakeCloud ? createSettableClock() : undefined;
const programs = createProgramStore(db);
const core = createCore({
  cloud,
  clock: devClock ?? systemClock,
  notifier,
  programs,
  memory: createStoveMemory(db),
  confirmDelayMs: config.confirmDelayMs,
  minOnOffGapMs: config.minOnOffGapMs,
});
await core.start();
const app = createApp({ db, sessionSecret: config.sessionSecret, secureCookies: config.secureCookies, core, push: config.vapid ?? undefined, fakeCloud, devClock });

serve({ fetch: app.fetch, port: config.port }, ({ port }) => {
  console.log(`fuochista listening on :${port} (${config.cloud.kind} cloud, push ${config.vapid ? "on" : "off"})`);
});
