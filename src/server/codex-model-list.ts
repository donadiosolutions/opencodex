import type { CodexModelEntitlementSnapshot } from "../codex/model-entitlements";
import { applyAccountModelMetadata } from "../codex/catalog/account-model-metadata";
import { applyNativeAccessPrograms, applyNativeRosterCapabilities, applyNativeUltraFastTier } from "../codex/catalog/access-programs";
import { websocketsEnabled } from "../config";
import { applyAutoSpeed } from "../codex/catalog/auto-speed";
import { omitDisabledNativeCatalogEntries } from "../codex/catalog/native-omission";
import type { OcxConfig } from "../types";
import { buildCatalogEntries } from "../codex/catalog/build-entries";
import { loadCatalogTemplate } from "../codex/catalog/bundled";
import { applyNativeVisibility, nativeContextLimits } from "../codex/catalog/metadata";
import { applyNativeUltraFastTier as applyGeneratedNativeUltraFastTier } from "../codex/catalog/native-ultrafast";
import { readCatalog, readCodexCatalogPath, type CatalogModel } from "../codex/catalog/parsing";
import { readNativeBaseline, retainedNativeSourcePriorities } from "../codex/catalog/native-priority";
import { resolveMultiAgentMode, resolveMultiAgentModeByModel } from "../config/multi-agent-surface";
import { resolveRoutedCatalogDefaults } from "../config/schema/routed-catalog-defaults";

interface CodexModelListInput {
  config: OcxConfig;
  nativeSlugs: string[];
  availableAccountNativeSlugs: string[];
  accountNativeSlugs: string[];
  accountNativeSlugsBySelector: ReadonlyMap<string, readonly string[]>;
  goOrdered: CatalogModel[];
  exactComboSlugs: ReadonlySet<string>;
  accountSelectors: string[];
  suppressedBareNativeSlugs: ReadonlySet<string>;
  disabledModels: ReadonlySet<string>;
  roster?: { snapshot: CodexModelEntitlementSnapshot; accountTargets: ReadonlyMap<string, string> };
  bareEligibleAccountIds?: ReadonlySet<string>;
}

/** Read-only Codex-shaped discovery; publication and backup creation belong to sync. */
export function buildCodexModelList({
  config, nativeSlugs, availableAccountNativeSlugs, accountNativeSlugs,
  accountNativeSlugsBySelector, goOrdered, exactComboSlugs, accountSelectors,
  suppressedBareNativeSlugs, disabledModels, roster, bareEligibleAccountIds,
}: CodexModelListInput) {
  const catalogPath = readCodexCatalogPath();
  const nativeSource = {
    baseline: readNativeBaseline(catalogPath),
    retainedBySlug: retainedNativeSourcePriorities(readCatalog(catalogPath)?.models ?? []),
  };
  const maMode = resolveMultiAgentMode(config);
  const limits = nativeContextLimits(config);
  // Account rows include hidden supported ids so newly re-enabled natives reappear before sync.
  const catalogNativeSlugs = accountSelectors.length > 0
    ? [...new Set([...availableAccountNativeSlugs, ...accountNativeSlugs])]
    : nativeSlugs;
  const template = loadCatalogTemplate();
  // Withdraw generated tiers before a fallback row clones the template under a different slug.
  if (template) applyGeneratedNativeUltraFastTier(template, false);
  const entries = buildCatalogEntries(
    template, catalogNativeSlugs, goOrdered, config.subagentModels,
    websocketsEnabled(config), maMode, exactComboSlugs, accountSelectors,
    suppressedBareNativeSlugs, new Set(), limits, accountNativeSlugs,
    accountNativeSlugsBySelector, config.keepNativeChatGptOnV1 === true, config.modelPickerOrder,
    nativeSource, resolveRoutedCatalogDefaults(config), resolveMultiAgentModeByModel(config),
    config.modelPickerOrderMode,
  );
  if (roster) {
    const { snapshot: modelEntitlements, accountTargets } = roster;
    applyNativeRosterCapabilities(entries, modelEntitlements, accountTargets, limits);
    applyAccountModelMetadata(entries, modelEntitlements, accountTargets, bareEligibleAccountIds);
    applyNativeAccessPrograms(entries, modelEntitlements, accountTargets);
    applyNativeUltraFastTier(entries, modelEntitlements, accountTargets, config.ultraFastTier === true, bareEligibleAccountIds, goOrdered);
  }
  applyAutoSpeed(entries, config);
  return { models: omitDisabledNativeCatalogEntries(applyNativeVisibility(entries, disabledModels, accountSelectors.length > 0, new Set(accountNativeSlugs)), config) };
}
