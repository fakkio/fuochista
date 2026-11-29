import { expect, test } from "@playwright/test";
import { logIn } from "./user.ts";
import { TIME_ZONE } from "../src/core/steps.ts";

// The server runs on the fake cloud with a settable clock (PUT /api/dev/clock) and a 1-second confirmation delay.
const MIN = 60_000;
const romeWall = new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

let stoveId = "";

test.afterEach(async ({ page }) => {
  await page.request.put(`/api/stoves/${stoveId}/active-program`, { data: { programId: null } });
  await page.request.put("/api/dev/fake-cloud", { data: { reset: true } });
});

test("applies the Active Program's Step at its time", async ({ page }) => {
  await logIn(page);
  await expect(page).toHaveURL(/\/$/);
  const status = page.getByRole("region", { name: "Stufa" });
  await expect(status.getByTestId("power")).toHaveText("3");

  // A Step a day from now, in the household's time zone; the service's clock is then brought to just before it.
  const at = Math.ceil((Date.now() + 24 * 60 * MIN) / MIN) * MIN;
  const wall = Object.fromEntries(romeWall.formatToParts(at).map((p) => [p.type, p.value]));
  const step = { time: `${wall.hour}:${wall.minute}`, power: 5, fan: 1 };
  stoveId = (await (await page.request.get("/api/stoves")).json())[0].id;
  const created = await page.request.post(`/api/stoves/${stoveId}/programs`, {
    data: { name: "Step e2e", dayGroups: [{ days: [wall.weekday.toLowerCase()], steps: [step] }] },
  });
  expect(created.status()).toBe(201);
  const activated = await page.request.put(`/api/stoves/${stoveId}/active-program`, { data: { programId: (await created.json()).id } });
  expect(activated.ok()).toBe(true);
  const moved = await page.request.put("/api/dev/clock", { data: { now: new Date(at - 3_000).toISOString() } });
  expect(moved.status()).toBe(204);

  await expect(async () => {
    await page.getByRole("button", { name: "Aggiorna" }).click();
    await expect(status.getByTestId("power")).toHaveText("5", { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await expect(status.getByTestId("fan")).toHaveText("1");
});
