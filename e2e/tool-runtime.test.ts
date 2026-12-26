import { expect, test } from "@playwright/test";

test.describe("HTML Tool runtime", { tag: "@smoke" }, () => {
  test("Tool Worker can use the fixed API but cannot make network requests", async ({ page }) => {
    const runnerHtml = await Deno.readTextFile(
      "../frontend/public/tool-runner.html",
    );
    const runnerCsp = (await Deno.readTextFile(
      "../frontend/src/lib/tool-runtime/runner-csp.txt",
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
      const script = `
        (async () => {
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
        })();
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
            {
              kind: "tool.runner.start",
              entrypoint_path: "runtime/index.html",
              scripts: [{
                kind: "inline",
                path: "runtime/index.html",
                source: script,
              }],
            },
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
});
