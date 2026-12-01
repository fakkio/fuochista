import { expect, test, type Page } from "@playwright/test";
import { logIn } from "./user.ts";

// The server runs on the fake cloud with a 1-second confirmation delay (playwright.config.ts).
// The fake Stove starts off, power 3, fan 3, water setpoint 70 °C. Tests share it, so they run in order.
test.describe.configure({ mode: "serial" });

async function fakeCloud(page: Page, settings: { ignoreWrites?: boolean; reset?: boolean }) {
  const res = await page.request.put("/api/dev/fake-cloud", { data: settings });
  expect(res.status()).toBe(204);
}

test.afterEach(async ({ page }) => {
  await fakeCloud(page, { reset: true });
});

test("sets power, fan (0 included) and water temperature, pending until confirmed", async ({ page }) => {
  await logIn(page);
  const controls = page.getByRole("region", { name: "Comandi" });
  const status = page.getByRole("region", { name: "Stufa" });
  await expect(status.getByTestId("power")).toHaveText("3");

  await controls.getByLabel("Potenza").selectOption("5");
  await controls.getByLabel("Ventola").selectOption("0");
  await controls.getByLabel("Temperatura acqua").selectOption("75");
  await controls.getByRole("button", { name: "Invia" }).click();

  await expect(controls.getByTestId("command-status")).toHaveText("In attesa di conferma…");
  await expect(controls.getByTestId("command-status")).toHaveText("Confermato");
  await expect(status.getByTestId("power")).toHaveText("5");
  await expect(status.getByTestId("fan")).toHaveText("0");
  await expect(status.getByTestId("water-temperature")).toHaveText("75 °C");
});

test("offers only values inside the Stove's ranges", async ({ page }) => {
  await logIn(page);
  const controls = page.getByRole("region", { name: "Comandi" });
  await expect(controls.getByLabel("Potenza")).toHaveValue("3"); // filled and showing the last read
  const values = (label: string) =>
    controls.getByLabel(label).locator("option").evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
  expect(await values("Potenza")).toEqual(["1", "2", "3", "4", "5"]);
  expect(await values("Ventola")).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
  const water = await values("Temperatura acqua");
  expect([water[0], water.at(-1), water.length]).toEqual(["55", "80", 26]);
});

test("switches the Stove on and off", async ({ page }) => {
  await logIn(page);
  const controls = page.getByRole("region", { name: "Comandi" });
  const status = page.getByRole("region", { name: "Stufa" });

  await controls.getByRole("button", { name: "Accendi" }).click();
  await expect(controls.getByTestId("command-status")).toHaveText("Confermato");
  await expect(status.getByTestId("state")).toHaveText("In accensione");
  await page.waitForTimeout(3_000); // the ignition-shutdown gap, shortened to 3 s on the fake cloud

  await controls.getByRole("button", { name: "Spegni" }).click();
  await expect(controls.getByTestId("command-status")).toHaveText("Confermato");
  await expect(status.getByTestId("state")).toHaveText("In spegnimento");
});

test("shows a command the Stove ignores as failed after its retry", async ({ page }) => {
  await logIn(page);
  await expect(page).toHaveURL(/\/$/);
  await fakeCloud(page, { ignoreWrites: true });
  const controls = page.getByRole("region", { name: "Comandi" });
  await controls.getByLabel("Potenza").selectOption("1");
  await controls.getByRole("button", { name: "Invia" }).click();
  await expect(controls.getByTestId("command-status")).toHaveText("In attesa di conferma…");
  await expect(controls.getByTestId("command-status")).toHaveText("Non confermato: controlla la stufa", { timeout: 10_000 });
});

test("tells why a protection blocks a command", async ({ page }) => {
  await logIn(page);
  const controls = page.getByRole("region", { name: "Comandi" });
  await page.waitForTimeout(3_000); // clear of any switch an earlier test made
  await controls.getByRole("button", { name: "Accendi" }).click();
  await expect(controls.getByTestId("command-status")).toHaveText("Confermato");
  await controls.getByRole("button", { name: "Spegni" }).click();
  await expect(controls.getByTestId("command-status")).toHaveText(/^Comando bloccato: .*dall'accensione/);
});
