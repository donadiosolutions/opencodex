import { BUILT_IN_NATIVE_OPENAI_MODELS } from "./catalog/native-models";
import { validateDiscoveredNativeRows } from "./catalog/discovered-natives";
import { parseCodexUltrafastTier, type CodexUltrafastTier } from "./catalog/ultrafast-tier";
import type { CodexAccountModelMetadata, CodexAvailableAccessPrograms, CodexCyberAccessProgram, NativeRosterCapabilities } from "./model-entitlements";

function nativeRosterCapabilities(row: Record<string, unknown>): NativeRosterCapabilities {
  const capabilities: NativeRosterCapabilities = {};
  for (const field of ["supports_reasoning_effort_updates", "supports_experimental_context"] as const) {
    if (typeof row[field] === "boolean") capabilities[field] = row[field];
  }
  for (const field of ["context_window", "max_context_window"] as const) {
    const value = row[field];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) capabilities[field] = value;
  }
  if (capabilities.context_window !== undefined && capabilities.max_context_window !== undefined
    && capabilities.context_window > capabilities.max_context_window) {
    delete capabilities.context_window;
    delete capabilities.max_context_window;
  }
  return capabilities;
}

const CODEX_CYBER_ACCESS_PROGRAMS = new Set<CodexCyberAccessProgram>([
  "standard", "daybreak_blue", "daybreak_red",
]);

const AVAILABILITY_MESSAGE_MAX_CODE_UNITS = 2_000;
// Codex parses the catalog with a strict JSON reader that rejects a lone surrogate escape.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Trim and cap a prompt without leaving half of a surrogate pair at the cut or anywhere else. */
function boundedAvailabilityMessage(message: string): string {
  return message.trim().slice(0, AVAILABILITY_MESSAGE_MAX_CODE_UNITS).replace(LONE_SURROGATE, "").trim();
}

/** Keep valid roster slugs while dropping malformed program and availability metadata. */
export function parseAccountModels(text: string): {
  discoveredRows: Record<string, unknown>[];
  ultraFastModels: ReadonlySet<string>;
  models: ReadonlySet<string>;
  metadataByModel: ReadonlyMap<string, CodexAccountModelMetadata>;
  accessProgramsByModel: ReadonlyMap<string, CodexAvailableAccessPrograms>;
  ultrafastTierByModel: ReadonlyMap<string, CodexUltrafastTier>;
  availabilityNuxByModel: ReadonlyMap<string, { message: string }>;
  capabilitiesByModel: ReadonlyMap<string, NativeRosterCapabilities>;
} | null {
  try {
    const payload = JSON.parse(text) as { models?: unknown };
    if (!Array.isArray(payload.models)) return null;
    const ultrafastTierByModel = new Map<string, CodexUltrafastTier>();
    const metadataByModel = new Map<string, CodexAccountModelMetadata>();
    const accessProgramsByModel = new Map<string, CodexAvailableAccessPrograms>();
    const availabilityNuxByModel = new Map<string, { message: string }>();
    const capabilitiesByModel = new Map<string, NativeRosterCapabilities>();
    const ultraFastModels = new Set<string>();
    const models = payload.models.flatMap(entry => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const row = entry as Record<string, unknown>;
      if (typeof row.slug !== "string" || row.supported_in_api !== true || row.visibility === "hide") return [];
      // Routing accepts either upstream tier signal. Catalog display requires the full bounded descriptor.
      if ((Array.isArray(row.service_tiers) && row.service_tiers.some(tier => tier?.id === "ultrafast"))
        || (Array.isArray(row.additional_speed_tiers) && row.additional_speed_tiers.includes("ultrafast"))) {
        ultraFastModels.add(row.slug);
      }
      if (BUILT_IN_NATIVE_OPENAI_MODELS.includes(row.slug)) capabilitiesByModel.set(row.slug, nativeRosterCapabilities(row));
      const tier = parseCodexUltrafastTier({
        service_tiers: row.service_tiers, additional_speed_tiers: row.additional_speed_tiers,
      });
      if (tier) ultrafastTierByModel.set(row.slug, tier);
      const metadata: CodexAccountModelMetadata = {};
      if (row.model_specialty === "cyber") metadata.model_specialty = "cyber";
      const nux = row.availability_nux;
      if (nux && typeof nux === "object" && !Array.isArray(nux)) {
        const message = (nux as { message?: unknown }).message;
        const bounded = typeof message === "string" ? boundedAvailabilityMessage(message) : "";
        if (bounded) availabilityNuxByModel.set(row.slug, { message: bounded });
      }
      const programs = row.available_access_programs;
      if (programs === null) accessProgramsByModel.set(row.slug, null);
      else if (programs && typeof programs === "object" && !Array.isArray(programs)) {
        const record = programs as Record<string, unknown>;
        const cyber = record.cyber;
        if (Array.isArray(cyber)) {
          metadata.available_access_programs = {
            cyber: cyber.filter((value): value is CodexCyberAccessProgram => (
              typeof value === "string" && CODEX_CYBER_ACCESS_PROGRAMS.has(value as CodexCyberAccessProgram)
            )),
          };
        }
        if (Array.isArray(record.cyber) && record.cyber.every(item => typeof item === "string")) {
          const validPrograms = Object.fromEntries(Object.entries(record).filter(([, value]) =>
            Array.isArray(value) && value.every(item => typeof item === "string"))) as Record<string, string[]>;
          accessProgramsByModel.set(row.slug, validPrograms);
        }
      }
      if (Object.keys(metadata).length > 0) metadataByModel.set(row.slug, metadata);
      return [row.slug];
    });
    return { models: new Set(models), metadataByModel, ultraFastModels, accessProgramsByModel, availabilityNuxByModel, ultrafastTierByModel, capabilitiesByModel,
      discoveredRows: validateDiscoveredNativeRows(payload.models) };
  } catch {
    return null;
  }
}
