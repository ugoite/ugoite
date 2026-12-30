import { expect, test } from "@playwright/test";
import { getDefaultSpaceId, waitForServers } from "./lib/client.ts";

test.describe("Account menu keyboard paths", () => {
  let spaceId = "";

  test.beforeAll(async ({ request }) => {
    await waitForServers(request);
    spaceId = await getDefaultSpaceId(request);
  });

  test("opens with Enter and Space and keeps focus in menu navigation", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/spaces/${spaceId}/dashboard`, {
      waitUntil: "domcontentloaded",
    });
    const trigger = page.getByRole("button", { name: "Account" });
    const items = page.getByRole("menuitem");

    for (const key of ["Enter", "Space"]) {
      await trigger.focus();
      await page.keyboard.press(key);
      await expect(items.first()).toBeFocused();
      await page.keyboard.press("ArrowUp");
      await expect(items.last()).toBeFocused();
      await page.keyboard.press("Home");
      await expect(items.first()).toBeFocused();
      await page.keyboard.press("End");
      await expect(items.last()).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      await expect(trigger).toBeFocused();
    }
  });
});
