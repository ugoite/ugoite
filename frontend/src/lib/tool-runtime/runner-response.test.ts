import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { toolRunnerResponse } from "./runner-response";

const runnerHtml = readFileSync(
  join(__dirname, "../../../public/tool-runner.html"),
  "utf8",
);

const requestFor = (path: string, method = "GET") =>
  new Request(`http://ugoite.invalid${path}`, { method });

describe("fixed Tool runner response", () => {
  it("serves the trusted runner with its isolated policy", async () => {
    const response = toolRunnerResponse(
      requestFor("/_ugoite/tool-runner?cache=0"),
    );

    expect(response).toBeInstanceOf(Response);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(response?.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(response?.headers.get("content-security-policy")).toContain(
      "connect-src 'none'",
    );
    expect(await response?.text()).toBe(runnerHtml);
  });

  it("supports HEAD and leaves every other path to the app", () => {
    const head = toolRunnerResponse(
      requestFor("/_ugoite/tool-runner", "HEAD"),
    );
    expect(head?.status).toBe(200);
    expect(head?.body).toBeNull();

    expect(toolRunnerResponse(requestFor("/spaces"))).toBeUndefined();
  });

  it("rejects methods that could mutate or navigate the fixed shell", () => {
    const response = toolRunnerResponse(
      requestFor("/_ugoite/tool-runner", "POST"),
    );
    expect(response?.status).toBe(405);
    expect(response?.headers.get("allow")).toBe("GET, HEAD");
  });
});
