import {
  ChatModelAuthError,
  ChatModelBadRequestError,
  ChatModelForbiddenError,
  ChatModelRateLimitError,
  ChatModelPaymentRequiredError,
  EXTENSION_CONFLICT_ERROR_MESSAGE,
  ExtensionConflictError,
  isAbortedError,
  isAuthenticationError,
  isBadRequestError,
  isExtensionConflictError,
  isForbiddenError,
  isModelNotFoundError,
  isNetworkError,
  isRateLimitError,
  isPaymentRequiredError,
  isQuotaExhaustedError,
  LLM_FORBIDDEN_ERROR_MESSAGE,
  ProviderUnreachableError,
  RequestCancelledError,
} from '../errors';
import { URLNotAllowedError } from '@src/background/browser/views';
import { scrubForDisplay } from '@src/background/trace';

/**
 * Maps generic LLM errors or browser errors to specific Agent error classes
 */
export function handleAgentError(error: unknown, fallbackPrefix: string): never {
  // Scrubbed once, here, because every branch below puts this text in front of the user and into chat history. Provider
  // error bodies echo keys and requests.
  const errorMessage = scrubForDisplay(error instanceof Error ? error.message : String(error));

  if (isAuthenticationError(error)) {
    throw new ChatModelAuthError(errorMessage, error);
  }

  // A retired or renamed model: no retry can help, so the task ends at once rather than after four failed steps.
  if (isModelNotFoundError(error)) {
    throw new ChatModelBadRequestError(errorMessage, error);
  }

  if (isBadRequestError(error)) {
    throw new ChatModelBadRequestError(errorMessage, error);
  }

  if (isPaymentRequiredError(error) || isQuotaExhaustedError(error)) {
    throw new ChatModelPaymentRequiredError(errorMessage, error);
  }

  if (isRateLimitError(error)) {
    throw new ChatModelRateLimitError('API Rate Limit Exceeded (429). Please try again in a few moments.', error);
  }

  // Still unreachable after invokeLLM's waits: pause the task rather than count failures that end it in a second.
  if (isNetworkError(error)) {
    throw new ProviderUnreachableError(`The model provider could not be reached: ${errorMessage}`, error);
  }

  if (isAbortedError(error)) {
    throw new RequestCancelledError(errorMessage);
  }

  if (isExtensionConflictError(error)) {
    throw new ExtensionConflictError(EXTENSION_CONFLICT_ERROR_MESSAGE, error);
  }

  if (isForbiddenError(error)) {
    // The provider's own words say why (a suspended project, a model the key may not use).
    throw new ChatModelForbiddenError(`${LLM_FORBIDDEN_ERROR_MESSAGE}\n\n${errorMessage}`, error);
  }

  if (error instanceof URLNotAllowedError) {
    throw error;
  }

  throw new Error(`${fallbackPrefix}: ${errorMessage}`);
}

/** Typed errors (auth, bad request, billing, rate limit, cancel, conflict, blocked URL) end the task; plain errors count as a failed step. */
export function isFatalAgentError(error: unknown): boolean {
  return error instanceof Error && Object.getPrototypeOf(error) !== Error.prototype;
}
