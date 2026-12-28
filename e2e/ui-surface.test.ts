import { expect, type Locator, test } from "@playwright/test";
import {
  ensureDefaultForm,
  getDefaultSpaceId,
  waitForServers,
} from "./lib/client.ts";

async function linkContrastRatios(
  links: Locator,
): Promise<Array<{ label: string; ratio: number }>> {
  return await links.evaluateAll((elements) => {
    const parseColor = (value: string) => {
      const channels = value.match(/[\d.]+/g)?.map(Number);
      if (!channels || channels.length < 3) return null;
      return {
        red: channels[0],
        green: channels[1],
        blue: channels[2],
        alpha: channels[3] ?? 1,
      };
    };
    const luminance = ({ red, green, blue }: {
      red: number;
      green: number;
      blue: number;
    }) => {
      const linear = [red, green, blue].map((channel) => {
        const value = channel / 255;
        return value <= 0.04045
          ? value / 12.92
          : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
    };

    return elements.map((link) => {
      const foreground = parseColor(getComputedStyle(link).color);
      if (!foreground) {
        throw new Error("Navigation link has an unsupported text color");
      }
      const backgrounds: NonNullable<ReturnType<typeof parseColor>>[] = [];
      for (
        let element: Element | null = link;
        element;
        element = element.parentElement
      ) {
        const background = parseColor(
          getComputedStyle(element).backgroundColor,
        );
        if (background && background.alpha > 0) backgrounds.push(background);
      }
      let background: ReturnType<typeof parseColor> = null;
      for (const layer of backgrounds.reverse()) {
        if (!background) {
          if (layer.alpha === 1) background = { ...layer, alpha: 1 };
          continue;
        }
        background = {
          red: layer.red * layer.alpha +
            background.red * (1 - layer.alpha),
          green: layer.green * layer.alpha +
            background.green * (1 - layer.alpha),
          blue: layer.blue * layer.alpha +
            background.blue * (1 - layer.alpha),
          alpha: 1,
        };
      }
      if (!background) {
        throw new Error("Navigation link has no opaque background ancestor");
      }
      const effectiveForeground = {
        red: foreground.red * foreground.alpha +
          background.red * (1 - foreground.alpha),
        green: foreground.green * foreground.alpha +
          background.green * (1 - foreground.alpha),
        blue: foreground.blue * foreground.alpha +
          background.blue * (1 - foreground.alpha),
      };
      const values = [
        luminance(effectiveForeground),
        luminance(background),
      ].sort(
        (left, right) => right - left,
      );
      return {
        label: link.textContent?.trim() || link.getAttribute("aria-label") ||
          "unnamed link",
        ratio: (values[0] + 0.05) / (values[1] + 0.05),
      };
    });
  });
}

test.describe("Fixed surface palette", () => {
  let spaceId = "";

  test.beforeAll(async ({ request }) => {
    await waitForServers(request);
    spaceId = await getDefaultSpaceId(request);
    await ensureDefaultForm(request, spaceId);
  });

  test("REQ-E2E-003: the fixed surface palette follows the light system color mode", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`/spaces/${spaceId}/dashboard`, {
      waitUntil: "networkidle",
    });

    await expect(page.locator("html")).toHaveAttribute(
      "data-color-mode",
      "light",
    );
    await expect(page.getByRole("link", { name: "Home" }).first())
      .toBeVisible();
    await expect(page.getByRole("heading", { name: "Home" }))
      .toBeVisible();
  });

  test("REQ-E2E-003: the fixed surface palette follows the dark system color mode", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(`/spaces/${spaceId}/dashboard`, {
      waitUntil: "networkidle",
    });

    await expect(page.locator("html")).toHaveAttribute(
      "data-color-mode",
      "dark",
    );
    await expect(page.getByRole("link", { name: "Home" }).first())
      .toBeVisible();
    await expect(page.getByRole("heading", { name: "Home" }))
      .toBeVisible();
  });

  test("REQ-E2E-003: Search navigation keeps its destinations in dark mode", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(`/spaces/${spaceId}/search`, {
      waitUntil: "domcontentloaded",
    });

    await expect(page.locator("html")).toHaveAttribute(
      "data-color-mode",
      "dark",
    );
    const navigation = page.getByRole("navigation", {
      name: "Space navigation",
    });
    await expect(navigation).toBeVisible();
    for (
      const [name, destination] of [
        ["Home", "dashboard"],
        ["Assets", "assets"],
        ["Forms", "forms"],
        ["Search", "search"],
        ["History", "history"],
        ["Settings", "settings"],
      ] as const
    ) {
      await expect(navigation.getByRole("link", { name })).toHaveAttribute(
        "href",
        "/spaces/" + spaceId + "/" + destination,
      );
    }
    const contrastRatios = await linkContrastRatios(
      navigation.getByRole("link"),
    );
    expect(contrastRatios.length).toBeGreaterThan(0);
    for (const { label, ratio } of contrastRatios) {
      expect(ratio, label + " foreground contrast in dark Space navigation")
        .toBeGreaterThanOrEqual(4.5);
    }
    const savedQueries = page.getByRole("link", {
      name: "Open saved queries",
    });
    await expect(savedQueries).toHaveAttribute(
      "href",
      "/spaces/" + spaceId + "/sql",
    );
    for (const { label, ratio } of await linkContrastRatios(savedQueries)) {
      expect(ratio, label + " icon contrast in dark Search toolbar")
        .toBeGreaterThanOrEqual(3);
    }
    await expect(page.getByLabel("Search keywords")).toBeVisible();
    await expect(page.getByRole("button", { name: "Search entries" }))
      .toBeVisible();
  });
});
