/**
 * Smoke Tests for Ugoite
 *
 * These tests verify that the basic infrastructure is working:
 * - Frontend serves pages
 * - API endpoints respond correctly
 */

import { expect, test } from "@playwright/test";
import {
  ensureDefaultForm,
  getBackendUrl,
  getDefaultSpaceId,
  waitForServers,
} from "./lib/client.ts";

test.describe("Smoke Tests", { tag: "@smoke" }, () => {
  let spaceId = "";

  test.beforeAll(async ({ request }) => {
    await waitForServers(request);
    spaceId = await getDefaultSpaceId(request);
    await ensureDefaultForm(request, spaceId);
  });

  test("GET / returns HTML with DOCTYPE", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    const body = await page.content();
    expect(body.toLowerCase()).toContain("<!doctype html>");
  });

  test("GET / has correct content-type", async ({ page }) => {
    const response = await page.goto("/");
    expect(response).not.toBeNull();
    const contentType = response?.headers()["content-type"] ?? "";
    expect(contentType).toContain("text/html");
  });

  test("GET /spaces returns HTML", async ({ page }) => {
    await page.goto("/spaces");
    await page.waitForLoadState("networkidle");
    const body = await page.content();
    expect(body.toLowerCase()).toContain("<!doctype html>");
  });

  test("GET /spaces/:space_id/entries/:id returns HTML", async ({ page, request }) => {
    const createRes = await request.post(
      getBackendUrl(`/spaces/${spaceId}/entries`),
      {
        data: {
          form: "Entry",
          fields: { Body: `Created at ${new Date().toISOString()}` },
        },
      },
    );
    expect(createRes.status()).toBe(201);
    const created = (await createRes.json()) as { id: string };

    await page.goto(`/spaces/${spaceId}/entries/${created.id}`);
    await page.waitForLoadState("networkidle");
    const body = await page.content();
    expect(body.toLowerCase()).toContain("<!doctype html>");
    await expect(page.getByRole("link", { name: "Back to Form" }))
      .toHaveAttribute(
        "href",
        `/spaces/${spaceId}/forms/Entry/entries`,
      );

    await request.delete(
      getBackendUrl(`/spaces/${spaceId}/entries/${created.id}`),
    );
  });

  test("Form workspace starts an Entry with that Form selected", async ({ page }) => {
    await page.goto(`/spaces/${spaceId}/forms/Entry/entries`);
    await expect(page).toHaveURL(`/spaces/${spaceId}/forms/Entry/entries`);
    await expect(page.getByRole("heading", { name: "Entry" })).toBeVisible();
    await page.getByRole("button", { name: "New Entry" }).click();
    await expect(page).toHaveURL(
      `/spaces/${spaceId}/entries/new?form=Entry`,
    );
    await expect(page.getByLabel("Form", { exact: true })).toHaveValue("Entry");
  });

  test("GET /about returns HTML", async ({ page }) => {
    await page.goto("/about");
    await page.waitForLoadState("networkidle");
    const body = await page.content();
    expect(body.toLowerCase()).toContain("<!doctype html>");
  });

  test("Tool Worker can use the fixed API but cannot make network requests", async ({ page }) => {
    const runnerHtml = await Deno.readTextFile(
      new URL("../frontend/public/tool-runner.html", import.meta.url),
    );
    const runnerCsp = (await Deno.readTextFile(
      new URL(
        "../frontend/src/lib/tool-runtime/runner-csp.txt",
        import.meta.url,
      ),
    )).trim();
    const probeRequests: string[] = [];
    await page.route("**/tool-runner-host", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><html><body></body></html>",
      });
    });
    await page.route("**/_ugoite-tool-probe.js", async (route) => {
      probeRequests.push(route.request().url());
      await route.fulfill({
        status: 200,
        contentType: "text/javascript",
        body: "export default true;",
      });
    });
    await page.route("**/_ugoite/tool-runner", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        headers: {
          "cache-control": "no-store",
          "content-security-policy": runnerCsp,
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
          "x-frame-options": "SAMEORIGIN",
        },
        body: runnerHtml,
      });
    });
    await page.goto("/tool-runner-host");

    const result = await page.evaluate(async () => {
      const probeUrl = `${location.origin}/_ugoite-tool-probe.js`;
      const source = `
        const url = ${JSON.stringify(probeUrl)};
        const blocked = [];
        try { await fetch(url); blocked.push(false); } catch { blocked.push(true); }
        try { new XMLHttpRequest(); blocked.push(false); } catch { blocked.push(true); }
        try { new WebSocket(url.replace(/^http/, "ws")); blocked.push(false); } catch { blocked.push(true); }
        try { importScripts(url); blocked.push(false); } catch { blocked.push(true); }
        try { await import(url); blocked.push(false); } catch { blocked.push(true); }
        try { await caches.open("ugoite-tool-probe"); blocked.push(false); } catch { blocked.push(true); }
        const forms = await tool.forms.list();
        await tool.ui.render(JSON.stringify({ blocked, forms }));
      `;
      const frame = document.createElement("iframe");
      frame.hidden = true;
      frame.setAttribute("sandbox", "allow-scripts");
      frame.src = "/_ugoite/tool-runner";
      document.body.append(frame);
      await new Promise<void>((resolve, reject) => {
        const timeout = window.setTimeout(
          () => reject(new Error("runner load timeout")),
          5_000,
        );
        frame.addEventListener("load", () => {
          window.clearTimeout(timeout);
          resolve();
        }, { once: true });
      });

      const channel = new MessageChannel();
      const result = await new Promise<
        { blocked: boolean[]; forms: unknown[] }
      >(
        (resolve, reject) => {
          const timeout = window.setTimeout(
            () => reject(new Error("Tool runtime timeout")),
            10_000,
          );
          channel.port1.onmessage = (event) => {
            const message = event.data;
            if (message?.kind === "tool.api.call") {
              channel.port1.postMessage({
                kind: "tool.result",
                request_id: message.request_id,
                ok: true,
                value: [],
              });
            } else if (message?.kind === "tool.ui.render") {
              window.clearTimeout(timeout);
              resolve(JSON.parse(message.args.markup));
            } else if (message?.kind === "tool.runtime.error") {
              window.clearTimeout(timeout);
              reject(new Error(message.error));
            }
          };
          channel.port1.start();
          frame.contentWindow!.postMessage(
            { kind: "tool.runner.start", source },
            "*",
            [channel.port2],
          );
        },
      );
      channel.port1.postMessage({ kind: "tool.stop" });
      channel.port1.close();
      frame.remove();
      return result;
    });

    expect(result.blocked).toEqual([true, true, true, true, true, true]);
    expect(result.forms).toEqual([]);
    expect(probeRequests).toEqual([]);
  });

  test("REQ-OPS-015: Passkey login produces only an opaque HttpOnly session cookie", async ({ page, context }) => {
    await page.goto("/spaces");
    await expect(page.getByText("Available")).toBeVisible();
    const cookies = await context.cookies();
    const session = cookies.find((cookie) => cookie.name === "ugoite_session");
    expect(session).toBeDefined();
    expect(session?.httpOnly).toBe(true);
    expect(await page.evaluate(() => document.cookie)).not.toContain(
      "ugoite_session=",
    );
    expect(cookies.some((cookie) => cookie.name.includes("bearer"))).toBe(
      false,
    );
  });
});
