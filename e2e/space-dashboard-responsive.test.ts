import { expect, type Page, test } from "@playwright/test";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  ensureDefaultForm,
  getBackendUrl,
  waitForServers,
} from "./lib/client.ts";

const screenshotDir = path.resolve(
  process.cwd(),
  "../target/ui-screenshots/space-dashboard",
);
const spaceName = "Field Work for Community Archive";
const viewports = [
  { width: 1280, height: 900, artwork: 288 },
  { width: 900, height: 900, artwork: 208 },
  { width: 899, height: 900, artwork: 0 },
  { width: 390, height: 844, artwork: 0 },
  { width: 360, height: 800, artwork: 0 },
  { width: 320, height: 740, artwork: 0 },
] as const;

async function expectActionGeometry(
  page: Page,
  width: number,
  firstForm: boolean,
): Promise<void> {
  const metrics = await page.evaluate(() => {
    const actions = document.querySelector<HTMLElement>(
      ".dashboardHeroActions",
    );
    const primary = actions?.querySelector<HTMLElement>(
      ".dashboardHeroAction:first-child",
    );
    const tools = actions?.querySelector<HTMLElement>(".dashboardToolsAction");
    const primaryLabel = primary?.querySelector<HTMLElement>(
      ".dashboardHeroActionLabel",
    );
    const toolsLabel = tools?.querySelector<HTMLElement>(
      ".dashboardToolsLabel",
    );
    if (!actions || !primary || !tools || !primaryLabel || !toolsLabel) {
      throw new Error("Dashboard action geometry is missing");
    }
    const actionsBox = actions.getBoundingClientRect();
    const primaryBox = primary.getBoundingClientRect();
    const toolsBox = tools.getBoundingClientRect();
    const primaryLabelBox = primaryLabel.getBoundingClientRect();
    const toolsLabelStyle = getComputedStyle(toolsLabel);
    const toolsLabelBox = toolsLabel.getBoundingClientRect();
    return {
      actionsClientWidth: actions.clientWidth,
      actionsScrollWidth: actions.scrollWidth,
      actionsLeft: actionsBox.left,
      actionsRight: actionsBox.right,
      primaryLeft: primaryBox.left,
      primaryRight: primaryBox.right,
      primaryTop: primaryBox.top,
      primaryWidth: primaryBox.width,
      primaryHeight: primaryBox.height,
      primaryLabelHeight: primaryLabelBox.height,
      toolsLeft: toolsBox.left,
      toolsRight: toolsBox.right,
      toolsTop: toolsBox.top,
      toolsWidth: toolsBox.width,
      toolsHeight: toolsBox.height,
      toolsLabelVisible: toolsLabelStyle.display !== "none",
      toolsLabelHeight: toolsLabelBox.height,
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth,
    };
  });

  expect(metrics.documentWidth, `${width}px document overflow`)
    .toBeLessThanOrEqual(metrics.viewportWidth + 1);
  expect(metrics.actionsScrollWidth, `${width}px action row overflow`)
    .toBeLessThanOrEqual(metrics.actionsClientWidth + 1);
  expect(metrics.primaryTop, `${width}px action alignment`)
    .toBeCloseTo(metrics.toolsTop, 0);
  expect(metrics.primaryHeight, `${width}px primary target`)
    .toBeGreaterThanOrEqual(48);
  expect(metrics.toolsHeight, `${width}px Tools target`).toBeGreaterThanOrEqual(
    48,
  );
  expect(metrics.primaryLeft, `${width}px primary left inset`)
    .toBeGreaterThanOrEqual(metrics.actionsLeft);
  expect(metrics.primaryRight, `${width}px primary right edge`)
    .toBeLessThanOrEqual(metrics.actionsRight + 1);
  expect(metrics.toolsRight, `${width}px Tools right edge`)
    .toBeLessThanOrEqual(metrics.actionsRight + 1);
  expect(metrics.primaryLabelHeight, `${width}px primary label does not wrap`)
    .toBeLessThanOrEqual(20);

  if (firstForm && width === 320) {
    expect(metrics.toolsWidth, "320px first-Form Tools icon width")
      .toBeCloseTo(48, 0);
    expect(metrics.toolsLabelVisible).toBe(false);
  } else {
    expect(metrics.toolsLabelVisible).toBe(true);
    expect(metrics.toolsLabelHeight, `${width}px Tools label does not wrap`)
      .toBeLessThanOrEqual(20);
  }
}

test.describe("Space dashboard expressive responsive geometry @screenshot", () => {
  let spaceId = "";
  const entryIds: string[] = [];

  test.beforeAll(async ({ request }) => {
    await waitForServers(request);
    const slug = `dashboard-expressive-${Date.now()}`;
    const createSpace = await request.post(getBackendUrl("/spaces"), {
      data: { slug, name: spaceName },
    });
    expect([200, 201]).toContain(createSpace.status());
    const createdSpace = await createSpace.json() as { space_uid: string };
    spaceId = createdSpace.space_uid;
    await ensureDefaultForm(request, spaceId);

    for (
      const preview of [
        "Duplicate preview",
        "Recent field note",
        "Duplicate preview",
        "Community archive planning",
        "Workspace update",
      ]
    ) {
      const entryResponse = await request.post(
        getBackendUrl(`/spaces/${spaceId}/entries`),
        { data: { form: "Entry", fields: { Body: preview } } },
      );
      expect(entryResponse.status()).toBe(201);
      const entry = await entryResponse.json() as { id: string };
      entryIds.push(entry.id);
    }

    await fs.mkdir(screenshotDir, { recursive: true });
  });

  test.afterAll(async ({ request }) => {
    for (const entryId of entryIds) {
      await request.delete(
        getBackendUrl(`/spaces/${spaceId}/entries/${entryId}`),
      );
    }
  });

  test("keeps the Space hero, actions, and Recent list aligned across widths", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/spaces/${spaceId}/dashboard`, {
      waitUntil: "domcontentloaded",
    });

    await expect(page.getByRole("heading", { name: "Home", level: 1 }))
      .toBeVisible();
    await expect(page.getByRole("heading", { name: spaceName, level: 2 }))
      .toBeVisible();
    await expect(page.getByRole("heading", { name: "Recent", level: 2 }))
      .toBeVisible();
    await expect(page.locator(".dashboardRecentList li")).toHaveCount(5);
    await expect(
      page.locator(".dashboardRecentTitle").filter({
        hasText: "Duplicate preview",
      }),
    ).toHaveCount(2);
    const recentTypography = await page.locator(".dashboardRecentLink")
      .first().evaluate((link) => {
        const title = link.querySelector<HTMLElement>(".dashboardRecentTitle");
        const meta = link.querySelector<HTMLElement>(".dashboardRecentMeta");
        if (!title || !meta) throw new Error("Recent typography is missing");
        return {
          titleSize: getComputedStyle(title).fontSize,
          titleLineHeight: getComputedStyle(title).lineHeight,
          metaSize: getComputedStyle(meta).fontSize,
          metaLineHeight: getComputedStyle(meta).lineHeight,
        };
      });
    expect(recentTypography).toEqual({
      titleSize: "16px",
      titleLineHeight: "24px",
      metaSize: "14px",
      metaLineHeight: "20px",
    });

    for (const viewport of viewports) {
      await page.setViewportSize(viewport);
      const artwork = page.locator(".dashboardHero .publicBrandArt");
      if (viewport.artwork) {
        await expect(artwork).toBeVisible();
        const artworkBox = await artwork.boundingBox();
        const markBox = await page.locator(".dashboardHero .publicBrandMark")
          .boundingBox();
        expect(artworkBox?.width, `${viewport.width}px artwork width`)
          .toBeCloseTo(viewport.artwork, 0);
        expect(artworkBox?.height, `${viewport.width}px artwork height`)
          .toBeCloseTo(viewport.artwork === 288 ? 132 : 95, 0);
        expect(markBox?.width, `${viewport.width}px mark width`)
          .toBeCloseTo(viewport.artwork === 288 ? 56 : 40, 0);
        expect(markBox?.height, `${viewport.width}px mark height`)
          .toBeCloseTo(viewport.artwork === 288 ? 80 : 58, 0);
        const heroColumns = await page.locator(".dashboardHero").evaluate(
          (element) =>
            getComputedStyle(element).gridTemplateColumns.split(" ")
              .length,
        );
        expect(heroColumns, `${viewport.width}px hero columns`).toBe(2);
        const heroAlignment = await page.evaluate(() => {
          const content = document.querySelector<HTMLElement>(
            ".dashboardHeroContent",
          )!;
          const art = document.querySelector<HTMLElement>(
            ".dashboardHero .publicBrandArt",
          )!;
          return {
            contentRight: content.getBoundingClientRect().right,
            artworkLeft: art.getBoundingClientRect().left,
          };
        });
        expect(heroAlignment.contentRight, `${viewport.width}px hero tracks`)
          .toBeLessThanOrEqual(heroAlignment.artworkLeft);
      } else {
        await expect(artwork).toBeHidden();
        const heroColumns = await page.locator(".dashboardHero").evaluate(
          (element) =>
            getComputedStyle(element).gridTemplateColumns.split(" ")
              .length,
        );
        expect(heroColumns, `${viewport.width}px hero columns`).toBe(1);
      }

      if (viewport.width < 600) {
        const nameGeometry = await page.locator(".dashboardHeroName")
          .evaluate((element) => {
            const name = element as HTMLElement;
            const box = name.getBoundingClientRect();
            const actions = document.querySelector<HTMLElement>(
              ".dashboardHeroActions",
            )?.getBoundingClientRect();
            return {
              text: name.textContent?.trim(),
              height: box.height,
              clientWidth: name.clientWidth,
              scrollWidth: name.scrollWidth,
              bottom: box.bottom,
              actionsTop: actions?.top ?? 0,
            };
          });
        expect(nameGeometry.text, `${viewport.width}px full Space name`)
          .toBe(spaceName);
        expect(nameGeometry.scrollWidth, `${viewport.width}px name overflow`)
          .toBeLessThanOrEqual(nameGeometry.clientWidth);
        expect(
          nameGeometry.height,
          `${viewport.width}px Space name wraps without clipping`,
        ).toBeLessThanOrEqual(viewport.width === 320 ? 108 : 72);
        expect(
          nameGeometry.actionsTop,
          `${viewport.width}px actions follow the Space name`,
        ).toBeGreaterThanOrEqual(nameGeometry.bottom);
      }

      const recentRows = await page.locator(".dashboardRecentLink")
        .evaluateAll((links) =>
          links.map((link) => {
            const linkBox = link.getBoundingClientRect();
            const listBox = link.parentElement?.parentElement
              ?.getBoundingClientRect();
            return {
              rowHeight: linkBox.height,
              rowWidth: linkBox.width,
              listWidth: listBox?.width ?? 0,
            };
          })
        );
      for (const row of recentRows) {
        expect(row.rowHeight, `${viewport.width}px recent row height`)
          .toBeGreaterThanOrEqual(72);
        expect(row.rowWidth, `${viewport.width}px recent row width`)
          .toBeCloseTo(row.listWidth, 0);
      }

      await expect(page.getByRole("button", { name: "Entry", exact: true }))
        .toBeVisible();
      await expect(page.locator(".dashboardToolsAction")).toBeVisible();
      await expectActionGeometry(page, viewport.width, false);

      if (viewport.width === 1280) {
        await page.evaluate(() => {
          document.documentElement.dataset.colorMode = "light";
        });
        await page.screenshot({
          path: path.join(screenshotDir, "dashboard-entry-1280-light.png"),
        });
        await page.evaluate(() => {
          document.documentElement.dataset.colorMode = "dark";
        });
        await page.screenshot({
          path: path.join(screenshotDir, "dashboard-entry-1280-dark.png"),
        });
        await page.evaluate(() => {
          document.documentElement.dataset.colorMode = "light";
        });
      } else {
        await page.screenshot({
          path: path.join(
            screenshotDir,
            `dashboard-entry-${viewport.width}.png`,
          ),
        });
      }
    }

    await page.emulateMedia({ reducedMotion: "reduce" });
    const reducedMotionDuration = await page.locator(".dashboardRecentLink")
      .first()
      .evaluate((element) => getComputedStyle(element).transitionDuration);
    const transitionParts = reducedMotionDuration.match(/^([\d.eE+-]+)(ms|s)$/);
    expect(transitionParts).not.toBeNull();
    const transitionMs = Number(transitionParts![1]) *
      (transitionParts![2] === "s" ? 1000 : 1);
    expect(transitionMs).toBeLessThanOrEqual(0.01);
  });

  test("keeps the first-Form action readable in English and Japanese", async ({ page }) => {
    const formListPath = new RegExp(
      `/api/spaces/${spaceId}/forms(?:\\?.*)?$`,
    );
    await page.route(
      formListPath,
      (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: "[]",
        }),
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/spaces/${spaceId}/dashboard`, {
      waitUntil: "domcontentloaded",
    });
    await expect(page.getByRole("button", { name: "Create your first form" }))
      .toBeVisible();

    for (const width of [390, 360, 320]) {
      await page.setViewportSize({
        width,
        height: width === 390 ? 844 : width === 320 ? 740 : 800,
      });
      await expectActionGeometry(page, width, true);
      await expect(page.locator(".dashboardToolsAction"))
        .toHaveAttribute("title", "Tools");
      await page.screenshot({
        path: path.join(screenshotDir, `dashboard-first-form-en-${width}.png`),
      });
    }

    await page.addInitScript(() => {
      localStorage.setItem("ugoite-locale", "ja");
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("button", { name: "最初のフォームを作成" }))
      .toBeVisible();
    for (const width of [390, 360, 320]) {
      await page.setViewportSize({
        width,
        height: width === 390 ? 844 : width === 320 ? 740 : 800,
      });
      await expectActionGeometry(page, width, true);
      await expect(page.locator(".dashboardToolsAction"))
        .toHaveAttribute("title", "ツール");
      await page.screenshot({
        path: path.join(screenshotDir, `dashboard-first-form-ja-${width}.png`),
      });
    }
  });
});
