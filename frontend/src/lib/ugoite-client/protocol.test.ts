import { http, HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applySqlDocumentSemanticEditTransaction,
  buildSpreadsheetCsvRequest,
  collectSqlFormNameReferences,
  encodeSpreadsheetCsv,
  getWasmSupportedOperations,
  invokeKonase,
  invokeWork,
  parseSqlDocument,
  prepareApiRequest,
  protocolFetch,
  protocolFetchResponse,
  renameSqlDocumentParameter,
  spreadsheetCsvRequestBytes,
  type SqlDocumentEditErrorCode,
  UGOITE_API_OPERATIONS,
  UGOITE_WASM_PROTOCOL_VERSION,
  UgoiteApiError,
  validateAssetReference,
} from "./protocol";
import { testApiUrl } from "~/test/http-origin";
import { server } from "~/test/mocks/server";
import { exactIntegerJsonValue } from "../exact-integer";

const validReference = {
  asset_id: "01900000-0000-7000-8000-000000000001",
  name: "report.pdf",
  media_type: "application/pdf",
  size_bytes: 10,
  sha256: "a".repeat(64),
};

describe("portable Ugoite API protocol WASM", () => {
  afterEach(() => vi.restoreAllMocks());

  it("parses bounded SQL drafts through the typed Rust/WASM document contract", async () => {
    const sql = '-- 日本語\nSELECT $day FROM "G"';
    const document = await parseSqlDocument(sql);
    const sourceBytes = new TextEncoder().encode(sql);

    expect(document).toMatchObject({
      contract_version: 29,
      source: sql,
      status: "parsed",
    });
    expect(document.tokens.some((token) =>
      token.kind === "placeholder" &&
      new TextDecoder().decode(
          sourceBytes.subarray(token.range.start, token.range.end),
        ) === "$day"
    )).toBe(true);
    expect(document.nodes.some((node) => node.kind === "query_statement"))
      .toBe(true);
    expect(document.nodes.some((node) => node.kind === "select_item"))
      .toBe(true);
    expect(document.nodes.some((node) =>
      node.kind === "relation" &&
      node.semantic?.kind === "relation" &&
      node.semantic.name.some((part) => part.value === "G")
    )).toBe(true);
    expect(document.nodes.some((node) =>
      node.kind === "literal_expression" &&
      node.semantic?.kind === "literal" &&
      node.semantic.literal_kind === "placeholder" &&
      node.semantic.raw === "$day"
    )).toBe(true);
    expect(
      document.nodes.filter((node) => node.kind.endsWith("_expression")).every((
        node,
      ) => node.semantic !== null),
    ).toBe(true);

    await expect(parseSqlDocument("SELECT (")).resolves.toMatchObject({
      source: "SELECT (",
      status: "invalid_sql",
      diagnostics: [{ code: "parse_failed" }],
    });
  });

  it("classifies quoted Form references with Rust CTE scopes", async () => {
    await expect(
      collectSqlFormNameReferences(
        'WITH "Entry" AS (SELECT 1) SELECT * FROM "Entry"',
      ),
    ).resolves.toEqual([]);
    await expect(
      collectSqlFormNameReferences(
        'SELECT * FROM (WITH "Entry" AS (SELECT 1) SELECT * FROM "Entry") AS nested JOIN "Entry" AS actual ON TRUE',
      ),
    ).resolves.toEqual(["Entry"]);
    await expect(collectSqlFormNameReferences("SELECT ("))
      .rejects.toMatchObject({ kind: "domain_validation" });
  });

  it("exposes SQL Document edit codes through the typed API error contract", () => {
    const sqlEditError = new UgoiteApiError<SqlDocumentEditErrorCode>({
      kind: "sql_document_edit",
      message: "The SQL edit node has no replaceable source range",
      code: "node_range_unavailable",
    });
    const sqlEditCode: SqlDocumentEditErrorCode | undefined = sqlEditError.code;
    expect(sqlEditCode).toBe("node_range_unavailable");

    const unrelatedError = new UgoiteApiError({
      kind: "not_found",
      message: "Space was not found",
      code: "space_missing",
    });
    const unrelatedApiCode: string | undefined = unrelatedError.code;
    expect(unrelatedApiCode).toBe("space_missing");
  });

  it("renames SQL Document parameters through the typed Rust/WASM client", async () => {
    const sql = `-- $day
SELECT $day + $day AS total, '$day' AS literal, $day2 AS other FROM "G"`;
    const document = await renameSqlDocumentParameter(
      sql,
      "day",
      "billing_day",
    );
    const expectedSql = sql.replace(
      "SELECT $day + $day",
      "SELECT $billing_day + $billing_day",
    );
    const sourceBytes = new TextEncoder().encode(expectedSql);

    expect(document).toMatchObject({ source: expectedSql, status: "parsed" });
    expect(
      document.tokens.filter((token) => token.kind === "placeholder")
        .map((token) =>
          new TextDecoder().decode(
            sourceBytes.subarray(token.range.start, token.range.end),
          )
        ),
    ).toEqual(["$billing_day", "$billing_day", "$day2"]);
  });

  it("rejects unsafe JavaScript numbers instead of encoding their rounded value", () => {
    expect(() => exactIntegerJsonValue(9_007_199_254_740_993)).toThrow(
      "Unsafe integer number cannot be encoded exactly",
    );
  });

  it("uses the shared spreadsheet-safe CSV encoder", async () => {
    await expect(
      encodeSpreadsheetCsv([["=SUM(A1:A2)", "a,b", "line\nbreak", "日本語"]]),
    ).resolves.toBe(
      '"\'=SUM(A1:A2)","a,b","line\nbreak","日本語"',
    );
  });

  it("measures the exact CSV request envelope without a guessed margin", () => {
    const rows = [["a", "日本語"]];
    const expected = new TextEncoder().encode(
      JSON.stringify({
        action: "domain.encode_spreadsheet_csv",
        value: rows,
      }),
    ).length;
    expect(buildSpreadsheetCsvRequest(rows)).toEqual({
      action: "domain.encode_spreadsheet_csv",
      value: rows,
    });
    expect(spreadsheetCsvRequestBytes(rows)).toBe(expected);
    expect(spreadsheetCsvRequestBytes(rows)).toBeLessThanOrEqual(256 * 1024);
  });

  it("uses the Rust domain contract for AssetReference validation", async () => {
    await expect(
      validateAssetReference({ ...validReference, asset_id: "../asset" }),
    ).rejects.toThrow();
    await expect(validateAssetReference(validReference)).resolves.toEqual(
      validReference,
    );
  });

  it("REQ-API-001: exposes the expected ABI version and operation manifest", async () => {
    expect(UGOITE_WASM_PROTOCOL_VERSION).toBe(1);
    await expect(getWasmSupportedOperations()).resolves.toEqual(
      UGOITE_API_OPERATIONS,
    );
  });

  it("REQ-API-001: encodes path segments for canonical entry reads", async () => {
    const request = await prepareApiRequest("entry.get", {
      space_id: "team/東京",
      entry_id: "entry-1",
    });

    expect(request).toMatchObject({
      method: "GET",
      path: "/spaces/team%2F%E6%9D%B1%E4%BA%AC/entries/entry-1",
      body_kind: "none",
    });
  });

  it("preserves unsafe entry integers through get and unrelated update serialization", async () => {
    const responseBody =
      '{"id":"entry-1","form":"form-1","fields":{"count":9007199254740993,"counts":[9007199254740995,7],"objects":[{"count":9007199254740997,"huge":10000000000000000000,"exp":1e20,"arr":[9007199254740997],"safe":7}],"meta":{"count":9007199254740997,"label":"x"},"decimal":1.25,"exponent":1e20},"extra_attributes":{"count":9007199254740999}}';
    server.use(
      http.get(
        testApiUrl("/spaces/demo/entries/entry-1"),
        () =>
          new Response(responseBody, {
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    const entry = await protocolFetch<{
      fields: Record<string, unknown>;
      extra_attributes: Record<string, unknown>;
    }>("entry.get", { space_id: "demo", entry_id: "entry-1" });
    expect(entry.fields.count).toBe("9007199254740993");
    expect(entry.fields.counts).toEqual(["9007199254740995", 7]);
    // Rust decoding re-serializes object keys in sorted order. The huge
    // value exceeds i64 but fits u64, so serde preserves its exact token.
    expect(JSON.stringify(entry.fields.objects)).toBe(
      '[{"arr":[9007199254740997],"count":9007199254740997,"exp":100000000000000000000,"huge":10000000000000000000,"safe":7}]',
    );
    expect(JSON.stringify(entry.fields.meta)).toBe(
      '{"count":9007199254740997,"label":"x"}',
    );
    expect(entry.fields.decimal).toBe(1.25);
    expect(entry.fields.exponent).toBe(1e20);
    expect(entry.extra_attributes.count).toBe(9007199254740999);

    const update = await prepareApiRequest("entry.update", {
      space_id: "demo",
      entry_id: "entry-1",
    }, { fields: entry.fields });
    expect(JSON.parse(update.body ?? "null").fields).toEqual({
      count: "9007199254740993",
      counts: ["9007199254740995", 7],
      objects: [{
        count: 9007199254740997,
        huge: 10000000000000000000,
        exp: 1e20,
        arr: [9007199254740997],
        safe: 7,
      }],
      meta: { count: 9007199254740997, label: "x" },
      decimal: 1.25,
      exponent: 1e20,
    });
    // The parsed expectation above cannot distinguish rounding; the raw
    // nested token must survive the unrelated update byte-for-byte.
    expect(update.body).toContain('"count":9007199254740997');
    expect(update.body).toContain('"huge":10000000000000000000');
    expect(update.body).toContain(
      '"meta":{"count":9007199254740997,"label":"x"}',
    );
    expect(update.body).toContain('"arr":[9007199254740997]');

    server.use(
      http.get(
        testApiUrl("/spaces/demo/entries/entry-empty"),
        () =>
          new Response('{"id":"entry-empty"}', {
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    await expect(
      protocolFetch("entry.get", {
        space_id: "demo",
        entry_id: "entry-empty",
      }),
    ).resolves.toEqual({ id: "entry-empty" });
  });

  it("rejects unsupported Konase actions at the JavaScript boundary", async () => {
    let caught: unknown;
    try {
      await invokeKonase("konase.bogus" as never);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TypeError);
    expect((caught as Error).message).toBe(
      "Unsupported Konase action: konase.bogus",
    );
  });

  it("rejects unsupported Work actions at the JavaScript boundary", async () => {
    let caught: unknown;
    try {
      await invokeWork("work.bogus" as never);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TypeError);
    expect((caught as Error).message).toBe(
      "Unsupported Work action: work.bogus",
    );
  });

  it("invokes the Work protocol with and without a value", async () => {
    await expect(invokeWork("work.version")).resolves.toEqual({
      protocol_version: 1,
    });
    const state = await invokeWork<Record<string, unknown>>("work.new");
    expect(state.schemaVersion).toBe(1);
    await expect(invokeWork("work.new", { state })).resolves.toEqual(state);
  });

  it("preserves unsafe typed integers in Tool Entry reads and query rows", async () => {
    server.use(
      http.post(
        testApiUrl("/spaces/demo/tools/entries/get"),
        () =>
          new Response(
            '{"id":"entry-1","revision_id":"rev-1","form_id":"11111111-1111-4111-8111-111111111111","form_version":1,"form_definition":{"id":"11111111-1111-4111-8111-111111111111","name":"Task","version":1,"fields":{}},"tags":[],"fields":{"count":9007199254740993}}',
            { headers: { "content-type": "application/json" } },
          ),
      ),
      http.post(
        testApiUrl("/spaces/demo/tools/entries/query"),
        () =>
          new Response(
            '{"rows":[null,{"id":"entry-1","form_id":"11111111-1111-4111-8111-111111111111","revision_id":"rev-1","created_at_micros":1700000000000000,"updated_at_micros":1700000000000001,"properties":{"count":9007199254740995}}],"has_more":false}',
            { headers: { "content-type": "application/json" } },
          ),
      ),
    );
    const entry = await protocolFetch<{ fields: Record<string, unknown> }>(
      "tool.entries.get",
      { space_id: "demo" },
      {
        capability: "opaque-capability",
        form_id: "11111111-1111-4111-8111-111111111111",
        entry_id: "entry-1",
      },
    );
    const page = await protocolFetch<{
      rows: Array<{ properties: Record<string, unknown> }>;
    }>(
      "tool.entries.query",
      { space_id: "demo" },
      {
        capability: "opaque-capability",
        request: {
          query: { scope: { kind: "all" }, filters: [], sort: [] },
          projection: { kind: "preview" },
          limit: 10,
        },
      },
    );

    expect(entry.fields.count).toBe("9007199254740993");
    expect(page.rows[1].properties.count).toBe("9007199254740995");
  });

  it("prepares the portable offline SQL lint operation", async () => {
    const request = await prepareApiRequest(
      "sql.lint",
      {},
      { sql: 'SELECT * FROM "Expense"', profile: "standard" },
    );

    expect(request).toMatchObject({
      method: "POST",
      path: "/sql/lint",
      body_kind: "json",
    });
    expect(JSON.parse(request.body ?? "null")).toEqual({
      sql: 'SELECT * FROM "Expense"',
      profile: "standard",
    });
  });

  it("REQ-API-001: encodes durable collection pagination arguments", async () => {
    await expect(
      prepareApiRequest(
        "entry.query",
        { space_id: "demo" },
        {
          query: { scope: { kind: "all" }, filters: [], sort: [] },
          projection: { kind: "preview" },
          limit: 51,
        },
      ),
    ).resolves.toMatchObject({
      method: "POST",
      path: "/spaces/demo/entries/query",
      body_kind: "json",
    });

    await expect(
      prepareApiRequest("entry.history", {
        space_id: "demo",
        entry_id: "entry-1",
        limit: 51,
        offset: 50,
      }),
    ).resolves.toMatchObject({
      path: "/spaces/demo/entries/entry-1/history?limit=51&offset=50",
    });
  });

  it("REQ-FE-065: sends row-reference lookups through canonical entry.query", async () => {
    const request = await prepareApiRequest(
      "entry.query",
      { space_id: "01900000-0000-7000-8000-000000000001" },
      {
        query: {
          scope: {
            kind: "form",
            form_id: "01900000-0000-7000-8000-000000000002",
          },
          text: "alpha",
          filters: [],
          sort: [],
        },
        projection: { kind: "preview" },
        limit: 8,
      },
    );

    expect(request.path).toBe(
      "/spaces/01900000-0000-7000-8000-000000000001/entries/query",
    );
    expect(request.body_kind).toBe("json");
  });

  it("REQ-API-001: serializes JSON bodies in the portable Rust layer", async () => {
    const request = await prepareApiRequest(
      "entry.create",
      { space_id: "demo" },
      { id: "entry-1", form: "Note", fields: { Body: "Hello" } },
    );

    expect(request.method).toBe("POST");
    expect(request.body_kind).toBe("json");
    expect(request.headers).toContainEqual({
      name: "content-type",
      value: "application/json",
    });
    expect(JSON.parse(request.body ?? "null")).toEqual({
      id: "entry-1",
      form: "Note",
      fields: { Body: "Hello" },
    });
  });

  it("test_req_sec_012_owner_recovery_protocol_forwards_header", async () => {
    const forceReset = await prepareApiRequest(
      "space.recovery.force_reset",
      { space_id: "team" },
      { principal_id: "01900000-0000-7000-8000-000000000001" },
    );
    expect(forceReset).toMatchObject({
      method: "POST",
      path: "/spaces/team/admin/recovery/force-reset",
      body_kind: "json",
    });
    expect(forceReset.headers).toContainEqual({
      name: "content-type",
      value: "application/json",
    });
    expect(forceReset.headers).not.toContainEqual({
      name: "idempotency-key",
      value: expect.any(String),
    });

    const ownerStart = await prepareApiRequest(
      "auth.recovery.owner_start",
      {},
      { owner_approval_token: "owner-token" },
    );
    expect(ownerStart).toMatchObject({
      method: "POST",
      path: "/auth/recovery/owner/start",
    });

    const ownerFinish = await prepareApiRequest(
      "auth.recovery.owner_finish",
      {},
      {
        challenge_id: "01900000-0000-7000-8000-000000000002",
        credential: { id: "credential" },
      },
    );
    expect(ownerFinish).toMatchObject({
      method: "POST",
      path: "/auth/recovery/owner/finish",
    });
    expect(UGOITE_API_OPERATIONS).toEqual(
      expect.arrayContaining([
        "space.recovery.force_reset",
        "auth.recovery.owner_start",
        "auth.recovery.owner_finish",
      ]),
    );
  });

  it("REQ-API-001: executes JSON protocol operations through the browser adapter", async () => {
    server.use(
      http.get(testApiUrl("/spaces/demo"), ({ request }) => {
        expect(request.headers.get("x-test-header")).toBe("kept");
        return HttpResponse.json({ space_uid: "demo", name: "Demo" });
      }),
      http.post(testApiUrl("/spaces/demo/entries"), async ({ request }) => {
        expect(request.headers.get("content-type")).toBe("application/json");
        expect(await request.json()).toEqual({ id: "entry-1" });
        return HttpResponse.json({ id: "entry-1", revision_id: "rev-1" });
      }),
    );

    await expect(
      protocolFetch(
        "space.get",
        { space_id: "demo" },
        undefined,
        { headers: { "x-test-header": "kept" } },
      ),
    ).resolves.toEqual({ space_uid: "demo", name: "Demo" });

    await expect(
      protocolFetch(
        "entry.create",
        { space_id: "demo" },
        { id: "entry-1" },
      ),
    ).resolves.toEqual({ id: "entry-1", revision_id: "rev-1" });
  });

  it("short-circuits fetch when a signal is aborted during WASM preparation", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      protocolFetch(
        "space.get",
        { space_id: "demo" },
        undefined,
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("uses an AbortError when an aborted signal has no reason", async () => {
    const signal = { aborted: true, reason: undefined } as AbortSignal;
    await expect(
      protocolFetch(
        "space.get",
        { space_id: "demo" },
        undefined,
        { signal },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("passes cancellation through to an in-flight browser fetch", async () => {
    let observedSignal: AbortSignal | undefined;
    server.use(
      http.get(testApiUrl("/spaces/demo"), async ({ request }) => {
        observedSignal = request.signal;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return HttpResponse.json({ space_uid: "demo", name: "Demo" });
      }),
    );
    const controller = new AbortController();
    const request = protocolFetch(
      "space.get",
      { space_id: "demo" },
      undefined,
      { signal: controller.signal },
    );
    for (let attempt = 0; !observedSignal && attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(observedSignal).toBeDefined();
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(observedSignal?.aborted).toBe(true);
  });

  it("REQ-API-001: preserves multipart bodies and returns binary responses", async () => {
    const form = new FormData();
    form.append("file", new Blob(["contents"]), "note.txt");
    server.use(
      http.post(testApiUrl("/spaces/demo/assets"), ({ request }) => {
        expect(request.headers.get("content-type")).toContain(
          "multipart/form-data",
        );
        return HttpResponse.json({ status: "uploaded" });
      }),
      http.get(
        testApiUrl("/spaces/demo/assets/asset-1?form=Note&entry_id=entry-1"),
        () => new HttpResponse("asset bytes", { status: 200 }),
      ),
    );

    await expect(
      protocolFetch(
        "asset.upload",
        { space_id: "demo" },
        undefined,
        { body: form },
      ),
    ).resolves.toEqual({ status: "uploaded" });

    const response = await protocolFetchResponse("asset.read", {
      space_id: "demo",
      asset_id: "asset-1",
      form: "Note",
      entry_id: "entry-1",
    });
    await expect(response.text()).resolves.toBe("asset bytes");
  });

  it("posts JSON capabilities and returns Tool Package bytes", async () => {
    server.use(
      http.post(
        testApiUrl("/spaces/demo/tools/packages/manifest"),
        async ({ request }) => {
          expect(request.headers.get("content-type")).toContain(
            "application/json",
          );
          await expect(request.json()).resolves.toEqual({
            capability: "run-capability",
          });
          return new HttpResponse("package manifest bytes", {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          });
        },
      ),
    );

    const response = await protocolFetchResponse(
      "tool.packages.manifest",
      { space_id: "demo" },
      { jsonBody: { capability: "run-capability" } },
    );
    await expect(response.text()).resolves.toBe("package manifest bytes");
  });

  it("reads a Tool Package blob by its exact Entry revision", async () => {
    server.use(
      http.post(
        testApiUrl("/spaces/demo/tools/packages/revision/blob"),
        async ({ request }) => {
          await expect(request.json()).resolves.toEqual({
            entry_id: "tool-entry",
            revision_id: "tool-revision",
            digest: `sha256:${"a".repeat(64)}`,
          });
          return new HttpResponse("tool entrypoint bytes", {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          });
        },
      ),
    );

    const response = await protocolFetchResponse(
      "tool.packages.revision.blob",
      { space_id: "demo" },
      {
        jsonBody: {
          entry_id: "tool-entry",
          revision_id: "tool-revision",
          digest: `sha256:${"a".repeat(64)}`,
        },
      },
    );
    await expect(response.text()).resolves.toBe("tool entrypoint bytes");
  });

  it("REQ-API-001: exposes protocol errors with stable error-code fallbacks", () => {
    expect(
      new UgoiteApiError({
        kind: "invalid_arguments",
        message: "invalid",
        detail: { code: "from-detail" },
      }).code,
    ).toBe("from-detail");
    expect(
      new UgoiteApiError({
        kind: "invalid_arguments",
        message: "invalid",
        detail: { code: 42 },
        payload: { code: "from-payload" },
      }).code,
    ).toBe("from-payload");
    expect(
      new UgoiteApiError({
        kind: "invalid_arguments",
        message: "invalid",
        detail: null,
        payload: "not-an-object",
      }).code,
    ).toBeUndefined();
  });

  it("REQ-API-001: turns non-success protocol responses into UgoiteApiError", async () => {
    server.use(
      http.get(testApiUrl("/spaces/missing"), () =>
        HttpResponse.json({
          kind: "not_found",
          message: "space not found",
          code: "space_missing",
        }, { status: 404 })),
    );

    await expect(
      protocolFetch("space.get", { space_id: "missing" }),
    ).rejects.toMatchObject({
      name: "UgoiteApiError",
      code: "space_missing",
      status: 404,
    });

    server.use(
      http.get(
        testApiUrl("/spaces/missing/assets/asset-1"),
        () =>
          HttpResponse.json({
            kind: "not_found",
            message: "asset not found",
          }, { status: 404 }),
      ),
    );
    await expect(
      protocolFetchResponse("asset.read", {
        space_id: "missing",
        asset_id: "asset-1",
        form: "Note",
        entry_id: "entry-1",
      }),
    ).rejects.toMatchObject({ name: "UgoiteApiError", status: 404 });
  });

  it.each([
    [new TypeError("connection reset"), "connection reset", "TypeError"],
    ["response stream failed", "response stream failed", "unknown"],
  ])(
    "classifies a failed response-body read as an unknown write outcome (%s)",
    async (readFailure, message, cause) => {
      server.use(
        http.post(
          testApiUrl("/spaces/demo/entries"),
          () => HttpResponse.json({ id: "entry-1", revision_id: "rev-1" }),
        ),
      );
      vi.spyOn(Response.prototype, "text").mockRejectedValueOnce(readFailure);

      await expect(
        protocolFetch("entry.create", { space_id: "demo" }, { id: "entry-1" }),
      ).rejects.toMatchObject({
        name: "UgoiteApiError",
        kind: "transport",
        operation: "entry.create",
        status: 200,
        message,
        detail: { cause },
        mutationOutcome: "unknown",
        mutationCode: "MUTATION_OUTCOME_UNKNOWN",
      });
    },
  );

  it.each([
    [new TypeError("network offline"), "network offline", "TypeError"],
    ["socket closed", "socket closed", "unknown"],
  ])(
    "classifies a failed write fetch as an unknown outcome (%s)",
    async (fetchFailure, message, cause) => {
      vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(fetchFailure);

      await expect(
        protocolFetch("entry.create", { space_id: "demo" }, { id: "entry-1" }),
      ).rejects.toMatchObject({
        name: "UgoiteApiError",
        kind: "transport",
        operation: "entry.create",
        message,
        detail: { cause },
        mutationOutcome: "unknown",
        mutationCode: "MUTATION_OUTCOME_UNKNOWN",
      });
    },
  );
});
