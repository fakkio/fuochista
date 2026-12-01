// The Stove the PWA shows: the account's first. A module runs once per page, so every script shares this one lookup.

/** The Stove as the service last read it, or null when the account has none. */
export const currentStove = await fetch("/api/stoves")
  .then((res) => (res.ok ? res.json() : []))
  .then((stoves) => stoves[0] ?? null);

/** The API URL of a path under the current Stove. */
export const stoveUrl = (path) => `/api/stoves/${encodeURIComponent(currentStove.id)}${path}`;
