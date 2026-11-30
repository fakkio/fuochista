import type { Database } from "../db.ts";

/** A device's Web Push subscription, as the browser's PushSubscription.toJSON() gives it. */
export interface PushSubscriptionData {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export function parseSubscription(body: unknown): PushSubscriptionData | null {
  const { endpoint, keys } = (body ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (typeof endpoint !== "string" || !URL.canParse(endpoint) || !endpoint.startsWith("https://")) return null;
  if (typeof keys?.p256dh !== "string" || typeof keys?.auth !== "string" || !keys.p256dh || !keys.auth) return null;
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

type Row = { endpoint: string; p256dh: string; auth: string };

/** Push subscriptions, one per device; a device belongs to the user who subscribed it last. */
export function createSubscriptionStore(db: Database) {
  return {
    save(userId: number, s: PushSubscriptionData) {
      db.prepare(
        `INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth) VALUES (?, ?, ?, ?)
         ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`,
      ).run(s.endpoint, userId, s.keys.p256dh, s.keys.auth);
    },
    remove(userId: number, endpoint: string) {
      db.prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?").run(userId, endpoint);
    },
    /** Drops a device the push service no longer knows, whoever owns it. */
    forget(endpoint: string) {
      db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
    },
    all(): PushSubscriptionData[] {
      return (db.prepare("SELECT endpoint, p256dh, auth FROM push_subscriptions").all() as Row[]).map((r) => ({
        endpoint: r.endpoint,
        keys: { p256dh: r.p256dh, auth: r.auth },
      }));
    },
  };
}
