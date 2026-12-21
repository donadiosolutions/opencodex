import { formatErrorResponse } from "../../bridge/errors";
import { applyCodexAuthContextToProvider, materializeCodexUpstreamAuthAsync, stripCodexRuntimeProviderFields, type CodexAuthContext } from "../../codex/auth-context";
import { FORWARD_HEADERS } from "../../codex/forward-transport-headers";
import { forceRefreshMainAccountToken, mainAccountTokenQuotaWriter, type NativeMainRefreshDependencies } from "../../codex/main-account";
import { resolveProviderHeaders } from "../../providers/provider-header-resolve";
import type { CodexAccountMode, OcxConfig, OcxProviderConfig } from "../../types";
import type { DataPlaneAdmission } from "../auth-cors";
import { mapCodexAuthContextErrorToResponse, nativeMainRefreshFailureResponse } from "./codex-auth-error";

/**
 * Every compact send carries the configured headers. When a Codex selection supplied the forwarded
 * set (bearer, account id, installation and turn metadata, attestation and the rest), those headers
 * stay with the selection: a configured default never replaces or restores them. An API-key send has
 * no selection, so every configured header applies except the ChatGPT credential identity, which
 * never belongs on an API-key request (the key sets authorization).
 */
const SELECTION_OWNED_HEADERS = new Set(FORWARD_HEADERS.map(name => name.toLowerCase()));
const CREDENTIAL_IDENTITY_HEADERS = new Set(["authorization", "chatgpt-account-id"]);
export function applyConfiguredCompactHeaders(headers: Headers, provider: Pick<OcxProviderConfig, "headers">, selectionOwned = true): void {
  for (const [name, value] of Object.entries(resolveProviderHeaders(provider.headers))) {
    const owned = selectionOwned ? SELECTION_OWNED_HEADERS : CREDENTIAL_IDENTITY_HEADERS;
    if (!owned.has(name.toLowerCase())) headers.set(name, value);
  }
}

export async function refreshNativeMainCompactContext(args: {
  req: Request;
  config: OcxConfig;
  modelId?: string;
  admission?: DataPlaneAdmission;
  authCtx: CodexAuthContext;
  provider: OcxProviderConfig;
  codexAccountMode?: CodexAccountMode;
  substituteMainCredential: boolean;
  options: { nativeMainRefreshDependencies?: NativeMainRefreshDependencies };
}): Promise<
  | { ok: true; authCtx: CodexAuthContext; provider: OcxProviderConfig; headers: Headers }
  | { ok: false; response: Response }
> {
  const { req, config, authCtx, provider, codexAccountMode, substituteMainCredential, options } = args;
  if (authCtx.kind !== "main-pool") {
    return { ok: false, response: formatErrorResponse(401, "authentication_error", "No native main credential to refresh") };
  }
  try {
    const refreshed = await forceRefreshMainAccountToken(authCtx.accessToken, {
      signal: req.signal,
      ...(options.nativeMainRefreshDependencies ?? {}),
    });
    if (!refreshed) {
      return { ok: false, response: formatErrorResponse(401, "authentication_error", "Codex main account needs reauthentication") };
    }
    const refreshedAuthCtx: CodexAuthContext = {
      ...authCtx,
      accessToken: refreshed.accessToken,
      chatgptAccountId: refreshed.chatgptAccountId,
      mainQuotaWriter: mainAccountTokenQuotaWriter(refreshed) ?? authCtx.mainQuotaWriter,
    };
    const refreshedProvider = applyCodexAuthContextToProvider(
      stripCodexRuntimeProviderFields(provider),
      refreshedAuthCtx,
      codexAccountMode,
    );
    const headers = new Headers({ "content-type": "application/json" });
    applyConfiguredCompactHeaders(headers, refreshedProvider);
    const selected = await materializeCodexUpstreamAuthAsync(req.headers, refreshedAuthCtx, {
      admission: args.admission,
      config,
      modelId: args.modelId,
      substituteMainCredential,
      signal: req.signal,
      nativeMainRefreshDependencies: options.nativeMainRefreshDependencies,
    });
    for (const name of FORWARD_HEADERS) {
      const value = selected.get(name);
      if (value !== null) headers.set(name, value);
    }
    const override = (refreshedProvider as { _codexAccountOverride?: { accessToken: string; chatgptAccountId: string } })._codexAccountOverride;
    if (override) {
      headers.set("authorization", `Bearer ${override.accessToken}`);
      headers.set("chatgpt-account-id", override.chatgptAccountId);
    }
    return { ok: true, authCtx: refreshedAuthCtx, provider: refreshedProvider, headers };
  } catch (error) {
    if (req.signal.aborted) {
      return { ok: false, response: formatErrorResponse(499, "client_cancelled", "Client cancelled compact request") };
    }
    return { ok: false, response: mapCodexAuthContextErrorToResponse(error, {
      now: Date.now(),
    }) ?? nativeMainRefreshFailureResponse(error) };
  }
}
