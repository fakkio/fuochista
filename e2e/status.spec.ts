import { expect, test, type Page } from "@playwright/test";
import { logIn } from "./user.ts";

async function fakeCloud(page: Page, settings: { measuredWaterTemperature?: number; reset?: boolean }) {
  const res = await page.request.put("/api/dev/fake-cloud", { data: settings });
  expect(res.status()).toBe(204);
}

test.afterEach(async ({ page }) => {
  await fakeCloud(page, { reset: true });
});

test("shows the Stove status read from the fake cloud, and refreshes it on demand", async ({ page }) => {
  const openingRead = page.waitForResponse((r) => r.url().endsWith("/refresh") && r.ok());
  await logIn(page);
  await expect(page).toHaveURL(/\/$/);
  await openingRead;

  // The fake cloud's Stove starts off, power 3, fan 3, setpoint 70 °C, water at 40 °C.
  const status = page.getByRole("region", { name: "Stufa" });
  await expect(status.getByTestId("state")).toHaveText("Spenta");
  await expect(status.getByTestId("power")).toHaveText("3");
  await expect(status.getByTestId("fan")).toHaveText("3");
  await expect(status.getByTestId("water-temperature")).toHaveText("70 °C");
  await expect(status.getByTestId("measured-water-temperature")).toHaveText("40 °C");
  await expect(status.getByTestId("read-at")).toHaveText(/\d{2}:\d{2}:\d{2}/);

  // Seconds after the read on opening, "refresh" still reads the Stove.
  await fakeCloud(page, { measuredWaterTemperature: 55 });
  await page.getByRole("button", { name: "Aggiorna" }).click();
  await expect(status.getByTestId("measured-water-temperature")).toHaveText("55 °C");
});
