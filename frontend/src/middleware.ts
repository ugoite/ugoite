// @refresh skip
import { createMiddleware } from "@solidjs/start/middleware";
import { toolRunnerResponse } from "~/lib/tool-runtime/runner-response";

export default createMiddleware({
  onRequest: (event) => toolRunnerResponse(event.request),
});
