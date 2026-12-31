import {
  parseToolPackageDocument,
  type SafeToolNode,
} from "~/lib/tool-runtime/markup";
import { startToolRuntime } from "~/lib/tool-runtime/bridge";

/**
 * Tool-report binding for browser-authored tools, ported from the
 * domain `check_tool_report`: a report is publishable only when its
 * package id matches exactly, check names are distinct and cover
 * package/render/interaction, and every check passed. Its image is
 * usable only when present and at most 200_000 bytes.
 */

export type ToolDiagnostic = {
  check: string;
  passed: boolean;
  detail: string;
};

export type ToolReport = {
  packageId: string;
  checks: ToolDiagnostic[];
  image?: Uint8Array;
};

export const TOOL_REPORT_MAX_IMAGE_BYTES = 200_000;

export const checkToolReport = (
  packageId: string,
  report: ToolReport,
): { publishable: boolean; imageUsable: boolean } => {
  if (report.packageId !== packageId) {
    return { publishable: false, imageUsable: false };
  }
  const names = new Set(report.checks.map((diagnostic) => diagnostic.check));
  const distinct = names.size === report.checks.length;
  const required = ["package", "render", "interaction"];
  const publishable = distinct &&
    required.every((name) => names.has(name)) &&
    report.checks.every((diagnostic) => diagnostic.passed);
  const imageUsable = report.image !== undefined &&
    report.image.byteLength <= TOOL_REPORT_MAX_IMAGE_BYTES;
  return { publishable, imageUsable };
};

/** Structured draft a tool-authoring child must return as its final text. */
export type ToolPackageDraft = {
  packageId?: string;
  files: Record<string, string>;
  expectations?: {
    entrypoint?: string;
    interactionMarker?: string;
  };
};

/** Seam for running package/render/interaction checks against a draft. */
export interface ToolRunner {
  run(draft: ToolPackageDraft, packageId: string): Promise<ToolReport>;
}

const diagnostic = (
  check: string,
  passed: boolean,
  detail: string,
): ToolDiagnostic => ({ check, passed, detail });

const nodeText = (nodes: readonly SafeToolNode[]): string =>
  nodes.map((node) =>
    node.kind === "text" ? node.text : nodeText(node.children)
  ).join("");

const firstInteractiveId = (
  nodes: readonly SafeToolNode[],
): string | undefined => {
  for (const node of nodes) {
    if (node.kind !== "element") continue;
    const id = node.attributes["data-tool-id"];
    if (typeof id === "string" && id) return id;
    const nested = firstInteractiveId(node.children);
    if (nested) return nested;
  }
  return undefined;
};

const hasElement = (nodes: readonly SafeToolNode[]): boolean =>
  nodes.some((node) => node.kind === "element");

const waitForRender = (
  renders: Array<readonly SafeToolNode[]>,
  fromIndex: number,
  timeoutMs: number,
): Promise<readonly SafeToolNode[] | undefined> =>
  new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (renders.length > fromIndex) {
        resolve(renders[fromIndex]);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        resolve(undefined);
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });

const INTERACTION_TIMEOUT_MS = 3000;

/**
 * Default browser runner: package parsing and initial-render checks
 * run synchronously; the interaction check drives the real Tool
 * Runner bridge in a detached iframe and passes only when a click on
 * the first interactive element changes the rendered text (or reaches
 * the draft's expected marker). Any wiring failure fails the check —
 * it never fabricates a pass. No screenshot is captured, so the
 * report image stays absent (publishable is unaffected).
 */
export const createBrowserToolRunner = (): ToolRunner => ({
  async run(draft, packageId) {
    const checks: ToolDiagnostic[] = [];
    const entrypoint = draft.expectations?.entrypoint ??
      Object.keys(draft.files).find((path) => path.endsWith(".html")) ??
      Object.keys(draft.files)[0];
    const entrypointHtml = entrypoint ? draft.files[entrypoint] : undefined;

    let parsed: ReturnType<typeof parseToolPackageDocument> | undefined;
    if (!entrypoint || entrypointHtml === undefined) {
      checks.push(diagnostic("package", false, "draft has no entrypoint file"));
    } else {
      try {
        const runtimeFiles = new Map(
          Object.entries(draft.files)
            .filter(([path]) => path !== entrypoint)
            .map(([path, text]) => [path, new TextEncoder().encode(text)]),
        );
        parsed = parseToolPackageDocument(
          entrypoint,
          entrypointHtml,
          runtimeFiles,
        );
        checks.push(diagnostic("package", true, "package parsed"));
      } catch (error) {
        checks.push(diagnostic(
          "package",
          false,
          error instanceof Error ? error.message : "package parse failed",
        ));
      }
    }

    if (!parsed) {
      checks.push(diagnostic("render", false, "no parsed document to render"));
      checks.push(
        diagnostic("interaction", false, "no parsed document to run"),
      );
      return { packageId, checks };
    }

    const rendered = hasElement(parsed.nodes) &&
      nodeText(parsed.nodes).trim().length > 0;
    checks.push(diagnostic(
      "render",
      rendered,
      rendered ? "initial render produced content" : "initial render is empty",
    ));

    checks.push(await runInteractionCheck(parsed, draft));
    return { packageId, checks };
  },
});

const runInteractionCheck = async (
  parsed: ReturnType<typeof parseToolPackageDocument>,
  draft: ToolPackageDraft,
): Promise<ToolDiagnostic> => {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return diagnostic("interaction", false, "tool runner requires a browser");
  }
  const container = document.createElement("div");
  container.style.display = "none";
  document.body.appendChild(container);
  const renders: Array<readonly SafeToolNode[]> = [];
  let session: ReturnType<typeof startToolRuntime> | undefined;
  try {
    session = startToolRuntime(container, parsed.runtimeProgram, {
      onRender: (renderedDocument) => {
        renders.push(renderedDocument.nodes);
      },
      onApiCall: async () => ({}),
      onError: () => {},
    });
    const first = await waitForRender(renders, 0, INTERACTION_TIMEOUT_MS);
    if (!first) {
      return diagnostic(
        "interaction",
        false,
        "tool produced no initial render",
      );
    }
    // Prefer the live render's interactive element; fall back to parse tree.
    const targetId = firstInteractiveId(first) ??
      firstInteractiveId(parsed.nodes);
    if (!targetId) {
      return diagnostic(
        "interaction",
        false,
        "tool rendered no interactive element",
      );
    }
    const beforeText = nodeText(first);
    const renderCount = renders.length;
    session.sendUiEvent("click", targetId, {});
    const after = await waitForRender(
      renders,
      renderCount,
      INTERACTION_TIMEOUT_MS,
    );
    if (!after) {
      return diagnostic(
        "interaction",
        false,
        "tool did not re-render after interaction",
      );
    }
    const afterText = nodeText(after);
    const marker = draft.expectations?.interactionMarker;
    const passed = afterText !== beforeText ||
      (marker !== undefined && afterText.includes(marker));
    return diagnostic(
      "interaction",
      passed,
      passed
        ? "interaction updated the rendered tool"
        : "interaction did not change the rendered tool",
    );
  } catch (error) {
    return diagnostic(
      "interaction",
      false,
      error instanceof Error ? error.message : "tool runner failed",
    );
  } finally {
    session?.stop();
    container.remove();
  }
};
