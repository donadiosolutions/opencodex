/**
 * Client-facing message for an adapter's non-2xx upstream response.
 *
 * This is the HTTP Responses recovery path's own composition: scrub the body once, let a plan
 * refusal this proxy proved outrank the upstream wording, then let Antigravity's model-denial
 * sentence and the OpenCode Zen rate-limit enrichment adjust what remains. The caller needs the
 * normalized envelope as well — it decides the cyber-policy status and type in the response —
 * so both are returned from the single read rather than normalizing twice.
 */
import { normalizeUpstreamErrorText, type NormalizedUpstreamErrorText } from "./core-errors";
import { enrichOpenCodeZenUpstreamMessage } from "../../providers/opencode-zen-rate-limit";
import { stampMetaMusePlanRefusal } from "../../providers/meta-muse-plan-refusal";
import { isCyberPolicyCode, CYBER_POLICY_FALLBACK_MESSAGE } from "../../lib/errors";
import type { RequestFailureCause } from "../../usage/telemetry-contract";
import { clientFacingModelText } from "../../lib/error-destination";
import { isXaiResponsesDestination } from "../../providers/xai-transport";
import { projectLocalModelRefusalLog } from "../request-log-failure-detail";
import type { TranslatorBudget } from "../../lib/translator-budget";
import type { OcxProviderConfig } from "../../types";
import type { ResponsesRequestContext } from "./core-options";
import { jsonContextOverflowResponse, providerContextOverflowExit, streamingContextOverflowResponse } from "./context-overflow";
import { carryReplayRefusal } from "../../lib/upstream-retry";
import { rewriteUpstreamPolicyRefusal } from "./policy-refusal";
import { isCanonicalOpenRouterTarget } from "../../providers/openrouter-routing";
import { getRoutingCached } from "../../codex/model-cache";

/** A free model's endpoint pool may disappear without the model itself disappearing. */
export function openRouterFreeEndpointUnavailable(status: number, text: string, wire: string | undefined, route: { providerName: string; modelId: string; provider: { baseUrl: string; models?: string[]; retainModels?: string[]; selectedModels?: string[]; defaultModel?: string } }): boolean {
  if (status !== 404 || wire !== "anthropic" || !route.modelId.endsWith(":free") || !isCanonicalOpenRouterTarget(route.provider.baseUrl)) return false;
  const known = route.provider.defaultModel === route.modelId || [route.provider.models, route.provider.retainModels, route.provider.selectedModels].some(ids => ids?.includes(route.modelId))
    || getRoutingCached(route.providerName, () => undefined)?.some(model => model.id === route.modelId && model.provider === route.providerName);
  if (!known) return false;
  const normalized = normalizeUpstreamErrorText(text, "");
  return /^no endpoints found for\b/i.test(normalized.message ?? "");
}

/** The provider facts the Zen enrichment reads; a name or endpoint alone is not enough. */
export interface AdapterFailureProviderFacts {
  providerName: string;
  provider: {
    baseUrl: string;
    adapter: string;
    authMode?: string | undefined;
    apiKey?: string | null;
  };
}

export interface AdapterFailureMessageInput {
  status: number;
  errorText: string;
  route: AdapterFailureProviderFacts;
  upstreamRetryAfter: string | null;
  /** The Antigravity request-local denial sentence, already bound to its recovery state. */
  denialMessage: (fallback: string) => string;
  logCtx: { causeHint?: RequestFailureCause };
}

export interface AdapterFailureMessage {
  normalized: NormalizedUpstreamErrorText;
  message: string;
}

export function formatAdapterUpstreamFailure(input: AdapterFailureMessageInput): AdapterFailureMessage {
  const normalized = normalizeUpstreamErrorText(input.errorText, "unknown error");
  // Meta's Muse Code refusal is a plan restriction, not a rejected credential (#8352). The body
  // proved it here, so stamp the cause and answer with this proxy's own sentence.
  const musePlanRefusal = stampMetaMusePlanRefusal(input.logCtx, input.status, input.errorText);
  const message = musePlanRefusal ?? input.denialMessage(normalized.cyberPolicy
    ? normalized.message
      ?? (isCyberPolicyCode(normalized.code) ? CYBER_POLICY_FALLBACK_MESSAGE : normalized.safeText)
    : enrichOpenCodeZenUpstreamMessage(
      `Provider error ${input.status}: ${normalized.safeText}`,
      {
        status: input.status,
        providerName: input.route.providerName,
        baseUrl: input.route.provider.baseUrl,
        adapter: input.route.provider.adapter,
        authMode: input.route.provider.authMode,
        hasApiKey: Boolean(input.route.provider.apiKey?.trim()),
        upstreamRetryAfter: input.upstreamRetryAfter,
        upstreamErrorType: normalized.type,
        upstreamErrorCode: normalized.code,
        // This recovery path is the HTTP Responses wire; custom runTurn transports never reach
        // enrichOpenCodeZenUpstreamMessage here.
        supportsHttpSameKeyRetry: true,
      },
    ));
  return { normalized, message };
}

/** Project overflow and xAI policy refusals after the caller records the upstream error. */
export function projectAdapterUpstreamRefusal(
  upstreamResponse: Response,
  errorText: string,
  { route, clientRequestedStream, translatorBudget }: {
    route: { provider: OcxProviderConfig };
    clientRequestedStream: boolean;
    translatorBudget: TranslatorBudget;
  },
  { options, logCtx }: Pick<ResponsesRequestContext, "options" | "logCtx">,
): Response | null {
  const status = upstreamResponse.status;
  if (status === 413) {
    if (options.clientModelLabel) projectLocalModelRefusalLog(logCtx, options.clientModelLabel);
    return carryReplayRefusal(upstreamResponse, clientRequestedStream
      ? streamingContextOverflowResponse(clientFacingModelText(options.clientModelLabel), translatorBudget)
      : jsonContextOverflowResponse());
  }
  const providerOverflow = providerContextOverflowExit(status, errorText, clientRequestedStream,
    clientFacingModelText(options.clientModelLabel), translatorBudget);
  if (providerOverflow) {
    options.onCompactionRecoveryAdapterEvent?.(providerOverflow.event);
    return carryReplayRefusal(upstreamResponse, providerOverflow.response);
  }
  return rewriteUpstreamPolicyRefusal({
    status, errorText, stream: clientRequestedStream,
    modelId: clientFacingModelText(options.clientModelLabel),
    // Both xAI hosts also serve the Chat wire.
    destinationIsXai: isXaiResponsesDestination(route.provider),
    translatorBudget,
    turnAdmissionLease: options.turnAdmissionLease,
  });
}
