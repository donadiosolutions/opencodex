import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleResponsesCompact } from "../../src/server/responses";
import { clearCompactHandoffRoutesForTests } from "../../src/server/responses/compact";
import { redactBufferedCompactError } from "../../src/server/responses/compact-response-body";
import { createOutboundCredentialMask } from "../../src/server/responses/terminal-error-redaction";
import { REDACTED_SECRET } from "../../src/lib/redact";
import { getDefaultConfig } from "../../src/config";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const fetchBefore = globalThis.fetch;
const homeBefore = process.env.OPENCODEX_HOME;
let home: string;
let release: (() => void) | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-compact-configured-headers-"));
  process.env.OPENCODEX_HOME = home;
  release = acquireOwnedSpendHome();
  clearCompactHandoffRoutesForTests();
});
afterEach(() => {
  globalThis.fetch = fetchBefore;
  release?.();
  clearCompactHandoffRoutesForTests();
  if (homeBefore === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = homeBefore;
  removeTreeWithRetry(home);
});

const configured = { "openai-beta": "configured-beta", traceparent: "00-configured-trace-01", "x-configured": "kept" };

async function compactHeaders(model: string): Promise<Headers> {
  const settings = getDefaultConfig();
  delete settings.compactionRouting;
  settings.defaultProvider = "openai";
  settings.providers = {
    openai: { adapter: "openai-responses", authMode: "forward", codexAccountMode: "direct",
      baseUrl: "https://chatgpt.com/backend-api/codex", headers: configured },
    "openai-apikey": { adapter: "openai-responses", authMode: "key", apiKey: "fixture-key",
      baseUrl: "https://api.openai.com/v1", headers: configured },
  };
  const sent: Headers[] = [];
  globalThis.fetch = (async (_url, init) => {
    sent.push(new Headers(init?.headers));
    return Response.json({ output: [{ type: "compaction", encrypted_content: "compact-opaque" }] });
  }) as typeof fetch;
  const req = new Request("http://localhost/v1/responses/compact", {
    method: "POST",
    headers: { "content-type": "application/json", "openai-beta": "caller-beta",
      authorization: `Bearer ${fakeChatGptJwt({ chatgpt_account_id: "fixture-account" })}` },
    body: JSON.stringify({ model, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }),
  });
  const response = await handleResponsesCompact(req, settings, { model: "", provider: "" });
  expect(response.status).toBe(200);
  expect(sent).toHaveLength(1);
  return sent[0]!;
}

test("an API-key compact request carries every configured header", async () => {
  const headers = await compactHeaders("openai-apikey/gpt-6-luna");
  expect(headers.get("openai-beta")).toBe("configured-beta");
  expect(headers.get("traceparent")).toBe("00-configured-trace-01");
  expect(headers.get("x-configured")).toBe("kept");
  expect(headers.get("authorization")).toBe("Bearer fixture-key");
});

test("a Codex-selected compact request keeps the selection's forwarded headers", async () => {
  const headers = await compactHeaders("gpt-6-luna");
  expect(headers.get("openai-beta")).toBe("caller-beta");
  expect(headers.get("traceparent")).toBeNull();
  expect(headers.get("x-configured")).toBe("kept");
});

test("Compact error redaction retains status, retry advice, and the error envelope", async () => {
  const fixtureValue = "compact-fixture-header-value";
  const mask = createOutboundCredentialMask({ "x-fixture-secret": fixtureValue });
  const message = `Diagnostic value: ${fixtureValue}`;
  const payload = { error: { code: "rate_limit_exceeded", message } };
  const original = Response.json(payload, { status: 429, headers: { "retry-after": "15" } });
  const response = redactBufferedCompactError(original, JSON.stringify(payload), mask);
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("15");
  expect(await response.json()).toEqual({ error: { ...payload.error, message: `Diagnostic value: ${REDACTED_SECRET}` } });
});

test("Compact error redaction leaves successful response bytes with the serving response", () => {
  const response = new Response(' { "output": [] } ');
  expect(redactBufferedCompactError(response, "", () => { throw new Error("unexpected mask"); })).toBe(response);
});
