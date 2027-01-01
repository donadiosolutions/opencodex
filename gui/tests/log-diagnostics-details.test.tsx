import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { LogDiagnosticsDetails } from "../src/pages/log-diagnostics-details";
import { parseAttemptEvidence, parseLogDiagnostics, sanitizeLogEvidence } from "../src/pages/log-diagnostics";

const globals = ["document", "window", "navigator", "localStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: unknown[];
let win: Window;
let root: Root;
let container: HTMLElement;
const originalFetch = globalThis.fetch;
const diagnostics = {
  schemaVersion: 1, diagnosticCaptureVersion: 1, transactionId: "tx-selected", recordKind: "request",
  receivedAt: 1000, timestampSource: "proxy_wall_clock", retentionClass: "usage_ledger",
  redactionVersion: 1, correlationSource: "proxy", correlationConfidence: "direct",
  captureTruncated: false, redactionApplied: true, droppedDiagnosticEventCount: 0,
  httpStatus: 200, fieldAvailability: { usageSource: { status: "not_observed", source: "upstream" } },
  events: Array.from({ length: 64 }, (_, i) => ({ eventSequence: i + 1, at: 1000 + i,
    type: "response.created", source: "upstream", responseId: `response-${i}` })),
};
const attempts = Array.from({ length: 64 }, (_, i) => ({ attemptId: `attempt-${i}`, ordinal: i + 1,
  sends: Array.from({ length: 16 }, (_, j) => ({ sendId: `send-${i}-${j}`, sendOrdinal: j + 1, startedAt: 1000 })) }));

beforeEach(async () => {
  previous = globals.map(key => Reflect.get(globalThis, key));
  win = new Window({ url: "http://localhost" });
  globals.forEach(key => Object.defineProperty(globalThis, key, { configurable: true,
    value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : Reflect.get(win, key) }));
  container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  globalThis.fetch = originalFetch;
  win.close();
  globals.forEach((key, i) => Object.defineProperty(globalThis, key, { configurable: true, value: previous[i] }));
});
async function mount(evidence: unknown = diagnostics, sends: unknown = attempts) {
  await act(async () => root.render(<LanguageProvider><LogDiagnosticsDetails diagnostics={evidence}
    attempts={sends} requestId="req/selected?" apiBase="http://localhost" /></LanguageProvider>));
}
async function toggle(element: HTMLDetailsElement, open = true) {
  await act(async () => {
    element.open = open;
    element.dispatchEvent(new win.Event("toggle"));
  });
}
function disclosure(text: string) {
  return [...container.querySelectorAll("summary")].find(summary => summary.textContent?.startsWith(text))!.parentElement as HTMLDetailsElement;
}

test("closed diagnostics does not traverse evidence or mount hidden fields", async () => {
  let reads = 0;
  await mount({ get schemaVersion() { reads++; return 1; } }, [{ get attemptId() { reads++; return "attempt"; } }]);
  expect(reads).toBe(0);
  expect(container.querySelectorAll("dl, button").length).toBe(0);
});

test("opening diagnostics preserves fields and availability while bounding large hidden collections", async () => {
  await mount();
  await toggle(disclosure("Diagnostics"));
  expect(container.textContent).toContain("tx-selected");
  expect(container.textContent).toContain("Not observed");
  expect(container.textContent).not.toContain("response-0");
  expect(container.textContent).not.toContain("send-0-0");
  expect(container.querySelectorAll("*").length).toBeLessThan(250);
  await toggle(disclosure("Diagnostics"), false);
  expect(container.querySelectorAll("dl, button").length).toBe(0);
});

test("event and attempt disclosures expose selected evidence and unmount it on collapse", async () => {
  await mount();
  await toggle(disclosure("Diagnostics"));
  await toggle(disclosure("Lifecycle"));
  expect(container.textContent).not.toContain("response-0");
  const event = disclosure("response.created");
  await toggle(event);
  expect(container.textContent).toContain("response-0");
  await toggle(event, false);
  expect(container.textContent).not.toContain("response-0");
  await toggle(disclosure("Attempts"));
  await toggle(disclosure("Attempts and sends · 1"));
  const attempt = disclosure("send-0-0");
  expect(attempt.querySelector("dl")).toBeNull();
  await toggle(attempt);
  expect(attempt.textContent).toContain("attempt-0");
  expect(attempt.textContent).toContain("startedAt");
});

test("export targets only selected request and retains busy and failure feedback", async () => {
  let resolve!: (response: Response) => void;
  const requests: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL) => {
    requests.push(String(input));
    return new Promise<Response>(done => { resolve = done; });
  }) as typeof fetch;
  await mount();
  expect(requests).toEqual([]);
  await toggle(disclosure("Diagnostics"));
  const button = container.querySelector("button")!;
  await act(async () => button.click());
  expect(button.disabled).toBe(true);
  expect(requests).toEqual(["http://localhost/api/transaction-diagnostics/export?requestId=req%2Fselected%3F"]);
  await act(async () => resolve(new Response("failed", { status: 500 })));
  expect(button.disabled).toBe(false);
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  expect(disclosure("Diagnostics").open).toBe(true);
});

const sampleLog = {
  requestId: "req-1",
  timestamp: 1_700_000_000_000,
  model: "gpt-test",
  provider: "openai",
  status: 200,
  durationMs: 42,
  usageStatus: "reported",
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  displayMetrics: {
    tokPerSecond: { kind: "unavailable", reason: "invalid_duration" },
    cost: { kind: "unavailable", reason: "price_unmatched" },
  },
};

const forwardedShape = {
  forwardedInputItemCount: 9, forwardedConversationItemCount: 9, forwardedMessageCount: 3,
  forwardedToolDefinitionCount: 1, forwardedToolCallCount: 2, forwardedToolResultCount: 2,
  forwardedReasoningItemCount: 1, forwardedEncryptedItemCount: 1, forwardedImageCount: 1,
  forwardedAudioCount: 0, forwardedFileCount: 0, forwardedAttachmentBytes: 128,
  forwardedToolResultBytes: 512, forwardedLargestToolResultBytes: 320,
};
const settingsEvidence = { callerEffort: "low", configuredEffort: "high", configuredEffortSource: "model" };
const sendEvidence = {
  sendId: "send-settings", sendOrdinal: 1, startedAt: sampleLog.timestamp,
  callerEffort: "low", configuredEffort: "high", callerServiceTier: "auto", configuredServiceTier: "priority",
};

const diagnosticLog = {
  ...sampleLog, requestId: "req/selected?", status: 400,
  attempts: [{ attemptId: "attempt-settings", ordinal: 1, sendCount: 1, sends: [sendEvidence],
    provider: "openai", model: "gpt-test", adapter: "openai-responses", status: 400,
    durationMs: 42, recoveryKinds: [], usageStatus: "unreported" }],
  diagnostics: {
    schemaVersion: 1, diagnosticCaptureVersion: 1, transactionId: "tx-selected",
    recordKind: "request", receivedAt: sampleLog.timestamp, timestampSource: "proxy_wall_clock",
    correlationSource: "upstream", correlationConfidence: "direct", retentionClass: "usage_ledger",
    redactionVersion: 1, redactionApplied: true, captureTruncated: true, droppedDiagnosticEventCount: 2,
    httpStatus: 200, terminalMappedStatus: 400, upstreamResponseId: "resp-created",
    outputDeliveredBeforeFailure: true, terminalSource: "upstream", transportPhase: "mid_stream",
    usageMissingReason: "terminal_without_usage", inputItemCount: 3,
    contextUsageRatioEstimate: 0.375, closeReason: "body_stall", policyFallbackOutcome: "failed",
    ...forwardedShape,
    ...settingsEvidence,
    events: [{ eventSequence: 1, type: "response.created", at: sampleLog.timestamp,
      source: "upstream", responseId: "resp-created", rawBody: "DO-NOT-RENDER" },
      { eventSequence: 2, type: "context.compacted", at: sampleLog.timestamp + 1, source: "proxy" }],
    fieldAvailability: { usageSource: { status: "not_observed", source: "upstream" },
      forwardedImageCount: { status: "observed", source: "adapter" },
      contextUsageRatioEstimate: { status: "derived", source: "derived" } },
    rawBody: "DO-NOT-RENDER",
  },
};


test("Logs: strict diagnostic projection survives cache round trips without unknown or malformed fields", () => {
  const input = { ...diagnosticLog, diagnostics: { ...diagnosticLog.diagnostics,
    derivedFields: ["httpStatus", { secret: "hidden" }],
    outputItemCountsByType: { message: 3, broken: "hidden" },
    toolCallCount: { secret: "hidden" },
    fieldAvailability: { ...diagnosticLog.diagnostics.fieldAvailability, rawBody: { status: "observed" } },
  } };
  const once = sanitizeLogEvidence(input);
  const twice = sanitizeLogEvidence(once);
  expect(twice).toEqual(once);
  const parsed = parseLogDiagnostics(twice.diagnostics)!;
  expect(parsed.fields["derivedFields.0"]).toBe("httpStatus");
  expect(parsed.fields["outputItemCountsByType.message"]).toBe(3);
  expect(parsed.fields.contextUsageRatioEstimate).toBe(0.375);
  expect(parsed.fields.closeReason).toBe("body_stall");
  expect(parsed.fields.policyFallbackOutcome).toBe("failed");
  expect(parsed.fields).toMatchObject(forwardedShape);
  expect(parsed.fields).toMatchObject(settingsEvidence);
  expect(parseAttemptEvidence(twice.attempts)).toEqual([{ attemptId: "attempt-settings", ordinal: 1, sendCount: 1,
    provider: "openai", model: "gpt-test", adapter: "openai-responses", status: 400, ...sendEvidence }]);
  expect(parsed.events[1]).toEqual({ eventSequence: 2, type: "context.compacted", at: sampleLog.timestamp + 1, source: "proxy" });
  expect(parsed.availability.forwardedImageCount).toEqual({ status: "observed", source: "adapter" });
  expect(parsed.availability.contextUsageRatioEstimate).toEqual({ status: "derived", source: "derived" });
  expect(parsed.fields.toolCallCount).toBeUndefined();
  expect(parsed.availability.rawBody).toBeUndefined();
  expect(JSON.stringify(twice)).not.toContain("DO-NOT-RENDER");
  expect(JSON.stringify(twice)).not.toContain("hidden");
  for (const invalid of [null, [], { ...diagnosticLog.diagnostics, schemaVersion: 2 }, { ...diagnosticLog.diagnostics, receivedAt: NaN }]) expect(parseLogDiagnostics(invalid)).toBeUndefined();
});

test("Logs: newly supported telemetry still rejects malformed values and unknown enums", () => {
  const parsed = parseLogDiagnostics({ ...diagnosticLog.diagnostics,
    contextUsageRatioEstimate: -1, forwardedImageCount: NaN, forwardedAudioCount: "0",
    forwardedFileCount: { privatePayload: "hidden" }, closeReason: "unknown-close",
    policyFallbackOutcome: "unknown-outcome",
    events: [{ eventSequence: 2, type: "context.compacted", at: -1, source: "proxy" }],
  })!;
  for (const key of ["contextUsageRatioEstimate", "forwardedImageCount", "forwardedAudioCount", "forwardedFileCount", "closeReason", "policyFallbackOutcome"]) expect(parsed.fields[key]).toBeUndefined();
  expect(parsed.events).toEqual([]);
});

test("Logs: attempt evidence retains timing and transport and drops malformed sends", () => {
  const evidence = parseAttemptEvidence([{ ordinal: 2, attemptId: "attempt-2", attemptStartedAt: 10,
    attemptEndedAt: 40, upstreamTransport: "http", sendCount: 2,
    sends: [{ sendId: "send-1", sendOrdinal: 1, startedAt: 12, httpStatus: 200 },
      { sendId: "bad", sendOrdinal: 0, startedAt: 15, rawBody: "hidden" }] }]);
  expect(evidence).toEqual([{ ordinal: 2, attemptId: "attempt-2", attemptStartedAt: 10,
    attemptEndedAt: 40, upstreamTransport: "http", sendCount: 2,
    sendId: "send-1", sendOrdinal: 1, startedAt: 12, httpStatus: 200 }]);
});
