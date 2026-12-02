import type { VapidKeys } from "./notify/push.ts";
import { CONFIRM_DELAY_MS } from "./core/core.ts";
import { MIN_ON_OFF_GAP_MS } from "./core/on-off-gap.ts";

export interface Config {
  port: number;
  databasePath: string;
  sessionSecret: string;
  secureCookies: boolean;
  /** Where Stove status comes from: the Klover cloud, or the in-memory fake (tests, local development). */
  cloud: { kind: "klover"; email: string; password: string } | { kind: "fake" };
  /** Web Push keys; null leaves notifications off. */
  vapid: VapidKeys | null;
  /** How long after a command its confirming read happens; only the e2e run on the fake cloud changes it. */
  confirmDelayMs: number;
  /** The gap between ignition and shutdown; shortened only on the fake cloud, never against a real Stove. */
  minOnOffGapMs: number;
}

/** Loads an optional `.env` file into the environment; without one, the environment alone is used. */
export function loadEnvFile(): void {
  try {
    process.loadEnvFile();
  } catch {
    // No .env file.
  }
}

/** Reads configuration from the environment only (entry points load an optional `.env` first). */
export function loadConfig({ requireSecret = true, requireCloud = true } = {}): Config {
  const sessionSecret = process.env.SESSION_SECRET ?? "";
  if (requireSecret && sessionSecret.length < 32) {
    throw new Error("SESSION_SECRET must be set to at least 32 characters");
  }
  const email = process.env.KLOVER_EMAIL ?? "";
  const password = process.env.KLOVER_PASSWORD ?? "";
  const fake = process.env.FAKE_CLOUD === "true";
  if (requireCloud && !fake && (!email || !password)) {
    throw new Error("KLOVER_EMAIL and KLOVER_PASSWORD must be set (or FAKE_CLOUD=true for development)");
  }
  const vapidPublic = process.env.VAPID_PUBLIC_KEY ?? "";
  const vapidPrivate = process.env.VAPID_PRIVATE_KEY ?? "";
  const vapidSubject = process.env.VAPID_SUBJECT ?? "";
  if ((vapidPublic || vapidPrivate) && !(vapidPublic && vapidPrivate && vapidSubject)) {
    throw new Error("VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT must be set together");
  }
  return {
    port: Number(process.env.PORT ?? 3000),
    databasePath: process.env.DATABASE_PATH ?? "data/fuochista.db",
    sessionSecret,
    secureCookies: process.env.SECURE_COOKIES !== "false",
    cloud: fake ? { kind: "fake" } : { kind: "klover", email, password },
    vapid: vapidPublic ? { publicKey: vapidPublic, privateKey: vapidPrivate, subject: vapidSubject } : null,
    confirmDelayMs: fake && process.env.FAKE_CONFIRM_DELAY_MS ? Number(process.env.FAKE_CONFIRM_DELAY_MS) : CONFIRM_DELAY_MS,
    minOnOffGapMs: fake && process.env.FAKE_MIN_ON_OFF_GAP_MS ? Number(process.env.FAKE_MIN_ON_OFF_GAP_MS) : MIN_ON_OFF_GAP_MS,
  };
}
