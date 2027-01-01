import { useWindowFakeTimers } from "./helpers/window-fake-timers";
import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import Logs from "../src/pages/Logs";
import { sanitizeLogEvidence } from "../src/pages/log-diagnostics";
import { chooseOption, selectTrigger, selectValue } from "./helpers/custom-select";

let dom: DomHarness;
let testWindow: Window;
const originalFetch = globalThis.fetch;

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

const updatedLog = {
  ...sampleLog,
  requestId: "req-2",
  model: "gpt-updated",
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


function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function installLayoutStubs(win: Window): void {
  const proto = win.HTMLElement.prototype as unknown as HTMLElement;
  Object.defineProperty(proto, "clientHeight", { configurable: true, get() { return 800; } });
  Object.defineProperty(proto, "clientWidth", { configurable: true, get() { return 1200; } });
  Object.defineProperty(proto, "offsetHeight", { configurable: true, get() { return 800; } });
  Object.defineProperty(proto, "offsetWidth", { configurable: true, get() { return 1200; } });
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get() { return 800; } });
  Object.defineProperty(proto, "getBoundingClientRect", {
    configurable: true,
    value() {
      return {
        x: 0, y: 0, top: 0, left: 0, bottom: 800, right: 1200, width: 1200, height: 800,
        toJSON() { return this; },
      };
    },
  });

  class ResizeObserverStub {
    #cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) { this.#cb = cb; }
    observe(target: Element) {
      this.#cb(
        [{
          target,
          contentRect: {
            x: 0, y: 0, top: 0, left: 0, bottom: 800, right: 1200, width: 1200, height: 800,
            toJSON() { return this; },
          },
          borderBoxSize: [],
          contentBoxSize: [],
          devicePixelContentBoxSize: [],
        } as unknown as ResizeObserverEntry],
        this as unknown as ResizeObserver,
      );
    }
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: ResizeObserverStub });
  Object.defineProperty(win, "ResizeObserver", { configurable: true, value: ResizeObserverStub });
}

beforeEach(() => {
  dom = installDom({ url: "http://localhost/#logs", windowGlobals: ["sessionStorage"], saveGlobals: ["ResizeObserver"] });
  testWindow = dom.window;
  useWindowFakeTimers(testWindow);
  installLayoutStubs(testWindow);
  jest.useFakeTimers({ now: 1_700_000_000_000 });
  clearClientResourceStoresForTests();
});

afterEach(async () => {
  jest.useRealTimers();
  try {
    await dom.teardown();
  } finally {
    globalThis.fetch = originalFetch;
    clearClientResourceStoresForTests();
  }
});

async function mountLogs(apiBase = "http://localhost"): Promise<{ root: Root; container: HTMLElement }> {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  let root!: Root;
  await act(async () => {
    root = dom.trackRoot(createRoot(container));
    root.render(
      <LanguageProvider>
        <Logs apiBase={apiBase} />
      </LanguageProvider>,
    );
  });
  // Let virtualizer observe + measure after first paint.
  await act(async () => {
    jest.advanceTimersByTime(0);
    await Promise.resolve();
  });
  return { root, container };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function advanceSilentRefresh(ms = 2000): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += 2000) {
    await act(async () => {
      jest.advanceTimersByTime(Math.min(2000, ms - elapsed));
    });
    await flushMicrotasks();
    await act(async () => {
      jest.advanceTimersByTime(0);
      await Promise.resolve();
    });
  }
}

function clickRetry(container: HTMLElement): void {
  const retry = [...container.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Retry");
  expect(retry).toBeTruthy();
  retry!.click();
}

function expectTableLoaded(container: HTMLElement, model: string): void {
  expect(container.querySelector(".logs-table")).not.toBeNull();
  expect(container.textContent).not.toContain("No requests yet.");
  expect(container.textContent).not.toContain("Could not load request logs.");
  expect(container.textContent).toContain(model);
}

const PROXY_NOW = 1_800_000_000_000;

function visibleRequestIds(container: HTMLElement): string[] {
  return [...container.querySelectorAll(".logs-table tbody .log-reqid")].map(node => node.textContent ?? "");
}

async function changeLogSelect(container: HTMLElement, label: string, value: string): Promise<void> {
  await chooseOption(selectTrigger(container, `.logs-filter-container [role="combobox"][aria-label="${label}"]`), value);
  await flushMicrotasks();
}

function trackFilterClock() {
  const originalSet = window.setInterval.bind(window);
  const originalClear = window.clearInterval.bind(window);
  const live = new Map<number, ReturnType<typeof globalThis.setInterval>>();
  const started: number[] = [];
  const cleared: number[] = [];
  let nextId = -1;
  const setSpy = jest.spyOn(window, "setInterval").mockImplementation((handler, delay, ...args) => {
    if (delay !== 30_000 || typeof handler !== "function") return originalSet(handler, delay, ...args);
    const id = nextId--;
    live.set(id, globalThis.setInterval(() => handler(...args), delay));
    started.push(id);
    return id;
  });
  const clearSpy = jest.spyOn(window, "clearInterval").mockImplementation(id => {
    const timer = id === undefined ? undefined : live.get(id);
    if (timer === undefined) return originalClear(id);
    globalThis.clearInterval(timer);
    live.delete(id!);
    cleared.push(id!);
  });
  return {
    live, started, cleared,
    restore() {
      for (const timer of live.values()) globalThis.clearInterval(timer);
      setSpy.mockRestore();
      clearSpy.mockRestore();
    },
  };
}

function proxyLogEnvelope(generatedAt: unknown, logs: unknown[]) {
  return { generatedAt, timeZone: "UTC", total: logs.length, logs };
}

function cursorLogEnvelope(generatedAt: unknown, logs: unknown[], cursor: string, reset = false) {
  return { ...proxyLogEnvelope(generatedAt, logs), cursor, reset };
}

test("Logs: malformed polls preserve cursor/cache, back off, and explicit retry reads a full snapshot", async () => {
  let failing = false;
  const urls: string[] = [];
  globalThis.fetch = (async input => {
    const url = String(input);
    if (!url.includes("/api/logs")) return jsonResponse({ timeZone: "UTC" });
    urls.push(url);
    if (failing) return jsonResponse({ logs: [], cursor: "poison", reset: "false" });
    return jsonResponse(cursorLogEnvelope(PROXY_NOW, url.includes("cursor=") ? [] : [sampleLog], "good"));
  }) as typeof fetch;
  const { root, container } = await mountLogs();
  try {
    await flushMicrotasks();
    failing = true;
    await advanceSilentRefresh();
    const count = urls.length;
    await advanceSilentRefresh();
    expect(urls).toHaveLength(count);
    await advanceSilentRefresh(14000);
    expect(container.textContent).toContain("Could not load request logs.");
    expect(visibleRequestIds(container)).toEqual(["req-1"]);
    expect(urls.slice(1).every(url => url.includes("cursor=good"))).toBe(true);
    expect(JSON.parse(sessionStorage.getItem("ocx.logs.list.v1:http://localhost")!)).toHaveLength(1);
    failing = false;
    await act(async () => { clickRetry(container); });
    await flushMicrotasks();
    expect(urls.at(-1)).toBe("http://localhost/api/logs?limit=2000&view=summary");
    expectTableLoaded(container, "gpt-test");
  } finally {
    await act(async () => { root.unmount(); });
  }
});

test("Logs: A to B to A and remount start without a cached cursor", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async input => {
    const url = String(input);
    if (!url.includes("/api/logs")) return jsonResponse({ timeZone: "UTC" });
    urls.push(url);
    const name = url.startsWith("http://proxy-a/") ? "a" : "b";
    return jsonResponse(cursorLogEnvelope(PROXY_NOW, url.includes("cursor=") ? [] : [
      { ...sampleLog, requestId: name },
    ], `cursor-${name}`));
  }) as typeof fetch;
  const first = await mountLogs("http://proxy-a");
  try {
    await flushMicrotasks();
    await advanceSilentRefresh();
    expect(urls.at(-1)).toContain("cursor=cursor-a");
    for (const name of ["b", "a"]) {
      const start = urls.length;
      await renderLogsAt(first.root, `http://proxy-${name}`);
      await advanceSilentRefresh();
      expect(urls[start]).toBe(`http://proxy-${name}/api/logs?limit=2000&view=summary`);
      expect(visibleRequestIds(first.container)).toEqual([name]);
    }
  } finally {
    await act(async () => { first.root.unmount(); });
  }
  const start = urls.length;
  const remount = await mountLogs("http://proxy-a");
  try {
    await advanceSilentRefresh();
    expect(urls[start]).toBe("http://proxy-a/api/logs?limit=2000&view=summary");
    expect(visibleRequestIds(remount.container)).toEqual(["a"]);
  } finally {
    await act(async () => { remount.root.unmount(); });
  }
});

async function renderLogsAt(root: Root, apiBase: string): Promise<void> {
  await act(async () => {
    root.render(<LanguageProvider><Logs apiBase={apiBase} /></LanguageProvider>);
  });
  await flushMicrotasks();
}

test("Logs: switching apiBase clears the old proxy anchor for a legacy envelope", async () => {
  const browserNow = PROXY_NOW + 6 * 60 * 60_000;
  const wall = jest.spyOn(Date, "now").mockReturnValue(browserNow);
  const monotonicClock = jest.spyOn(performance, "now").mockReturnValue(1000);
  globalThis.fetch = (async input => {
    const url = String(input);
    if (!url.includes("/api/logs")) return jsonResponse({ timeZone: "UTC" });
    if (url.startsWith("http://proxy-a/")) return jsonResponse(proxyLogEnvelope(PROXY_NOW, [
      { ...sampleLog, requestId: "proxy-a", timestamp: PROXY_NOW - 60_000 },
    ]));
    return jsonResponse({ logs: [
      { ...sampleLog, requestId: "legacy-old", timestamp: browserNow - 20 * 60_000 },
      { ...sampleLog, requestId: "legacy-fresh", timestamp: browserNow - 5 * 60_000 },
    ] });
  }) as typeof fetch;
  let mounted: Awaited<ReturnType<typeof mountLogs>> | undefined;
  try {
    mounted = await mountLogs("http://proxy-a");
    const { root, container } = mounted;
    await flushMicrotasks();
    await changeLogSelect(container, "Time", "15m");
    expect(visibleRequestIds(container)).toEqual(["proxy-a"]);
    await renderLogsAt(root, "http://proxy-b");
    expect(selectValue(selectTrigger(container, '[role="combobox"][aria-label="Time"]'))).toBe("15m");
    expect(visibleRequestIds(container)).toEqual(["legacy-fresh"]);
  } finally {
    try {
      if (mounted) await act(async () => { mounted!.root.unmount(); });
    } finally {
      wall.mockRestore();
      monotonicClock.mockRestore();
    }
  }
});

// The response headers have arrived, but its body reader deliberately ignores abort.
// This reaches the loader's side-effect boundary after the resource-store guard fired.
function delayedLogBody() {
  let resolve!: (body: unknown) => void;
  const body = new Promise<unknown>(done => { resolve = done; });
  const response = jsonResponse({});
  response.json = () => body;
  return { response, resolve };
}

test("Logs: a late body from an aborted old apiBase cannot poison the new proxy clock", async () => {
  const late = delayedLogBody();
  const urls: string[] = [];
  let oldSignal: AbortSignal | undefined;
  let oldRequests = 0;
  const wall = jest.spyOn(Date, "now").mockReturnValue(PROXY_NOW + 6 * 60 * 60_000);
  let monotonic = 1000;
  const monotonicClock = jest.spyOn(performance, "now").mockImplementation(() => monotonic);
  const clock = trackFilterClock();
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (!url.includes("/api/logs")) return jsonResponse({ timeZone: "UTC" });
    urls.push(url);
    if (url.startsWith("http://proxy-a/")) {
      oldRequests++;
      oldSignal = init?.signal ?? undefined;
      return late.response;
    }
    return jsonResponse(cursorLogEnvelope(PROXY_NOW, url.includes("cursor=") ? [] : [
      { ...sampleLog, requestId: "proxy-b", timestamp: PROXY_NOW - 60_000 },
    ], "cursor-b"));
  }) as typeof fetch;
  let mounted: Awaited<ReturnType<typeof mountLogs>> | undefined;
  try {
    mounted = await mountLogs("http://proxy-a");
    const { root, container } = mounted;
    await flushMicrotasks();
    expect(oldRequests).toBe(1);
    await renderLogsAt(root, "http://proxy-b");
    expect(oldSignal?.aborted).toBe(true);
    await changeLogSelect(container, "Time", "15m");
    await changeLogSelect(container, "Model", "gpt-test");
    await changeLogSelect(container, "Provider", "openai");
    await act(async () => { container.querySelector<HTMLInputElement>(".logs-auto-refresh input")!.click(); });
    await flushMicrotasks();
    expect(visibleRequestIds(container)).toEqual(["proxy-b"]);
    await act(async () => { late.resolve(cursorLogEnvelope(PROXY_NOW + 12 * 60 * 60_000, [], "poison", true)); });
    await flushMicrotasks();
    expect(visibleRequestIds(container)).toEqual(["proxy-b"]);
    expect(JSON.parse(sessionStorage.getItem("ocx.logs.list.v1:http://proxy-b")!)).toHaveLength(1);
    await act(async () => { container.querySelector<HTMLInputElement>(".logs-auto-refresh input")!.click(); });
    await advanceSilentRefresh();
    expect(urls.at(-1)).toContain("cursor=cursor-b");
    expect(selectValue(selectTrigger(container, '[role="combobox"][aria-label="Model"]'))).toBe("gpt-test");
    expect(selectValue(selectTrigger(container, '[role="combobox"][aria-label="Provider"]'))).toBe("openai");
    monotonic += 30_000;
    await act(async () => { jest.advanceTimersByTime(30_000); });
    await flushMicrotasks();
    expect(visibleRequestIds(container)).toEqual(["proxy-b"]);
  } finally {
    try {
      if (mounted) await act(async () => { mounted!.root.unmount(); });
    } finally {
      clock.restore();
      wall.mockRestore();
      monotonicClock.mockRestore();
    }
  }
});

test("Logs: aborting an in-flight refresh before pausing cannot replace the accepted clock", async () => {
  const late = delayedLogBody();
  const urls: string[] = [];
  let requests = 0;
  let lateSignal: AbortSignal | undefined;
  const wall = jest.spyOn(Date, "now").mockReturnValue(PROXY_NOW - 6 * 60 * 60_000);
  let monotonic = 1000;
  const monotonicClock = jest.spyOn(performance, "now").mockImplementation(() => monotonic);
  const clock = trackFilterClock();
  globalThis.fetch = (async (input, init) => {
    if (!String(input).includes("/api/logs")) return jsonResponse({ timeZone: "UTC" });
    urls.push(String(input));
    requests++;
    if (requests === 2) {
      lateSignal = init?.signal ?? undefined;
      return late.response;
    }
    return jsonResponse(cursorLogEnvelope(PROXY_NOW, String(input).includes("cursor=") ? [] : [
      { ...sampleLog, requestId: "current", timestamp: PROXY_NOW - 60_000 },
    ], "accepted-cursor"));
  }) as typeof fetch;
  let mounted: Awaited<ReturnType<typeof mountLogs>> | undefined;
  try {
    mounted = await mountLogs();
    const { container } = mounted;
    await flushMicrotasks();
    await changeLogSelect(container, "Time", "15m");
    await advanceSilentRefresh();
    expect(requests).toBe(2);
    await act(async () => { container.querySelector<HTMLInputElement>(".logs-auto-refresh input")!.click(); });
    await flushMicrotasks();
    expect(lateSignal?.aborted).toBe(true);
    const pausedRequests = requests;
    await act(async () => { late.resolve(cursorLogEnvelope(PROXY_NOW + 12 * 60 * 60_000, [], "poison", true)); });
    await flushMicrotasks();
    expect(visibleRequestIds(container)).toEqual(["current"]);
    monotonic += 30_000;
    await act(async () => { jest.advanceTimersByTime(30_000); });
    await flushMicrotasks();
    expect(visibleRequestIds(container)).toEqual(["current"]);
    expect(requests).toBe(pausedRequests);
    await act(async () => { container.querySelector<HTMLInputElement>(".logs-auto-refresh input")!.click(); });
    await advanceSilentRefresh();
    expect(urls.at(-1)).toContain("cursor=accepted-cursor");
  } finally {
    try {
      if (mounted) await act(async () => { mounted!.root.unmount(); });
    } finally {
      clock.restore();
      wall.mockRestore();
      monotonicClock.mockRestore();
    }
  }
});

test("Logs: diagnostics disclosure preserves table and exports only the selected request on click", async () => {
  const requests: string[] = [];
  globalThis.fetch = (async input => {
    const url = String(input); requests.push(url);
    if (url.includes("/export?")) return jsonResponse({ exportSchemaVersion: 1, records: [] });
    return jsonResponse(url.includes("/api/logs") ? [diagnosticLog] : {});
  }) as typeof fetch;
  const create = jest.spyOn(URL, "createObjectURL").mockReturnValue("blob:test-export");
  const revoke = jest.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const downloads: string[] = [];
  const click = jest.spyOn(testWindow.HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { downloads.push(this.download); });
  const { root, container } = await mountLogs();
  try {
    await flushMicrotasks();
    const table = container.querySelector("table")!.textContent;
    await act(async () => { container.querySelector<HTMLButtonElement>(".log-detail-btn")!.click(); });
    const disclosure = container.querySelector("dialog details")!;
    expect(disclosure).not.toBeNull();
    expect(disclosure.hasAttribute("open")).toBe(false);
    const summary = disclosure.querySelector("summary")!;
    expect(summary.textContent).toBe("Diagnostics");
    summary.focus();
    expect(document.activeElement).toBe(summary);
    expect(container.querySelector("table")!.textContent).toBe(table);
    expect(disclosure.querySelector("dl")).toBeNull();
    await openDisclosures(disclosure as HTMLDetailsElement);
    for (const value of ["Raw HTTP status", "200", "Mapped status", "400", "resp-created", "Output before failure", "Terminal source", "Transport phase", "terminal_without_usage", "Truncated", "Not observed"]) expect(disclosure.textContent).toContain(value);
    expect(disclosure.textContent).not.toContain("DO-NOT-RENDER");
    for (const value of ["contextUsageRatioEstimate", "0.375", "closeReason", "body_stall", "policyFallbackOutcome", "failed"]) expect(disclosure.textContent).toContain(value);
    for (const key of Object.keys(forwardedShape)) expect(disclosure.textContent).toContain(key);
    expect(disclosure.textContent).toContain("context.compacted");
    for (const key of ["callerEffort", "configuredEffort", "configuredEffortSource", "callerServiceTier", "configuredServiceTier"]) expect(disclosure.textContent).toContain(key);
    expect(requests.some(url => url.includes("/export?"))).toBe(false);
    const button = [...disclosure.querySelectorAll("button")].find(el => el.textContent === "Download support bundle")!;
    await act(async () => { button.click(); });
    await flushMicrotasks();
    expect(requests.filter(url => url.includes("/export?"))).toEqual(["http://localhost/api/transaction-diagnostics/export?requestId=req%2Fselected%3F"]);
    expect(downloads).toEqual(["transaction-diagnostics.json"]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith("blob:test-export");
    expect(container.querySelector("dialog")).not.toBeNull();
  } finally { await act(async () => { root.unmount(); }); create.mockRestore(); revoke.mockRestore(); click.mockRestore(); }
});

test("Logs: failed export keeps details open and shows a localized error", async () => {
  globalThis.fetch = (async input => String(input).includes("/export?")
    ? jsonResponse({ error: "private error" }, 503)
    : jsonResponse(String(input).includes("/api/logs") ? [diagnosticLog] : {})) as typeof fetch;
  const { root, container } = await mountLogs();
  try {
    await flushMicrotasks();
    await act(async () => { container.querySelector<HTMLButtonElement>(".log-detail-btn")!.click(); });
    await openDisclosures(container.querySelector<HTMLDetailsElement>("dialog .log-diagnostics")!);
    const button = [...container.querySelectorAll<HTMLButtonElement>("dialog button")].find(el => el.textContent === "Download support bundle");
    expect(button).toBeDefined();
    await act(async () => { button!.click(); });
    await flushMicrotasks();
    expect(container.querySelector("dialog [role=alert]")?.textContent).toBe("Could not download the support bundle. Try again.");
    expect(container.querySelector("dialog")).not.toBeNull();
    expect(button!.disabled).toBe(false);
  } finally { await act(async () => { root.unmount(); }); }
});


async function openDisclosures(element: HTMLDetailsElement): Promise<void> {
  await act(async () => { element.open = true; element.dispatchEvent(new testWindow.Event("toggle")); });
  for (const child of element.querySelectorAll<HTMLDetailsElement>("details")) {
    if (!child.open) await openDisclosures(child);
  }
}

test("Logs: summary opens full details on demand without mounting hidden raw JSON", async () => {
  let finish!: (response: Response) => void;
  const requests: string[] = [];
  globalThis.fetch = (async input => {
    const url = String(input); requests.push(url);
    if (url.includes("/api/logs/detail?")) return new Promise<Response>(resolve => { finish = resolve; });
    if (url.includes("/api/logs?")) return jsonResponse([{ ...sampleLog, detailAvailable: true }]);
    return jsonResponse({});
  }) as typeof fetch;
  const { root, container } = await mountLogs();
  try {
    expect(requests.filter(url => url.includes("/detail?")).length).toBe(0);
    await act(async () => container.querySelector<HTMLButtonElement>(".log-detail-btn")!.click());
    expect(container.querySelector("dialog [role=status]")?.textContent).toBe("Loading…");
    expect(container.querySelector("dialog .log-diagnostics")).toBeNull();
    expect(container.querySelector("dialog .log-detail-raw")).toBeNull();
    await act(async () => finish(jsonResponse({ ...diagnosticLog, requestId: sampleLog.requestId })));
    expect(requests.filter(url => url.includes("/detail?"))).toEqual(["http://localhost/api/logs/detail?requestId=req-1"]);
    expect(container.querySelector("dialog [role=status]")).toBeNull();
    const raw = container.querySelector<HTMLDetailsElement>("dialog .log-detail-raw")!;
    expect(raw.querySelector("pre")).toBeNull();
    await act(async () => { raw.open = true; raw.dispatchEvent(new testWindow.Event("toggle")); });
    expect(raw.querySelector("pre")!.textContent).toContain("tx-selected");
    expect(raw.textContent).not.toContain("DO-NOT-RENDER");
    await act(async () => { raw.open = false; raw.dispatchEvent(new testWindow.Event("toggle")); });
    expect(raw.querySelector("pre")).toBeNull();
  } finally { await act(async () => root.unmount()); }
});

test("Logs: attempt details render exact reasoning wire values without legacy placeholders", async () => {
  const attemptsLog = {
    ...sampleLog,
    inboundTransport: "websocket",
    upstreamTransport: "mixed",
    accountLogLabel: "main",
    requestedEffort: "max->high",
    effectiveEffort: "high",
    reasoningWireField: "reasoning_effort",
    reasoningWireValue: "high",
    attempts: [
      {
        ordinal: 1,
        provider: "budget-provider",
        model: "budget-model",
        adapter: "openai-chat",
        status: 503,
        durationMs: 10,
        sendCount: 1,
        recoveryKinds: [],
        usageStatus: "unreported",
        upstreamTransport: "http",
        accountLogLabel: "pabc123",
        requestedEffort: "minimal",
        effectiveEffort: "low",
        reasoningWireField: "thinking_budget",
        reasoningWireValue: 0,
      },
      {
        ordinal: 2,
        provider: "toggle-provider",
        model: "toggle-model",
        adapter: "openai-chat",
        status: 503,
        durationMs: 11,
        sendCount: 1,
        recoveryKinds: [],
        usageStatus: "unreported",
        upstreamTransport: "websocket",
        accountLogLabel: "pdeadbe",
        requestedEffort: "high",
        effectiveEffort: "enabled",
        reasoningWireField: "thinking.type",
        reasoningWireValue: "enabled",
      },
      {
        ordinal: 3,
        provider: "legacy-provider",
        model: "legacy-model",
        adapter: "openai-chat",
        status: 200,
        durationMs: 12,
        sendCount: 1,
        recoveryKinds: [],
        usageStatus: "unreported",
      },
    ],
  };
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes("/api/codex-auth/accounts")) {
      return jsonResponse({ accounts: [{ isMain: false, logLabel: "pabc123", alias: "Work" }] });
    }
    if (!url.includes("/api/logs")) return new Response(null, { status: 404 });
    return jsonResponse([attemptsLog]);
  }) as typeof fetch;

  const { root, container } = await mountLogs();
  await flushMicrotasks();
  const overviewReasoning = container.querySelector<HTMLElement>(".log-reasoning-cell");
  expect(overviewReasoning?.textContent).toContain("max → high");
  expect(overviewReasoning?.textContent).not.toContain("max → high → high");
  // The wire field left the table cell (it repeated the label and overflowed the column);
  // it stays on the cell title and in the attempt rows below.
  expect(overviewReasoning?.textContent).not.toContain("reasoning_effort=high");
  expect(overviewReasoning?.getAttribute("title")).toBe("reasoning_effort=high");
  await act(async () => {
    container.querySelector<HTMLButtonElement>(".log-detail-btn")!.click();
  });

  const rows = [...container.querySelectorAll<HTMLTableRowElement>(".log-detail-attempts tbody tr")];
  expect(rows).toHaveLength(3);
  const basic = container.querySelector<HTMLElement>(".log-detail-section")!;
  expect(basic.textContent).toContain("Client transport");
  expect(basic.textContent).toContain("WebSocket");
  expect(basic.textContent).toContain("Upstream transport");
  expect(basic.textContent).toContain("HTTP + WebSocket");
  expect(basic.textContent).toContain("Account");
  expect(basic.textContent).toContain("Main");
  expect(rows[0]?.textContent).toContain("minimal → low (thinking_budget=0)");
  expect(rows[0]?.textContent).toContain("HTTP");
  expect(rows[0]?.textContent).toContain("Work (pabc123)");
  expect(rows[1]?.textContent).toContain("high → enabled (thinking.type=enabled)");
  expect(rows[1]?.textContent).toContain("WebSocket");
  expect(rows[1]?.textContent).toContain("pdeadbe");
  expect(rows[2]?.textContent).toContain("legacy-model");
  expect(rows[2]?.textContent).toContain("Not recorded");
  expect(rows[2]?.querySelectorAll("br")).toHaveLength(2);
  expect(rows[2]?.textContent).not.toContain("undefined");

  await act(async () => { root.unmount(); });
});


test("Logs: a rich history seed is parsed once across filter renders and empty polls", async () => {
  const rows = Array.from({ length: 1200 }, (_, index) => ({
    ...diagnosticLog, requestId: `rich-${index}`, timestamp: sampleLog.timestamp + index,
  }));
  const rawSeed = JSON.stringify(rows);
  sessionStorage.setItem("ocx.logs.list.v1:http://localhost", rawSeed);
  const originalParse = JSON.parse;
  let seedParses = 0;
  const parse = spyOn(JSON, "parse").mockImplementation((text, reviver) => {
    if (text === rawSeed) seedParses++;
    return originalParse(text, reviver);
  });
  let first = true;
  globalThis.fetch = (async input => {
    if (!String(input).includes("/api/logs")) return jsonResponse({ timeZone: "UTC" });
    const incoming = first ? rows : [];
    first = false;
    return jsonResponse(cursorLogEnvelope(PROXY_NOW, incoming, "rich"));
  }) as typeof fetch;
  const { root, container } = await mountLogs();
  try {
    await changeLogSelect(container, "Model", "gpt-test");
    await changeLogSelect(container, "Model", "");
    await advanceSilentRefresh();
    expect(seedParses).toBe(1);
    expect(container.textContent).not.toContain("DO-NOT-RENDER");
  } finally {
    parse.mockRestore();
    await act(async () => { root.unmount(); });
  }
});

test("Logs: an unchanged delta does not serialize or write the retained history", async () => {
  let first = true;
  globalThis.fetch = (async input => {
    if (!String(input).includes("/api/logs")) return jsonResponse({ timeZone: "UTC" });
    const incoming = first ? [diagnosticLog] : [];
    first = false;
    return jsonResponse(cursorLogEnvelope(PROXY_NOW, incoming, "same"));
  }) as typeof fetch;
  const { root, container } = await mountLogs();
  const stringify = spyOn(JSON, "stringify");
  const write = spyOn(sessionStorage, "setItem");
  try {
    await advanceSilentRefresh();
    expect(write.mock.calls.filter(([key]) => key === "ocx.logs.list.v1:http://localhost")).toHaveLength(0);
    expect(stringify.mock.calls.filter(([value]) => value?.requestId === diagnosticLog.requestId
      || (Array.isArray(value) && value.some(row => row?.requestId === diagnosticLog.requestId)))).toHaveLength(0);
    expect(visibleRequestIds(container)).toEqual([diagnosticLog.requestId]);
  } finally {
    stringify.mockRestore();
    write.mockRestore();
    await act(async () => { root.unmount(); });
  }
});

test("Logs: a large legacy history caches a bounded tail with complete evidence", async () => {
  const rows = Array.from({ length: 1200 }, (_, index) => ({
    ...sampleLog, requestId: `legacy-${index}`, timestamp: sampleLog.timestamp + index,
    model: index === 0 ? "older-model" : sampleLog.model,
    diagnostics: {
      schemaVersion: 1, diagnosticCaptureVersion: 1, transactionId: `tx-${index}`,
      recordKind: "request", receivedAt: sampleLog.timestamp, timestampSource: "proxy_wall_clock",
      correlationSource: "upstream", correlationConfidence: "direct", retentionClass: "usage_ledger",
      redactionVersion: 1, redactionApplied: true, captureTruncated: false, droppedDiagnosticEventCount: 0,
      events: diagnosticLog.diagnostics.events, fieldAvailability: diagnosticLog.diagnostics.fieldAvailability,
    },
  }));
  globalThis.fetch = (async input => String(input).includes("/api/logs")
    ? jsonResponse(rows) : jsonResponse({ timeZone: "UTC" })) as typeof fetch;
  const { root, container } = await mountLogs();
  try {
    const cached = JSON.parse(sessionStorage.getItem("ocx.logs.list.v1:http://localhost")!);
    expect(cached).toHaveLength(100);
    expect(cached[0].requestId).toBe("legacy-1100");
    expect(cached.at(-1)).toEqual(sanitizeLogEvidence(rows.at(-1)!));
    // Bounding only the persisted seed must not remove older live rows.
    await changeLogSelect(container, "Model", "older-model");
    expect(visibleRequestIds(container)).toEqual(["legacy-0"]);
  } finally {
    await act(async () => { root.unmount(); });
  }
});

test("Logs: oversized evidence clears the old seed while current rows remain available", async () => {
  const key = "ocx.logs.list.v1:http://localhost";
  sessionStorage.setItem(key, JSON.stringify([sampleLog]));
  const row = {
    ...diagnosticLog,
    diagnostics: {
      ...diagnosticLog.diagnostics,
      events: Array.from({ length: 64 }, (_, index) => ({
        eventSequence: index + 1, type: "response.created", at: sampleLog.timestamp,
        source: "upstream", responseId: "r".repeat(500), eventId: "e".repeat(500),
      })),
    },
  };
  globalThis.fetch = (async input => String(input).includes("/api/logs")
    ? jsonResponse(Array.from({ length: 100 }, (_, index) => ({ ...row, requestId: `large-${index}` })))
    : jsonResponse({ timeZone: "UTC" })) as typeof fetch;
  const { root, container } = await mountLogs();
  try {
    expect(sessionStorage.getItem(key) === null).toBe(true);
    expect(visibleRequestIds(container)).toContain("large-99");
    expect(container.textContent).not.toContain("Could not load request logs.");
  } finally {
    await act(async () => { root.unmount(); });
  }
});
