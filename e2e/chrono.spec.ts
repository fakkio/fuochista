import { expect, test, type Page } from "@playwright/test";
import { logIn } from "./user.ts";

async function fakeCloud(page: Page, settings: { chronoEnabled?: boolean; reset?: boolean }) {
  const res = await page.request.put("/api/dev/fake-cloud", { data: settings });
  expect(res.status()).toBe(204);
}

test.afterEach(async ({ page }) => {
  await fakeCloud(page, { reset: true });
});

test("shows on the status screen when the Stove's Chrono is on", async ({ page }) => {
  await logIn(page);
  await expect(page).toHaveURL(/\/$/);
  const status = page.getByRole("region", { name: "Stufa" });
  await expect(status.getByTestId("state")).toHaveText("Spenta");
  await expect(status.getByTestId("chrono")).toBeHidden();

  await fakeCloud(page, { chronoEnabled: true }); // switched back on from the official app
  await page.reload();
  await expect(status.getByTestId("chrono")).toBeVisible();
  await expect(status.getByTestId("chrono")).toHaveText(/Chrono/);
});
