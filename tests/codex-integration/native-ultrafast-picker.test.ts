/**
 * Native Ultrafast in the Codex speed picker.
 *
 * The switch alone cannot grant native account entitlement. Catalog writers leave native
 * choices to authenticated account projection; request forwarding requires the same roster
 * evidence. The standalone descriptor helper retains its own provenance contract.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../helpers/repo-root";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";
import type { RawEntry } from "../../src/codex/catalog/parsing";
import { buildCatalogEntriesFromObservedState, mergeCatalogEntriesFromObservedState, type ObservedCatalogMergeInput } from "../../src/codex/catalog/build-entries";
import { applyNativeUltraFastTier, NATIVE_ULTRAFAST_SERVICE_TIER } from "../../src/codex/catalog/native-ultrafast";
import type { RequestLogContext } from "../../src/server/request-log";
import { handleResponses } from "../../src/server/responses/core";
import type { OcxComboSpeedTier, OcxConfig } from "../../src/types";
import { CODEX_ACCOUNT_BOUND_CATALOG_KIND } from "../../src/codex/catalog/account-models";
import { clearComboTargetCooldowns } from "../../src/combos";

const ULTRAFAST = { id: "ultrafast", name: "Ultrafast", description: "Lower latency, increased usage; requires an eligible plan" };
const ULTRAFAST_MODELS = ["gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.2-sol"];
const fastTier = (description: string) => ({ id: "priority", name: "Fast", description });
const nativeRow = (slug: string, extra: Partial<RawEntry> = {}): RawEntry => ({
  // Astra also upgrades old guessed display names. Use its official name so this fixture
  // exercises preserved operator rows rather than the existing fallback migration.
  slug, display_name: slug === "gpt-6-astra" ? "GPT-6-Astra" : `Test ${slug}`,
  visibility: "list", base_instructions: "You are Codex.",
  context_window: 272_000, supported_reasoning_levels: [{ effort: "high", description: "High" }],
  service_tiers: [fastTier("2x speed, increased usage")], additional_speed_tiers: ["fast"], ...extra,
});

function merge(catalogModels: RawEntry[], ultraFastTier: boolean, extra: Partial<ObservedCatalogMergeInput> = {}): RawEntry[] {
  return mergeCatalogEntriesFromObservedState({
    catalogModels, routedEntries: [], baselineCatalogModels: [], baseline: new Map(), featured: [],
    wsEnabled: false, template: null, disabledModels: new Set(), selectedModelsByProvider: new Map(),
    gatheredProviderNames: new Set(), degradedProviderNames: new Set(), legacyCustomModelSlugs: new Set(),
    multiAgentMode: "default", multiAgentV2Enabled: false, exactComboSlugs: new Set(),
    hasPhysicalComboProvider: false, includeNativeOpenAi: true, accountBoundEntries: [], ultraFastTier,
    policy: { nativeBackfillSlugs: [], unsupportedNativeEntries: "preserve", warningPolicy: "suppress" },
    ...extra,
  });
}
const row = (rows: RawEntry[], slug: string) => rows.find(entry => entry.slug === slug)!;

describe("native Ultrafast catalog projection", () => {
  const catalog = () => [...ULTRAFAST_MODELS.map(slug => nativeRow(slug)), nativeRow("gpt-6-sol", {
    service_tiers: [fastTier("1.5x speed")], default_service_tier: "priority",
  })];

  test("account roster evidence withdraws and restores only generated account-bound tiers", () => {
    const slug = "gpt-6.2-sol";
    const account = nativeRow(`personal/${slug}`, { opencodex_catalog_kind: CODEX_ACCOUNT_BOUND_CATALOG_KIND });
    const bare = nativeRow(slug);
    const options = (models: readonly string[] | undefined): Partial<ObservedCatalogMergeInput> => ({
      accountSelectors: ["personal"], accountBoundEntries: [account],
      observedUltraFastModelsBySelector: models === undefined ? new Map() : new Map([["personal", models]]),
    });
    const unknown = merge([bare], true, options(undefined));
    expect(row(unknown, `personal/${slug}`).service_tiers).not.toContainEqual(ULTRAFAST);
    const confirmed = merge(unknown, true, options([slug]));
    expect(row(confirmed, `personal/${slug}`).service_tiers).toContainEqual(ULTRAFAST);
    expect(row(confirmed, slug).service_tiers).not.toContainEqual(ULTRAFAST);
    const withdrawn = merge(confirmed, true, options([]));
    expect(row(withdrawn, `personal/${slug}`).service_tiers).not.toContainEqual(ULTRAFAST);
    expect(row(merge(withdrawn, true, options([slug])), `personal/${slug}`).service_tiers).toContainEqual(ULTRAFAST);
    expect(row(merge(confirmed, true, options(undefined)), `personal/${slug}`).service_tiers).not.toContainEqual(ULTRAFAST);
    const operator = { id: "ultrafast", name: "operator" };
    const hand = nativeRow(slug, { service_tiers: [operator], additional_speed_tiers: ["ultrafast"] });
    expect(row(merge([hand], true, options([])), `personal/${slug}`).service_tiers).toContainEqual(operator);
  });

  test("the descriptor is the exact picker copy", () => {
    expect(NATIVE_ULTRAFAST_SERVICE_TIER).toEqual(ULTRAFAST);
  });

  test("enabling alone adds no native Ultrafast choice without account evidence", () => {
    const off = merge(catalog(), false);
    const on = merge(catalog(), true);
    for (const slug of ULTRAFAST_MODELS) {
      expect(row(on, slug).service_tiers).toEqual([fastTier("2x speed, increased usage")]);
      expect(row(on, slug).additional_speed_tiers).toEqual(["fast"]);
      expect(row(on, slug).opencodex_generated_service_tiers).toBeUndefined();
      expect(row(on, slug)).toEqual(row(off, slug));
      expect(row(on, slug).default_service_tier ?? null).toBeNull();
    }
    expect(row(on, "gpt-6-sol")).toEqual(row(off, "gpt-6-sol"));
    expect(on.map(entry => entry.slug)).toEqual(off.map(entry => entry.slug));
  });

  test("repeated merges and disabling never manufacture native tiers", () => {
    const once = merge(catalog(), true);
    const twice = merge(once, true);
    expect(twice).toEqual(once);
    const withdrawn = merge(twice, false);
    expect(withdrawn).toEqual(merge(catalog(), false));
    expect(row(withdrawn, "gpt-6.1-sol").service_tiers).toEqual([fastTier("2x speed, increased usage")]);
    expect(row(withdrawn, "gpt-6.1-sol").additional_speed_tiers).toEqual(["fast"]);
  });

  test("an exact operator-declared routed tier survives without granting native tiers", () => {
    const slug = "gateway/gpt-6.1-sol";
    const operator = { id: "ultrafast", name: "Ultra Fast", description: "operator supplied" };
    const routedEntries = buildCatalogEntriesFromObservedState({
      template: nativeRow("gpt-6.1-sol"), gptSlugs: [],
      goModels: [{ provider: "gateway", id: "gpt-6.1-sol", supportsServiceTier: true }],
      wsEnabled: false, multiAgentMode: "default", multiAgentV2Enabled: false,
      exactComboSlugs: new Set(), accountSelectors: [],
      suppressedBareNativeSlugs: new Set(), disabledNativeAccountSlugs: new Set(),
    });
    const entries = merge([...catalog(), { slug, service_tiers: [operator], additional_speed_tiers: ["ultrafast"] }], true, {
      routedEntries, gatheredProviderNames: new Set(["gateway"]),
    });
    expect(row(entries, slug).service_tiers).toContainEqual(operator);
    expect(row(entries, slug).additional_speed_tiers).toContain("ultrafast");
    expect(row(entries, "gpt-6.1-sol").additional_speed_tiers).toEqual(["fast"]);
  });

  test.each(ULTRAFAST_MODELS)("the standalone helper preserves an operator-written %s Ultrafast entry", slug => {
    const operator = { id: "ultrafast", name: "Ultra Fast", description: "operator supplied" };
    const custom = nativeRow(slug, {
      service_tiers: [fastTier("2x speed, increased usage"), operator], additional_speed_tiers: ["fast", "ultrafast"],
      default_service_tier: "ultrafast",
    });
    for (const enabled of [true, false]) {
      const result = structuredClone(custom);
      applyNativeUltraFastTier(result, enabled);
      expect(result.service_tiers).toEqual([fastTier("2x speed, increased usage"), operator]);
      expect(result.additional_speed_tiers).toEqual(["fast", "ultrafast"]);
      expect(result.default_service_tier).toBe("ultrafast");
    }
  });

  test.each(ULTRAFAST_MODELS)("routed rows borrowing %s are not native rows", slug => {
    const routed = { slug: `gateway/${slug}`, service_tiers: [fastTier("x")], additional_speed_tiers: ["fast"] };
    const entry = structuredClone(routed);
    applyNativeUltraFastTier(entry, true);
    expect(entry).toEqual(routed);
  });

  test.each(ULTRAFAST_MODELS)("trusted account-bound %s rows follow the optional native toggle", slug => {
    const original = nativeRow(`personal/${slug}`, { opencodex_catalog_kind: CODEX_ACCOUNT_BOUND_CATALOG_KIND });
    const entry = structuredClone(original);
    applyNativeUltraFastTier(entry, false);
    expect(entry).toEqual(original);
    applyNativeUltraFastTier(entry, true);
    expect(entry.service_tiers).toEqual([fastTier("2x speed, increased usage"), ULTRAFAST]);
    expect(entry.opencodex_generated_service_tiers).toEqual(["additional_speed_tiers", "service_tiers"]);
    applyNativeUltraFastTier(entry, false);
    expect(entry).toEqual(original);
  });

  test.each(ULTRAFAST_MODELS)("disabling preserves an operator edit to the generated %s descriptor", slug => {
    const entry = nativeRow(slug);
    applyNativeUltraFastTier(entry, true);
    const edited = { ...ULTRAFAST, description: "operator edited" };
    entry.service_tiers = [fastTier("2x speed, increased usage"), edited];
    applyNativeUltraFastTier(entry, false);
    expect(entry.service_tiers).toEqual([fastTier("2x speed, increased usage"), edited]);
    expect(entry.additional_speed_tiers).toEqual(["fast"]);
    expect(entry.opencodex_generated_service_tiers).toBeUndefined();
  });

  test("a row missing the tier arrays still gets a well-formed declaration", () => {
    const entry: RawEntry = { slug: "gpt-6-astra" };
    applyNativeUltraFastTier(entry, true);
    expect(entry).toEqual({
      slug: "gpt-6-astra", service_tiers: [ULTRAFAST], additional_speed_tiers: ["ultrafast"],
      opencodex_generated_service_tiers: ["additional_speed_tiers", "service_tiers"],
    });
    applyNativeUltraFastTier(entry, false);
    expect(entry).toEqual({ slug: "gpt-6-astra" });
  });

  test.each(ULTRAFAST_MODELS)("%s ownership comes from provenance, never from matching text", slug => {
    // An operator may have written the generated descriptor verbatim before this switch existed.
    const handWritten = nativeRow(slug, {
      service_tiers: [fastTier("2x speed, increased usage"), { ...ULTRAFAST }], additional_speed_tiers: ["fast", "ultrafast"],
    });
    const off = structuredClone(handWritten);
    applyNativeUltraFastTier(off, false);
    expect(off.service_tiers).toEqual([fastTier("2x speed, increased usage"), ULTRAFAST]);
    expect(off.additional_speed_tiers).toEqual(["fast", "ultrafast"]);
    // Enabling over it claims nothing, so a later disable still leaves it alone.
    const on = structuredClone(handWritten);
    applyNativeUltraFastTier(on, true);
    expect(on.opencodex_generated_service_tiers).toBeUndefined();
    applyNativeUltraFastTier(on, false);
    expect(on.service_tiers).toEqual(off.service_tiers);
    // Only the field the switch filled is withdrawn when the operator supplied the other.
    const speedsOnly = nativeRow("gpt-6.1-sol", { additional_speed_tiers: ["fast", "ultrafast"] });
    const claimed = structuredClone(speedsOnly);
    applyNativeUltraFastTier(claimed, true);
    expect(claimed.opencodex_generated_service_tiers).toEqual(["service_tiers"]);
    const released = structuredClone(claimed);
    applyNativeUltraFastTier(released, false);
    expect(released.service_tiers).toEqual([fastTier("2x speed, increased usage")]);
    expect(released.additional_speed_tiers).toEqual(["fast", "ultrafast"]);
    expect(released.opencodex_generated_service_tiers).toBeUndefined();
  });
});

for (const writer of ["retained-sync", "convergence"] as const) {
  test(writer + " does not publish native Ultrafast without authenticated account evidence", () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-native-ultrafast-"));
    const codexHome = join(root, "codex");
    const ocxHome = join(root, "ocx");
    mkdirSync(codexHome); mkdirSync(ocxHome);
    const config = {
      port: 10100, defaultProvider: "openai", ultraFastTier: true,
      providers: { openai: {
        adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", liveModels: false,
      } },
      combos: {
        native: {
          alias: "gpt-5.6-sol", nativeAlias: true, displayName: "Native Combo",
          targets: [
            { provider: "openai", model: "gpt-6.2-sol", speedTiers: ["fast", "ultrafast"] },
            { provider: "openai", model: "gpt-6-sol" },
          ],
        },
        regular: {
          alias: "fast-only",
          targets: [{ provider: "openai", model: "gpt-6.2-sol" }, { provider: "openai", model: "gpt-6-sol" }],
        },
      },
    };
    writeFileSync(join(ocxHome, "config.json"), JSON.stringify(config));
    writeFileSync(join(codexHome, "config.toml"), 'model_catalog_json = "opencodex-catalog.json"\n');
    writeFileSync(join(codexHome, "opencodex-catalog.json"), JSON.stringify({ models: [
      { slug: "gpt-5.5", visibility: "list", base_instructions: "You are Codex." },
    ] }));
    const script = `
      const { readFileSync } = require("node:fs");
      const { join } = require("node:path");
      const { loadConfig, saveConfig } = require("./src/config");
      const { syncCatalogModels, invalidateCodexModelsCache } = require("./src/codex/catalog");
      const { captureCatalogAdmissionSnapshot } = require("./src/codex/catalog-admission");
      const { gatherCodexCatalogCandidate, commitCodexCatalogCandidate } = require("./src/codex/convergence");
      const passes = [];
      for (const enabled of [true, true, false]) {
        const config = loadConfig();
        config.ultraFastTier = enabled;
        saveConfig(config);
        if (${writer === "retained-sync"}) {
          const result = await syncCatalogModels(config, { allowWhenDesiredDisabled: true });
          if (result.refreshOutcome !== "committed") throw new Error(JSON.stringify(result));
          invalidateCodexModelsCache({ allowWhenDesiredDisabled: true });
        } else {
          const gathered = await gatherCodexCatalogCandidate(captureCatalogAdmissionSnapshot(config));
          if (gathered.kind !== "candidate") throw new Error(JSON.stringify(gathered));
          const result = await commitCodexCatalogCandidate(gathered.candidate, 1000);
          if (result.kind !== "committed") throw new Error(JSON.stringify(result));
        }
        passes.push(["opencodex-catalog.json", "models_cache.json"].map(file =>
          JSON.parse(readFileSync(join(process.env.CODEX_HOME, file), "utf8")).models
            .filter(row => ["gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "fast-only"].includes(row.slug))
            .map(row => ({ slug: row.slug, owner: row.owned_by, tiers: row.service_tiers, speeds: row.additional_speed_tiers }))));
      }
      console.log("NATIVE_ULTRAFAST=" + JSON.stringify(passes));
    `;
    try {
      const result = spawnSync(process.execPath, ["--eval", script], {
        cwd: repoRoot(), env: { ...process.env, CODEX_HOME: codexHome, OPENCODEX_HOME: ocxHome },
        encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 30_000,
      });
      expect({ status: result.status, stderr: result.stderr }).toMatchObject({ status: 0 });
      const marker = "NATIVE_ULTRAFAST=";
      const passes = JSON.parse(result.stdout.split("\n").find(line => line.startsWith(marker))!.slice(marker.length)) as
        Array<Array<Array<{ slug: string; owner?: string; tiers: Array<{ id: string }>; speeds: string[] }>>>;
      for (const [index, pass] of passes.entries()) for (const rows of pass) {
        const bySlug = new Map(rows.map(entry => [entry.slug, entry]));
        expect([...bySlug.keys()].sort()).toEqual(["fast-only", "gpt-5.6-sol", "gpt-6-astra", "gpt-6-luna", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.2-sol"]);
        for (const slug of ULTRAFAST_MODELS) {
          const entry = bySlug.get(slug)!;
          expect(entry.tiers).toEqual([expect.objectContaining({ id: "priority" })]);
          expect(entry.speeds).toEqual(["fast"]);
        }
        for (const slug of ["gpt-6-sol", "gpt-6-luna"]) {
          expect(bySlug.get(slug)!.tiers.map(tier => tier.id)).toEqual(["priority"]);
          expect(bySlug.get(slug)!.speeds).toEqual(["fast"]);
        }
        const nativeCombo = bySlug.get("gpt-5.6-sol")!;
        expect(nativeCombo.owner).toBe("combo");
        expect(nativeCombo.tiers.map(tier => tier.id)).toEqual(index < 2 ? ["priority", "ultrafast"] : ["priority"]);
        expect(nativeCombo.speeds).toEqual(index < 2 ? ["fast", "ultrafast"] : ["fast"]);
        const regularCombo = bySlug.get("fast-only")!;
        expect(regularCombo.owner).toBe("combo");
        expect(regularCombo.tiers.map(tier => tier.id)).toEqual(["priority"]);
        expect(regularCombo.speeds).toEqual(["fast"]);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, SPAWN_BUDGET_MS);
}

/**
 * The picker choice is only useful if the request carries it. Drive the real Responses
 * handler to the canonical ChatGPT backend and read the outbound body.
 */
describe("an Ultrafast request on the native route", () => {
  const originalFetch = globalThis.fetch;
  const previousHomes = { ocx: process.env.OPENCODEX_HOME, codex: process.env.CODEX_HOME };
  let home = "";
  let releaseSpendHome: (() => void) | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ocx-native-ultrafast-req-"));
    process.env.OPENCODEX_HOME = home;
    process.env.CODEX_HOME = home;
    releaseSpendHome = acquireOwnedSpendHome();
    clearComboTargetCooldowns();
  });
  afterEach(() => {
    releaseSpendHome?.();
    releaseSpendHome = undefined;
    clearComboTargetCooldowns();
    globalThis.fetch = originalFetch;
    removeTreeWithRetry(home);
    for (const [key, value] of [["OPENCODEX_HOME", previousHomes.ocx], ["CODEX_HOME", previousHomes.codex]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function outboundTier(
    fastMode: boolean | undefined,
    callerTier: string | undefined,
    model = "gpt-6.1-sol",
    permissions?: {
      subscription: OcxComboSpeedTier[];
      backup?: OcxComboSpeedTier[];
      redirectSubscription?: boolean;
      unclassifiedBackup?: boolean;
    },
  ): Promise<unknown> {
    const token = `header.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 86_400 })).toString("base64url")}.signature`;
    writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: token, account_id: "ultrafast-main" } }));
    const sent: Record<string, unknown>[] = [];
    const upstream = {
      id: "resp_ultrafast", object: "response", status: "completed", model: "gpt-6.1-sol",
      output: [], usage: { input_tokens: 10, output_tokens: 2 },
    };
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (String(url).includes("/models?")) {
        return new Response(JSON.stringify({ models: [{
          slug: "gpt-6.1-sol", supported_in_api: true, visibility: "list",
          service_tiers: [fastTier("2x speed, increased usage"), ULTRAFAST],
          additional_speed_tiers: ["fast", "ultrafast"],
        }] }), { headers: { "content-type": "application/json" } });
      }
      const wire = JSON.parse(String(init?.body));
      sent.push(wire);
      if (permissions && wire.model === "gpt-6.1-sol") {
        return Response.json({ error: { type: "usage_limit_reached", message: "Subscription usage limit reached", resets_in_seconds: 120 } }, { status: 429 });
      }
      return Response.json({ ...upstream, model: wire.model });
    }) as typeof fetch;
    const config: OcxConfig = {
      port: 0, defaultProvider: "openai", ultraFastTier: true, ...(fastMode === undefined ? {} : { fastMode }),
      providers: { openai: {
        adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "direct",
      } },
      combos: { fast: { alias: "work/fast", targets: [{ provider: "openai", model: "gpt-6.1-sol" }] } },
    };
    if (permissions) {
      config.providers.backup = {
        adapter: "openai-responses", baseUrl: "https://backup.invalid/v1", authMode: "key", apiKey: "fixture-api-key",
        supportsServiceTier: permissions.unclassifiedBackup ? undefined : true,
        fastWire: { kind: "service-tier", canonicalToWire: { priority: "priority", ultrafast: "ultrafast" }, foreignCallerTiers: "verbatim" },
      };
      config.combos!.fast!.targets = [
        { provider: "openai", model: "gpt-6.1-sol", speedTiers: permissions.subscription },
        { provider: "backup", model: "api-model", ...(permissions.backup ? { speedTiers: permissions.backup } : {}) },
      ];
      if (permissions.redirectSubscription) config.blockedModelRedirects = { "openai/gpt-6.1-sol": "backup/api-model" };
    }
    const log: RequestLogContext = { model: "", provider: "" };
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer ultrafast-admission" },
      body: JSON.stringify({
        model, input: "ping", stream: false,
        ...(callerTier === undefined ? {} : { service_tier: callerTier }),
      }),
    }), config, log, {
      admission: { kind: "environment", source: "bearer" },
      turnAdmissionLease: {
        release() {},
        beginCodexAccountSelection() {
          return { mainProfileDraining: false, claimMainProfile: () => true, release() {} };
        },
      },
    });
    const responseBody = await response.text();
    expect(response.status, responseBody).toBe(200);
    if (permissions) return sent.map(wire => ({ model: wire.model, tier: wire.service_tier }));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.model).toBe("gpt-6.1-sol");
    return sent[0]?.service_tier;
  }

  test("fastMode absent passes ultrafast through unchanged", async () => {
    expect(await outboundTier(undefined, "ultrafast")).toBe("ultrafast");
  });

  test.each(["priority", "ultrafast"])("passes caller %s to the concrete native Combo target", async tier => {
    expect(await outboundTier(undefined, tier, "work/fast")).toBe(tier);
  });

  test.each([
    { name: "Fast", caller: "priority", global: undefined, backup: [], first: "priority" },
    { name: "Ultrafast", caller: "ultrafast", global: undefined, backup: undefined, first: "ultrafast" },
    { name: "Forced Fast", caller: undefined, global: true, backup: [], first: "priority" },
  ])("$name on the subscription becomes standard speed on API fallback", async ({ caller, global, backup, first }) => {
    const sends = await outboundTier(global, caller, "work/fast", { subscription: ["fast", "ultrafast"], backup });
    expect(sends).toEqual([{ model: "gpt-6.1-sol", tier: first }, { model: "api-model", tier: undefined }]);
  });

  test("an Ultrafast-only API target cannot inherit Fast on fallback", async () => {
    const sends = await outboundTier(undefined, "priority", "work/fast", { subscription: ["fast"], backup: ["ultrafast"] });
    expect(sends).toEqual([{ model: "gpt-6.1-sol", tier: "priority" }, { model: "api-model", tier: undefined }]);
  });

  test("forced Fast uses the effective tier's permission when the caller asks for Ultrafast", async () => {
    const sends = await outboundTier(true, "ultrafast", "work/fast", {
      subscription: ["fast"], backup: ["ultrafast"],
    });
    expect(sends).toEqual([{ model: "gpt-6.1-sol", tier: "priority" }, { model: "api-model", tier: undefined }]);
  });

  test("preserves Ultrafast when only the API target allows it", async () => {
    const sends = await outboundTier(undefined, "ultrafast", "work/fast", { subscription: ["fast"], backup: ["ultrafast"] });
    expect(sends).toEqual([{ model: "gpt-6.1-sol", tier: undefined }, { model: "api-model", tier: "ultrafast" }]);
  });

  test("a permitted but unclassified API target sends Standard", async () => {
    const sends = await outboundTier(undefined, "ultrafast", "work/fast", {
      subscription: ["ultrafast"], backup: ["ultrafast"], unclassifiedBackup: true,
    });
    expect(sends).toEqual([{ model: "gpt-6.1-sol", tier: "ultrafast" }, { model: "api-model", tier: undefined }]);
  });

  test("a cross-provider redirect cannot carry the subscription target's speed permission", async () => {
    const sends = await outboundTier(undefined, "ultrafast", "work/fast", {
      subscription: ["ultrafast"], backup: [], redirectSubscription: true,
    });
    expect(sends).toEqual([{ model: "api-model", tier: undefined }]);
  });

  test("fastMode true forces priority, replacing the caller's tier", async () => {
    expect(await outboundTier(true, "ultrafast")).toBe("priority");
    expect(await outboundTier(true, undefined)).toBe("priority");
  });

  test("fastMode false strips every tier", async () => {
    expect(await outboundTier(false, "ultrafast")).toBeUndefined();
    expect(await outboundTier(false, "priority")).toBeUndefined();
  });
});
