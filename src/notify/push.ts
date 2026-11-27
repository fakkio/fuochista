import { sendNotification } from "web-push";
import type { Database } from "../db.ts";
import type { Notifier } from "./notifier.ts";
import { createSubscriptionStore, type PushSubscriptionData } from "./subscriptions.ts";

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  /** A mailto: or https: contact the push services can reach. */
  subject: string;
}

/** Delivers one encrypted payload to one device; throws with `statusCode` on a push service error. */
export type PushTransport = (subscription: PushSubscriptionData, payload: string) => Promise<void>;

function webPushTransport(vapid: VapidKeys): PushTransport {
  return async (subscription, payload) => {
    await sendNotification(subscription, payload, {
      vapidDetails: vapid,
      TTL: 24 * 60 * 60,
      urgency: "high",
    });
  };
}

/** The Web Push adapter of the notifier port: every subscribed device of every user. */
export function createPushNotifier({ db, vapid, transport = webPushTransport(vapid) }: { db: Database; vapid: VapidKeys; transport?: PushTransport }): Notifier {
  const subscriptions = createSubscriptionStore(db);
  return {
    async notify({ kind, tag = kind, title, body }) {
      const payload = JSON.stringify({ title, body, tag });
      await Promise.all(
        subscriptions.all().map(async (sub) => {
          try {
            await transport(sub, payload);
          } catch (err) {
            const status = (err as { statusCode?: number }).statusCode;
            if (status === 404 || status === 410) subscriptions.forget(sub.endpoint);
            else console.error(`push to a device failed: ${(err as Error).message}`);
          }
        }),
      );
    },
  };
}
