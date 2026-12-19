import { describe, expect, test } from "bun:test";
import { KEY_LOGIN_PROVIDERS } from "../../src/oauth/key-providers";
import { deriveInitProviders, deriveProviderPresets } from "../../src/providers/derive";
import { FREE_PROVIDER_DIRECTORY } from "../../src/providers/free-directory";
import { getProviderRegistryEntry } from "../../src/providers/registry";

describe("ModAPI directory reference", () => {
  test("lists provider documentation without a destination or free-access claim", () => {
    const row = FREE_PROVIDER_DIRECTORY.find(entry => entry.id === "modapi");
    expect(row).toMatchObject({
      label: "ModAPI",
      supportLevel: "reference",
      verification: "unverified",
      documentationUrl: "https://modapi.ai/docs/",
      baseUrl: "",
      accessGroups: [],
      discovery: "unsupported",
      liveModels: false,
    });
    expect(row?.dashboardUrl).toBeUndefined();
    expect(row?.lastVerified).toBeUndefined();
    expect(row?.models).toBeUndefined();
    expect(row?.modelsUrl).toBeUndefined();
  });

  test("is absent from the registry, setup wizard, dashboard and key logins", () => {
    expect(getProviderRegistryEntry("modapi")).toBeUndefined();
    expect(deriveInitProviders().some(row => row.id === "modapi")).toBe(false);
    expect(deriveProviderPresets().some(row => row.id === "modapi")).toBe(false);
    expect(KEY_LOGIN_PROVIDERS.modapi).toBeUndefined();
  });
});
