import type { OcxConfig } from "../../types";
import { isThreadSpawnRequest } from "../effort-policy";
import type { HandleResponsesOptions } from "./core-options";
import {
  agentTaskRecoveryConfig,
  createAgentTaskRecoveryTraceId,
  discardAgentTaskRecoveryResult,
  discardEncryptedAgentTaskRecovery,
  logAgentTaskRecoveryDiagnostic,
  recoverEncryptedAgentTaskForDelivery,
  verifyRecoveredAgentTaskDelivery,
  type AgentTaskRecoveryDeliveryResult,
  type AgentTaskRecoveryFailureReason,
} from "./agent-task-recovery";
import { hasUnreadableEncryptedAgentTask } from "./encrypted-payload";

/** One recovery attempt and its delivery state for the lifetime of a combo turn. */
export function comboTaskRecovery(
  req: Request,
  input: unknown,
  config: OcxConfig,
  inboundClientThreadId: string | undefined,
  options: HandleResponsesOptions,
) {
  let encryptedTaskRecoveryAttempted = false;
  let recoveryFailureReason: AgentTaskRecoveryFailureReason | undefined;
  const recoveryConfig = agentTaskRecoveryConfig(config);
  const recoveryGateReason = (options.inboundWire ?? "responses") !== "responses"
    ? "non_responses_wire"
    : !isThreadSpawnRequest(req.headers)
      ? "not_thread_spawn"
      : !recoveryConfig
        ? "disabled"
        : options.comboAttempt
          ? "combo_child"
          : null;
  const encryptedTaskRecoveryAdmitted = recoveryGateReason === null;
  let discardRecoveredComboCache = (): void => {};
  const recover = async (): Promise<boolean> => {
    if (encryptedTaskRecoveryAttempted) return false;
    encryptedTaskRecoveryAttempted = true;
    const recoveryTraceId = createAgentTaskRecoveryTraceId();
    logAgentTaskRecoveryDiagnostic({
      traceId: recoveryTraceId,
      stage: "gate",
      outcome: recoveryGateReason ? "skipped" : "entered",
      ...(recoveryGateReason ? { reason: recoveryGateReason } : {}),
    });
    if (!encryptedTaskRecoveryAdmitted || !recoveryConfig) {
      discardEncryptedAgentTaskRecovery(
        req,
        input,
        config,
        {
          parentThreadId: inboundClientThreadId,
          resolvedAdmission: options.admission,
          apiKeyHeaderPresent: options.agentTaskRecoveryApiKeyHeaderPresent,
        },
      );
      return false;
    }
    let recoveryResult: AgentTaskRecoveryDeliveryResult = { recovered: false };
    let recoveryCacheDiscarded = false;
    const discardRecoveryCache = (): void => {
      if (recoveryCacheDiscarded || !recoveryResult.recovered) return;
      discardAgentTaskRecoveryResult(recoveryResult);
      recoveryCacheDiscarded = true;
    };
    discardRecoveredComboCache = discardRecoveryCache;
    try {
      recoveryResult = await recoverEncryptedAgentTaskForDelivery(
        req,
        input,
        recoveryConfig,
        config,
        {
          parentThreadId: inboundClientThreadId,
          abortSignal: options.abortSignal,
          requestRecovery: options.requestTaskRecovery,
          resolvedAdmission: options.admission,
          apiKeyHeaderPresent: options.agentTaskRecoveryApiKeyHeaderPresent,
          traceId: recoveryTraceId,
        },
      );
      recoveryFailureReason = recoveryResult.recovered ? undefined : recoveryResult.reason;
    } catch {
      recoveryResult = { recovered: false };
      recoveryFailureReason = undefined;
      logAgentTaskRecoveryDiagnostic({
        traceId: recoveryTraceId,
        stage: "complete",
        outcome: "failed",
        reason: "unexpected_exception",
      });
    }
    if (recoveryResult.recovered) {
      options.recoveryDeliveryTestHook?.(
        input,
        recoveryResult,
      );
    }
    // Recovery has the same in-place input mutation contract as the direct routed path.
    if (
      !recoveryResult.recovered
      || hasUnreadableEncryptedAgentTask(input)
    ) {
      discardRecoveryCache();
      discardEncryptedAgentTaskRecovery(
        req,
        input,
        config,
        {
          parentThreadId: inboundClientThreadId,
          resolvedAdmission: options.admission,
          apiKeyHeaderPresent: options.agentTaskRecoveryApiKeyHeaderPresent,
        },
      );
      return false;
    }
    if (!verifyRecoveredAgentTaskDelivery(
      input,
      recoveryResult,
    )) {
      discardRecoveryCache();
      logAgentTaskRecoveryDiagnostic({
        traceId: recoveryTraceId,
        stage: "delivery",
        outcome: "rejected",
        reason: "reparse_mismatch",
        assignmentBytes: recoveryResult.assignmentBytes,
        assignmentFingerprint: recoveryResult.assignmentFingerprint,
      });
      recoveryFailureReason = "input_changed";
      return false;
    }
    logAgentTaskRecoveryDiagnostic({
      traceId: recoveryTraceId,
      stage: "delivery",
      outcome: "accepted",
      assignmentBytes: recoveryResult.assignmentBytes,
      assignmentFingerprint: recoveryResult.assignmentFingerprint,
    });
    logAgentTaskRecoveryDiagnostic({
      traceId: recoveryTraceId,
      stage: "complete",
      outcome: "recovered",
    });
    return true;
  };
  return {
    admitted: encryptedTaskRecoveryAdmitted,
    recover,
    failureReason: () => recoveryFailureReason,
    discard: () => discardRecoveredComboCache(),
  };
}
