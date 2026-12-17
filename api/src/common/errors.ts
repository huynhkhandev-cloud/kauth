import { HttpException } from '@nestjs/common';
import { MongoError, MongoErrorLabel, MongoServerError } from 'mongodb';

export class ApiError extends HttpException {
  constructor(
    readonly code: string,
    readonly publicMessage: string,
    status = 400,
    readonly details?: Record<string, unknown>,
  ) {
    super({ code, message: publicMessage, ...details }, status);
  }
}

export class RateLimitError extends ApiError {
  constructor(readonly retryAfterSeconds: number) {
    super('rate_limited', 'Too many attempts. Please try again later.', 429);
  }
}

export function retryAfterSeconds(status: number, error: unknown): number | undefined {
  if (status === 429) return error instanceof RateLimitError ? error.retryAfterSeconds : 60;
  if (status === 503) return 5;
}

export function invariant(condition: unknown, code: string, message: string, status = 400): asserts condition {
  if (!condition) throw new ApiError(code, message, status);
}

export const invalidCredentials = () => new ApiError('invalid_credentials', 'The credentials could not be verified.', 401);
export const expiredAction = () => new ApiError('invalid_action', 'This action is invalid or has expired.', 410);

export function isDuplicate(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}

// Driver command codes can reach the HTTP boundary after server selection or a retry.
// Keep classification here so the driver retains the original exception and retry labels.
const unavailableServerCodes = new Set([
  6, 7, 89, 9001,                         // Host, network and socket errors
  50, 64, 262,                            // Operation or write acknowledgement timeout
  239, 246,                               // SnapshotTooOld, SnapshotUnavailable
  91, 11600,                              // Shutdown
  189, 10107, 11602, 13435, 13436, 134,   // Primary change or majority read unavailable
]);
const unavailableErrorNames = new Set([
  'TimeoutError', 'MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoServerSelectionError',
  'MongoTopologyClosedError', 'MongoServerClosedError', 'MongoClientClosedError', 'MongoPoolClearedError',
  'MongoPoolClosedError', 'MongoNotConnectedError', 'MongoOperationTimeoutError', 'MongoWaitQueueTimeoutError',
]);

export function isDependencyUnavailable(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('name' in error) || typeof error.name !== 'string') return false;
  if (unavailableErrorNames.has(error.name)) return true;
  if (error instanceof MongoError && (error.hasErrorLabel(MongoErrorLabel.UnknownTransactionCommitResult)
    || error.hasErrorLabel(MongoErrorLabel.TransientTransactionError))) return true;
  // Write concern and bulk write errors carry server codes under distinct class names.
  return (error instanceof MongoServerError || error.name === 'MongoServerError')
    && 'code' in error && typeof error.code === 'number' && unavailableServerCodes.has(error.code);
}
