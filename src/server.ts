import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { loadConfig, loadEnvFile } from "./config.ts";
import { installationId, openDatabase } from "./db.ts";
import { createAguaClient } from "./cloud/agua-client.ts";
import { createFakeCloud } from "./cloud/fake-cloud.ts";
import { createCore } from "./core/core.ts";
import { systemClock } from "./core/clock.ts";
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
const core = createCore({ cloud, clock: systemClock, notifier, confirmDelayMs: config.confirmDelayMs, minOnOffGapMs: config.minOnOffGapMs });
await core.start();
const app = createApp({ db, sessionSecret: config.sessionSecret, secureCookies: config.secureCookies, core, push: config.vapid ?? undefined, fakeCloud });

serve({ fetch: app.fetch, port: config.port }, ({ port }) => {
  console.log(`fuochista listening on :${port} (${config.cloud.kind} cloud, push ${config.vapid ? "on" : "off"})`);
});
