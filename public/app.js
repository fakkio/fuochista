const res = await fetch("/api/me");
if (!res.ok) {
  location.assign("/login");
  throw new Error("not logged in");
}
const { username } = await res.json();
document.getElementById("greeting").textContent = username;

document.getElementById("logout").addEventListener("click", async () => {
  await fetch("/api/logout", { method: "POST" });
  location.assign("/login");
});

const STATE_LABELS = {
  off: "Spenta",
  starting: "In accensione",
  on: "Accesa",
  shutting_down: "In spegnimento",
  alarm: "In allarme",
  unknown: "Stato sconosciuto",
};

const section = document.getElementById("stove");
const field = (id) => section.querySelector(`[data-testid="${id}"]`);
const refreshButton = document.getElementById("refresh");
let stoveId = null;

function render(stove) {
  const show = (value, unit = "") => (value === null ? "–" : `${value}${unit}`);
  field("state").textContent = stove.state ? STATE_LABELS[stove.state] : "Non ancora letta";
  field("state").dataset.state = stove.state ?? "";
  field("power").textContent = show(stove.power);
  field("fan").textContent = show(stove.fan);
  field("water-temperature").textContent = show(stove.waterTemperature, " °C");
  field("measured-water-temperature").textContent = show(stove.measuredWaterTemperature, " °C");
  field("read-at").textContent = stove.readAt ? new Date(stove.readAt).toLocaleTimeString("it-IT") : "–";
  const error = field("error");
  error.hidden = !stove.error;
  error.textContent = stove.error ? "Il cloud non risponde: lo stato mostrato potrebbe non essere aggiornato." : "";
  field("chrono").hidden = stove.chronoEnabled !== true;
}

// Opening the app reuses a reading younger than 30 s; tapping "refresh" always reads the Stove.
async function refresh({ force = false } = {}) {
  if (!stoveId) return;
  refreshButton.disabled = true;
  try {
    const res = await fetch(`/api/stoves/${encodeURIComponent(stoveId)}/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ force }),
    });
    if (res.ok) showStove(await res.json());
  } finally {
    refreshButton.disabled = false;
  }
}

refreshButton.addEventListener("click", () => refresh({ force: true }));

// Manual controls. The selects only offer values inside the Stove's ranges, as the service reports them.
const COMMAND_LABELS = {
  pending: "In attesa di conferma…",
  confirmed: "Confermato",
  failed: "Non confermato: controlla la stufa",
};
// Fuochista's own Chrono switch-off is labelled as such, so nobody takes it for a command they sent.
const CHRONO_LABELS = {
  pending: "Spegnimento Chrono in attesa di conferma…",
  confirmed: "Spegnimento Chrono: confermato",
  failed: "Il Chrono non si è spento: spegnilo dall'app ufficiale o dal pannello",
};
const COMMAND_POLL_MS = 2000;
const valuesForm = document.getElementById("values");
const commandStatus = document.querySelector('[data-testid="command-status"]');
const selects = [...valuesForm.querySelectorAll("select")];
// A select the user has touched keeps their choice until it is sent, whatever the next read says.
const touched = new Set();
let pollTimer = null;

for (const select of selects) select.addEventListener("change", () => touched.add(select.name));

function fillSelects(ranges) {
  for (const select of selects) {
    const { min, max } = ranges[select.name];
    const options = [];
    for (let v = min; v <= max; v++) options.push(new Option(`${v}${select.dataset.unit ?? ""}`, String(v)));
    select.replaceChildren(...options);
  }
}

function renderControls(stove) {
  for (const select of selects) {
    if (!touched.has(select.name) && stove[select.name] !== null) select.value = String(stove[select.name]);
  }
  const status = stove.command?.status ?? "";
  commandStatus.dataset.status = status;
  const labels = stove.command?.changes.chronoEnabled === false ? CHRONO_LABELS : COMMAND_LABELS;
  commandStatus.textContent = labels[status] ?? "";
  clearTimeout(pollTimer);
  // While a command waits for its confirming read, follow the service's view (this doesn't read the cloud).
  if (status === "pending") pollTimer = setTimeout(pollStove, COMMAND_POLL_MS);
}

async function pollStove() {
  const res = await fetch("/api/stoves");
  if (!res.ok) return;
  const stove = (await res.json()).find((s) => s.id === stoveId);
  if (stove) showStove(stove);
}

function showStove(stove) {
  render(stove);
  renderControls(stove);
}

async function sendCommand(changes) {
  if (!stoveId) return;
  const res = await fetch(`/api/stoves/${encodeURIComponent(stoveId)}/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(changes),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    commandStatus.dataset.status = "failed";
    // A protection tells why; anything else gets the generic label.
    commandStatus.textContent = res.status === 409 && body.message ? `Comando bloccato: ${body.message}` : "Comando rifiutato";
    return;
  }
  touched.clear();
  await pollStove();
}

document.getElementById("turn-on").addEventListener("click", () => sendCommand({ on: true }));
document.getElementById("turn-off").addEventListener("click", () => sendCommand({ on: false }));
valuesForm.addEventListener("submit", (event) => {
  event.preventDefault();
  sendCommand(Object.fromEntries(selects.map((s) => [s.name, Number(s.value)])));
});

// Show the last known status at once, then read the Stove fresh (the UI shows the first Stove).
const stoves = await (await fetch("/api/stoves")).json();
if (stoves.length > 0) {
  stoveId = stoves[0].id;
  fillSelects(stoves[0].ranges);
  showStove(stoves[0]);
  refresh();
} else {
  field("state").textContent = "Nessuna stufa trovata";
}

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js");
