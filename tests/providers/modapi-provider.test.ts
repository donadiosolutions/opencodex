import { describe, expect, test } from "bun:test";
import { KEY_LOGIN_PROVIDERS } from "../../src/oauth/key-providers";
import { deriveInitProviders, deriveProviderPresets } from "../../src/providers/derive";
import { getProviderRegistryEntry } from "../../src/providers/registry";

describe("Reference-only providers", () => {
  test.each(["modapi", "notholy"])("%s is absent from the registry, setup wizard, dashboard and key logins", id => {
    expect(getProviderRegistryEntry(id)).toBeUndefined();
    expect(deriveInitProviders().some(row => row.id === id)).toBe(false);
    expect(deriveProviderPresets().some(row => row.id === id)).toBe(false);
    expect(KEY_LOGIN_PROVIDERS[id]).toBeUndefined();
  });
});
