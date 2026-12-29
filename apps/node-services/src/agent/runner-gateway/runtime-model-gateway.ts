import {
  COMPUTER_OFFLINE_MESSAGE,
  ModelCallError,
  modelInvokeFailure,
  type RuntimeModelGateway,
} from "../../runtime-model-call.js";
import { LocalComputerOfflineError } from "./local-computer-management.js";
import { ModelQueueSkippedError } from "./model-queue.js";
import {
  RunnerModelInvokeTimeoutError,
  RunnerModelInvokeUnavailableError,
  RunnerModelInvokeYieldedError,
} from "./runner-model-invocation.js";

/** The Runner Gateway's model invocation with its failures as ModelCallError,
 * so the host-level model call never depends on agent role modules. */
export function runtimeModelGateway(
  gateway: RuntimeModelGateway,
): RuntimeModelGateway {
  return {
    ...(gateway.modelInvokeAvailability
      ? {
          modelInvokeAvailability:
            gateway.modelInvokeAvailability.bind(gateway),
        }
      : {}),
    supportsModelInvoke: (computerId, runtimeType) =>
      gateway.supportsModelInvoke(computerId, runtimeType),
    ...(gateway.supportsModelInvokeModel
      ? {
          supportsModelInvokeModel: (computerId) =>
            gateway.supportsModelInvokeModel!(computerId),
        }
      : {}),
    runtimeModels: (computerId, runtimeType) =>
      gateway.runtimeModels(computerId, runtimeType),
    ...(gateway.localModelsSnapshot
      ? {
          localModelsSnapshot: (computerId) =>
            gateway.localModelsSnapshot!(computerId),
        }
      : {}),
    acquireModelCall: async (endpoint, work, signal) => {
      try {
        return await gateway.acquireModelCall(endpoint, work, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        throw modelCallFailure(error);
      }
    },
    invokeModel: async (computerId, request) => {
      try {
        return await gateway.invokeModel(computerId, request);
      } catch (error) {
        if (request.signal.aborted) throw error;
        throw modelCallFailure(error);
      }
    },
  };
}

function modelCallFailure(error: unknown): unknown {
  if (error instanceof LocalComputerOfflineError)
    return new ModelCallError(
      "computer_offline",
      `${COMPUTER_OFFLINE_MESSAGE}: ${error.message}`,
      { cause: error },
    );
  if (error instanceof RunnerModelInvokeUnavailableError) {
    if (error.readiness) {
      const failure = modelInvokeFailure(
        error.readiness.runtimeType,
        error.readiness.availability,
        error.readiness.computerId !== undefined
          ? { computerId: error.readiness.computerId }
          : undefined,
      );
      if (failure) return failure;
    }
    return new ModelCallError("runtime_unavailable", error.message, {
      cause: error,
    });
  }
  if (error instanceof RunnerModelInvokeYieldedError)
    return new ModelCallError("yielded", error.message, { cause: error });
  if (error instanceof ModelQueueSkippedError)
    return new ModelCallError("warmup_skipped", error.message, {
      cause: error,
    });
  if (error instanceof RunnerModelInvokeTimeoutError)
    return new ModelCallError("timed_out", error.message, { cause: error });
  if (error instanceof RangeError)
    return new ModelCallError("invalid_request", error.message, {
      cause: error,
    });
  return error;
}
