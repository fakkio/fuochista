// Web Push opt-in, per device: the subscription is stored for the logged-in user.
const section = document.getElementById("notifications");
const status = section.querySelector('[data-testid="push-status"]');
const toggle = document.getElementById("push-toggle");

const keyRes = "serviceWorker" in navigator && "PushManager" in window ? await fetch("/api/push/key") : null;
if (keyRes?.ok) {
  const { publicKey } = await keyRes.json();
  const registration = await navigator.serviceWorker.ready;
  section.hidden = false;

  const toBytes = (base64url) => {
    const raw = atob(base64url.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  };
  const send = (method, body) =>
    fetch("/api/push/subscriptions", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  async function render() {
    const sub = await registration.pushManager.getSubscription();
    if (Notification.permission === "denied") {
      status.textContent = "Notifiche bloccate: abilitale dalle impostazioni del browser.";
      toggle.hidden = true;
      return;
    }
    status.textContent = sub ? "Notifiche attive su questo dispositivo." : "Ricevi allarmi e avvisi sul telefono.";
    toggle.textContent = sub ? "Disattiva notifiche" : "Attiva notifiche";
    toggle.hidden = false;
    // Keep the server in step with the browser (e.g. after another user logged in on this device).
    if (sub) await send("PUT", sub.toJSON());
  }

  toggle.addEventListener("click", async () => {
    toggle.disabled = true;
    try {
      const sub = await registration.pushManager.getSubscription();
      if (sub) {
        await send("DELETE", { endpoint: sub.endpoint });
        await sub.unsubscribe();
      } else if ((await Notification.requestPermission()) === "granted") {
        const created = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toBytes(publicKey) });
        await send("PUT", created.toJSON());
      }
      await render();
    } catch {
      status.textContent = "Non è stato possibile cambiare le notifiche. Riprova.";
    } finally {
      toggle.disabled = false;
    }
  });

  await render();
}
