import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import CodexAccountPool from "../src/components/CodexAccountPool";
import type { CodexAccountEntry, CodexAccountPoolController } from "../src/hooks/useCodexAccountPool";
import { LanguageProvider } from "../src/i18n/provider";

let dom: DomHarness;
let win: Window;
let host: HTMLElement;
let root: Root | null = null;

const account: CodexAccountEntry = {
  id: "pool-1",
  email: "pool@example.test",
  isMain: false,
  paused: false,
  priority: 0,
  autoSwitchThresholdOverride: null,
  hasCredential: true,
  quota: null,
};

function makeController(overrides: Partial<CodexAccountPoolController> = {}): CodexAccountPoolController {
  return {
    accounts: [
      { id: "main", email: "main@example.test", isMain: true, paused: false, priority: 0, hasCredential: true, quota: null },
      account,
    ],
    activeId: null,
    loadState: "ready",
    switchingId: null,
    pauseUpdatingId: null,
    priorityUpdatingId: null,
    autoSwitchUpdatingId: null,
    creditsAfterLimitUpdatingId: null,
    pausingExhausted: false,
    activeNeedsReauth: false,
    activePinnedId: null,
    refreshing: false,
    refreshFailed: false,
    initialLoading: false,
    load: async () => true,
    switchAccount: async () => ({ ok: true, activeId: null }),
    setAccountPaused: async () => ({ ok: true }),
    setAccountPriority: async () => ({ ok: true }),
    setAccountAutoSwitchThreshold: async () => ({ ok: true }),
    setAccountCreditsAfterLimit: async () => ({ ok: true }),
    setAllCreditsAfterLimit: async () => ({ ok: true }),
    pauseExhaustedAccounts: async () => ({ ok: true, pausedCount: 0 }),
    saveAlias: async () => ({ ok: true }),
    removeAccount: async () => ({ ok: true }),
    syncAfterAccountAdded: async () => ({ ok: true }),
    pauseRefresh: () => ({ __brand: "codex-pool-pause" }) as never,
    resumeRefresh: () => {},
    subscribeLoadObserver: () => () => {},
    readLastThreshold: () => undefined,
    readLastActive: () => undefined,
    ...overrides,
  };
}

beforeEach(() => {
  dom = installDom({ navigatorLanguage: "en-US", saveGlobals: ["fetch"], createHost: true });
  win = dom.window;
  host = dom.host;
  dom.setFetch((async () => Response.json({ accounts: [], activeCodexAccountId: null, autoSwitchThreshold: 80 })) as typeof fetch);
});

afterEach(async () => {
  try {
    await dom.unmount(root);
    root = null;
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  } finally {
    await dom.teardown();
  }
});

async function mountPool(controller: CodexAccountPoolController) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <CodexAccountPool apiBase="" controller={controller} />
      </LanguageProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
}

test("editing a pool account alias uses an in-page dialog", async () => {
  const saved: Array<{ id: string; alias: string }> = [];
  await mountPool(makeController({
    accounts: [
      { id: "main", email: "main@example.test", isMain: true, paused: false, priority: 0, hasCredential: true, quota: null },
      { ...account, alias: "Existing alias" },
    ],
    saveAlias: async (id, alias) => {
      saved.push({ id, alias });
      return { ok: true };
    },
  }));

  const trigger = [...host.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => button.textContent?.trim() === "Edit alias");
  expect(trigger).toBeTruthy();
  expect(trigger?.getAttribute("aria-haspopup")).toBe("dialog");
  trigger!.focus();

  await act(async () => {
    trigger!.click();
    await Promise.resolve();
  });

  const dialog = win.document.querySelector<HTMLDialogElement>("dialog");
  expect(dialog?.open).toBe(true);
  expect(dialog?.querySelector("h3")?.textContent).toBe("Edit alias");
  const input = dialog?.querySelector<HTMLInputElement>("input");
  expect(input?.value).toBe("Existing alias");
  expect(dialog?.querySelector(`label[for="${input?.id}"]`)?.textContent).toBe("Display name (leave empty to clear)");

  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, "Renamed account");
    input!.dispatchEvent(new win.Event("input", { bubbles: true }));
    dialog!.querySelector<HTMLFormElement>("form")!
      .dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });

  expect(saved).toEqual([{ id: "pool-1", alias: "Renamed account" }]);
  expect(win.document.querySelector("dialog")).toBeNull();
  expect(win.document.activeElement).toBe(trigger);
});

test("canceling a pool account alias edit never calls the controller", async () => {
  let saves = 0;
  await mountPool(makeController({
    saveAlias: async () => {
      saves += 1;
      return { ok: true };
    },
  }));

  const trigger = [...host.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => button.textContent?.trim() === "Edit alias")!;
  await act(async () => { trigger.click(); await Promise.resolve(); });
  const dialog = win.document.querySelector<HTMLDialogElement>("dialog")!;
  const cancel = [...dialog.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => button.textContent?.trim() === "Cancel")!;
  await act(async () => { cancel.click(); await Promise.resolve(); });

  expect(saves).toBe(0);
  expect(win.document.querySelector("dialog")).toBeNull();
});
