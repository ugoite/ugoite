import {
  type ParsedToolDocument,
  parseToolDocument,
  parseToolMarkup,
} from "./markup";

export const TOOL_RUNNER_PATH = "/_ugoite/tool-runner";
export const TOOL_RUNTIME_MAX_ARGS_BYTES = 1_000_000;
export const TOOL_RUNTIME_MAX_RESULT_BYTES = 1_000_000;
export const TOOL_RUNTIME_MAX_PENDING_CALLS = 32;

export const TOOL_API_OPERATIONS = [
  "tool.forms.list",
  "tool.forms.get",
  "tool.entries.query",
  "tool.entries.get",
  "tool.entries.create",
  "tool.entries.patch",
] as const;

export type ToolApiOperation = typeof TOOL_API_OPERATIONS[number];

export type ToolUiEventType = "click" | "change" | "input" | "submit";

export type ToolUiEvent = {
  value?: string;
  checked?: boolean;
  values?: Record<string, string | boolean | string[]>;
};

export type ToolApiCall = {
  operation: ToolApiOperation;
  arguments: Record<string, unknown>;
};

export type ToolRuntimeCallbacks = {
  onRender: (document: ParsedToolDocument) => void | Promise<void>;
  onApiCall: (call: ToolApiCall) => unknown | Promise<unknown>;
  onError: (error: Error) => void;
  onComplete?: () => void;
};

type MessageRecord = Record<string, unknown> & { kind: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isApiOperation = (value: unknown): value is ToolApiOperation =>
  typeof value === "string" &&
  (TOOL_API_OPERATIONS as readonly string[]).includes(value);

const jsonBytes = (value: unknown): number => {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError("Tool bridge values must be JSON data");
  }
  return new TextEncoder().encode(serialized).byteLength;
};

const asError = (value: unknown): Error =>
  value instanceof Error ? value : new Error(String(value));

export type ToolRuntimeSession = {
  readonly frame: HTMLIFrameElement;
  sendUiEvent: (
    eventType: ToolUiEventType,
    targetId: string,
    event: ToolUiEvent,
  ) => void;
  stop: () => void;
};

export const startToolRuntime = (
  container: HTMLElement,
  source: string,
  callbacks: ToolRuntimeCallbacks,
): ToolRuntimeSession => {
  if (typeof window === "undefined" || typeof MessageChannel === "undefined") {
    throw new Error("Tool runtime requires a browser");
  }
  const sourceBytes = new TextEncoder().encode(source).byteLength;
  if (sourceBytes > TOOL_RUNTIME_MAX_ARGS_BYTES) {
    throw new Error("Tool script exceeds its size limit");
  }

  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.title = "Tool runtime";
  frame.tabIndex = -1;
  frame.setAttribute("aria-hidden", "true");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.src = TOOL_RUNNER_PATH;
  container.append(frame);

  let closed = false;
  let started = false;
  let runnerReady = false;
  let pendingCalls = 0;
  let port: MessagePort | undefined;
  let startTimer: number | undefined;

  const stop = (): void => {
    if (closed) return;
    closed = true;
    if (startTimer !== undefined) window.clearTimeout(startTimer);
    try {
      port?.postMessage({ kind: "tool.stop" });
      port?.close();
    } catch {
      // Removing the sandbox also terminates its Worker if the channel is gone.
    }
    frame.remove();
  };

  const respond = (
    requestId: number,
    ok: boolean,
    value?: unknown,
    error?: string,
  ): void => {
    if (!port || closed) return;
    if (pendingCalls > 0) pendingCalls -= 1;
    try {
      if (ok) {
        if (jsonBytes(value) > TOOL_RUNTIME_MAX_RESULT_BYTES) {
          port.postMessage({
            kind: "tool.result",
            request_id: requestId,
            ok: false,
            error: "Tool result exceeds its size limit",
          });
          return;
        }
        port.postMessage({
          kind: "tool.result",
          request_id: requestId,
          ok: true,
          value,
        });
      } else {
        port.postMessage({
          kind: "tool.result",
          request_id: requestId,
          ok: false,
          error,
        });
      }
    } catch (caught) {
      try {
        port.postMessage({
          kind: "tool.result",
          request_id: requestId,
          ok: false,
          error: asError(caught).message.slice(0, 2048),
        });
      } catch {
        stop();
      }
    }
  };

  const handleRequest = async (message: MessageRecord): Promise<void> => {
    const requestId = message.request_id;
    if (!Number.isSafeInteger(requestId) || (requestId as number) <= 0) return;
    if (pendingCalls >= TOOL_RUNTIME_MAX_PENDING_CALLS) {
      if (!port || closed) return;
      port.postMessage({
        kind: "tool.result",
        request_id: requestId,
        ok: false,
        error: "Too many pending Tool calls",
      });
      return;
    }
    pendingCalls += 1;

    try {
      if (message.kind === "tool.ui.render") {
        if (
          !isRecord(message.args) || typeof message.args.markup !== "string"
        ) {
          throw new TypeError("Tool UI markup is invalid");
        }
        const parsed = parseToolMarkup(message.args.markup);
        await callbacks.onRender(parsed);
        respond(requestId as number, true, { rendered: true });
        return;
      }
      if (
        message.kind !== "tool.api.call" || !isApiOperation(message.operation)
      ) {
        throw new TypeError("Unsupported Tool bridge operation");
      }
      if (
        !isRecord(message.args) ||
        jsonBytes(message.args) > TOOL_RUNTIME_MAX_ARGS_BYTES
      ) {
        throw new TypeError("Tool API arguments exceed their size limit");
      }
      const value = await callbacks.onApiCall({
        operation: message.operation,
        arguments: message.args,
      });
      respond(requestId as number, true, value);
    } catch (error) {
      respond(
        requestId as number,
        false,
        undefined,
        asError(error).message.slice(0, 2048),
      );
    }
  };

  frame.addEventListener("load", () => {
    if (closed || started || !frame.contentWindow) return;
    started = true;
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = (event: MessageEvent<unknown>) => {
      if (!isRecord(event.data) || typeof event.data.kind !== "string") return;
      const message = event.data as MessageRecord;
      if (message.kind === "tool.runner.ready") {
        runnerReady = true;
        if (startTimer !== undefined) {
          window.clearTimeout(startTimer);
          startTimer = undefined;
        }
      } else if (message.kind === "tool.runtime.error") {
        callbacks.onError(
          new Error(String(message.error ?? "Tool runtime failed")),
        );
        stop();
      } else if (message.kind === "tool.complete") {
        callbacks.onComplete?.();
      } else if (
        message.kind === "tool.ui.render" || message.kind === "tool.api.call"
      ) {
        void handleRequest(message);
      }
    };
    port.start();
    frame.contentWindow.postMessage(
      { kind: "tool.runner.start", source },
      "*",
      [channel.port2],
    );
  }, { once: true });

  startTimer = window.setTimeout(() => {
    if (!runnerReady && !closed) {
      callbacks.onError(new Error("Tool runtime did not start"));
      stop();
    }
  }, 10_000);

  return {
    frame,
    sendUiEvent: (eventType, targetId, event) => {
      if (!port || closed || targetId.length === 0) return;
      try {
        const payload = {
          kind: "tool.ui.event",
          event_type: eventType,
          target_id: targetId,
          event,
        };
        if (jsonBytes(payload) <= 32_000) port.postMessage(payload);
      } catch {
        // Invalid UI event data is not sent to the Worker.
      }
    },
    stop,
  };
};
