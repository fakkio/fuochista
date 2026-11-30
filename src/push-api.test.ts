import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { openDatabase } from "./db.ts";
import { createUser } from "./auth.ts";
import { createPushNotifier, type PushTransport } from "./notify/push.ts";

const SECRET = "test-session-secret-at-least-32-chars!";
const VAPID = { publicKey: "BPublicKey", privateKey: "private", subject: "mailto:admin@example.invalid" };

async function setup() {
  const db = openDatabase(":memory:");
  const delivered: { endpoint: string; payload: unknown }[] = [];
  const gone = new Set<string>();
  const transport: PushTransport = async (sub, payload) => {
    if (gone.has(sub.endpoint)) throw Object.assign(new Error("gone"), { statusCode: 410 });
    delivered.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
  };
  const notifier = createPushNotifier({ db, vapid: VAPID, transport });
  const app = createApp({ db, sessionSecret: SECRET, secureCookies: false, push: { publicKey: VAPID.publicKey } });
  const login = async (username: string) => {
    await createUser(db, username, "correct horse");
    const res = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: "correct horse" }),
    });
    return (res.headers.get("set-cookie") ?? "").split(";")[0];
  };
  const subscribe = (cookie: string, endpoint: string) =>
    app.request("/api/push/subscriptions", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ endpoint, keys: { p256dh: "p256dh-key", auth: "auth-key" } }),
    });
  return { app, notifier, delivered, gone, login, subscribe };
}

const alarm = { kind: "alarm", title: "Stufa in allarme", body: "Basement: allarme" } as const;

describe("push API", () => {
  it("gives the VAPID public key to logged-in users only", async () => {
    const { app, login } = await setup();
    expect((await app.request("/api/push/key")).status).toBe(401);
    const cookie = await login("anna");
    expect(await (await app.request("/api/push/key", { headers: { cookie } })).json()).toEqual({ publicKey: "BPublicKey" });
  });

  it("notifies every subscribed device of every user", async () => {
    const { notifier, delivered, login, subscribe } = await setup();
    const anna = await login("anna");
    const marco = await login("marco");
    expect((await subscribe(anna, "https://push.example/anna-phone")).status).toBe(204);
    await subscribe(anna, "https://push.example/anna-tablet");
    await subscribe(marco, "https://push.example/marco-phone");
    await subscribe(marco, "https://push.example/marco-phone"); // subscribing again keeps one entry
    await notifier.notify(alarm);
    expect(delivered.map((d) => d.endpoint).sort()).toEqual([
      "https://push.example/anna-phone",
      "https://push.example/anna-tablet",
      "https://push.example/marco-phone",
    ]);
    expect(delivered[0].payload).toEqual({ title: "Stufa in allarme", body: "Basement: allarme", tag: "alarm" });
  });

  it("stops notifying a device that unsubscribed", async () => {
    const { app, notifier, delivered, login, subscribe } = await setup();
    const anna = await login("anna");
    await subscribe(anna, "https://push.example/anna-phone");
    const res = await app.request("/api/push/subscriptions", {
      method: "DELETE",
      headers: { cookie: anna, "content-type": "application/json" },
      body: JSON.stringify({ endpoint: "https://push.example/anna-phone" }),
    });
    expect(res.status).toBe(204);
    await notifier.notify(alarm);
    expect(delivered).toEqual([]);
  });

  it("forgets a device the push service reports as gone, and still reaches the others", async () => {
    const { notifier, delivered, gone, login, subscribe } = await setup();
    const anna = await login("anna");
    await subscribe(anna, "https://push.example/old");
    await subscribe(anna, "https://push.example/new");
    gone.add("https://push.example/old");
    await notifier.notify(alarm);
    gone.delete("https://push.example/old");
    await notifier.notify(alarm);
    expect(delivered.map((d) => d.endpoint)).toEqual(["https://push.example/new", "https://push.example/new"]);
  });

  it("rejects a malformed subscription", async () => {
    const { app, login } = await setup();
    const cookie = await login("anna");
    const res = await app.request("/api/push/subscriptions", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ endpoint: "not a url" }),
    });
    expect(res.status).toBe(400);
  });

  it("answers 404 for the key when push isn't configured", async () => {
    const db = openDatabase(":memory:");
    const app = createApp({ db, sessionSecret: SECRET, secureCookies: false });
    await createUser(db, "anna", "correct horse");
    const login = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "anna", password: "correct horse" }),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
    expect((await app.request("/api/push/key", { headers: { cookie } })).status).toBe(404);
  });
});
