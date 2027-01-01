export const LLM_FORBIDDEN_ERROR_MESSAGE =
  'Access denied (403 Forbidden). Please check:\n\n1. Your API key has the required permissions\n\n2. For Ollama: Set OLLAMA_ORIGINS=chrome-extension://* \nsee https://github.com/ollama/ollama/blob/main/docs/faq.md';

export const EXTENSION_CONFLICT_ERROR_MESSAGE = `
  Cannot access a chrome-extension:// URL of different extension.
  
  This is likely due to conflicting extensions. Please use WebGenie in a new profile.`;

/**
 * Custom error class for chat model authentication errors
 */
export class ChatModelAuthError extends Error {
  /**
   * Creates a new ChatModelAuthError
   *
   * @param message - The error message
   * @param cause - The original error that caused this error
   */
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'ChatModelAuthError';

    // Maintains proper stack trace for where our error was thrown
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, ChatModelAuthError);
    }
  }

  /**
   * Returns a string representation of the error
   */
  toString(): string {
    return `${this.name}: ${this.message}${this.cause ? ` (Caused by: ${this.cause})` : ''}`;
  }
}

export class ChatModelForbiddenError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'ChatModelForbiddenError';

    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, ChatModelForbiddenError);
    }
  }

  /**
   * Returns a string representation of the error
   */
  toString(): string {
    return `${this.name}: ${this.message}${this.cause ? ` (Caused by: ${this.cause})` : ''}`;
  }
}

/**
 * Custom error class for chat model bad request errors (400)
 */
export class ChatModelBadRequestError extends Error {
  /**
   * Creates a new ChatModelBadRequestError
   *
   * @param message - The error message
   * @param cause - The original error that caused this error
   */
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'ChatModelBadRequestError';

    // Maintains proper stack trace for where our error was thrown
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, ChatModelBadRequestError);
    }
  }

  /**
   * Returns a string representation of the error
   */
  toString(): string {
    return `${this.name}: ${this.message}${this.cause ? ` (Caused by: ${this.cause})` : ''}`;
  }
}

/**
 * Checks if an error is related to API authentication
 *
 * @param error - The error to check
 * @returns boolean indicating if it's an authentication error
 */
export function isAuthenticationError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // Amazon's words for a wrong or expired key pair: a 403 that says neither "403" nor "key" in its message.
  if (/security token included in the request|request signature we calculated/i.test(error.message)) return true;

  // Get the error message
  const errorMessage = error.message || '';

  // Get error name - sometimes error.name just returns "Error" for custom errors
  let errorName = error.name || '';

  // Try to extract the constructor name, which often contains the actual error type
  // This works better than error.name for many custom errors
  const constructorName = error.constructor?.name;
  if (constructorName && constructorName !== 'Error') {
    errorName = constructorName;
  }

  // Check if the error name indicates an authentication error
  if (errorName === 'AuthenticationError') {
    return true;
  }

  // Fallback: check the message for authentication-related indicators
  return (
    errorMessage.toLowerCase().includes('authentication') ||
    errorMessage.match(/\b401\b/) !== null ||
    errorMessage.toLowerCase().includes('api key')
  );
}

/**
 * The chosen model does not exist at the provider any more (retired, renamed, or never offered to this key). Providers
 * say so with a 404 or NOT_FOUND that names the model; retrying cannot help, so the task ends with a way to fix it.
 */
export function isModelNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message || '';
  return (
    /model/i.test(message) &&
    /(\b404\b|NOT_FOUND|model_not_found|does not exist|no longer available|is not found|not found for API version|not supported for generateContent|decommissioned|has been (deprecated|retired|shut down)|reached (its|the) end of life)/i.test(message)
  );
}

/** The HTTP status of an error from the AWS SDK (Bedrock), whose message leaves it out. */
const awsStatus = (error: Error) => (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;

/**
 * Checks if an error is related 403 Forbidden
 *
 * @param error - The error to check
 * @returns boolean indicating if it's an 403 Forbidden error
 */
export function isForbiddenError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // Amazon gives the status only as a field.
  if (awsStatus(error) === 403) return true;
  // Not only "Forbidden": Google says PERMISSION_DENIED and Anthropic permission_error.
  return /\b403\b/.test(error.message) && /forbidden|permission[ _](denied|error)/i.test(error.message);
}

/**
 * Checks if an error is related to 400 Bad Request
 *
 * @param error - The error to check
 * @returns boolean indicating if it's a 400 Bad Request error
 */
export function isBadRequestError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;

  // Get the error message
  const errorMessage = error.message || '';

  // Get error name - sometimes error.name just returns "Error" for custom errors
  let errorName = error.name || '';

  // Try to extract the constructor name, which often contains the actual error type
  // This works better than error.name for many custom errors
  const constructorName = error.constructor?.name;
  if (constructorName && constructorName !== 'Error') {
    errorName = constructorName;
  }

  // Some clients (Ollama's) give the status only as a field.
  const { status, status_code: statusCode } = error as { status?: unknown; status_code?: unknown };
  if (status === 400 || statusCode === 400 || awsStatus(error) === 400) return true;

  // Check if the error name indicates a bad request error
  if (errorName === 'BadRequestError') {
    return true;
  }

  // Check for specific patterns in the error message that indicate bad request
  return (
    errorMessage.match(/\b400\b/) !== null ||
    errorMessage.toLowerCase().includes('badrequest') ||
    errorMessage.includes('Invalid parameter') ||
    (errorMessage.includes('response_format') &&
      errorMessage.includes('json_schema') &&
      errorMessage.includes('not supported'))
  );
}

export function isAbortedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'AbortError' || error.message.includes('Aborted');
}

/**
 * Custom error class for rate limit errors (HTTP 429)
 */
export class ChatModelRateLimitError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'ChatModelRateLimitError';
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, ChatModelRateLimitError);
    }
  }
  toString(): string {
    return `${this.name}: ${this.message}${this.cause ? ` (Caused by: ${this.cause})` : ''}`;
  }
}

/** The model provider could not be reached for longer than the retry budget; like a rate limit, the task pauses, saved. */
export class ProviderUnreachableError extends ChatModelRateLimitError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'ProviderUnreachableError';
  }
}

/** No response at all: the browser is offline, DNS failed or the connection dropped ("Failed to fetch" in Chrome). */
export function isNetworkError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /Failed to fetch|fetch failed|NetworkError|ERR_(INTERNET_DISCONNECTED|NETWORK_CHANGED|NAME_NOT_RESOLVED|CONNECTION_(RESET|REFUSED|CLOSED))|ENOTFOUND|ECONNREFUSED|EAI_AGAIN/i.test(text);
}

/**
 * Checks if an error is a rate limit error (HTTP 429)
 */
export function isRateLimitError(error: unknown): boolean {
  if (!(error instanceof Error) || isQuotaExhaustedError(error)) return false;
  const msg = error.message.toLowerCase();
  return /\b429\b|too many requests|rate.?limit|resource.?exhausted|quota/.test(msg);
}

/**
 * A limit that lifts within a minute. Gemini words it like a spent quota ("exceeded your current quota, please check your
 * plan and billing details") and names the real one in the details (GenerateRequestsPerMinute…).
 */
function isPerMinuteLimit(error: Error): boolean {
  return /per.?minute/i.test(error.message) && !/per.?day|daily|spend(ing)?[ _-]?(limit|cap)|insufficient_quota/i.test(error.message);
}

/**
 * A spent billing or daily quota, or a spend cap the account set: waiting will not help, so the task ends with the
 * provider's message instead of retrying. A spend-cap refusal arrives as a 429 like any other rate limit and carries
 * no retry hint, so it has to be recognised by what it says.
 */
export function isQuotaExhaustedError(error: unknown): boolean {
  if (!(error instanceof Error) || isPerMinuteLimit(error)) return false;
  return /exceeded your current quota|insufficient_quota|billing|per.?day|daily (limit|quota)|quota exceeded for .*per day|spend(ing)?[ _-]?(limit|cap)|credit balance is too low/i.test(error.message);
}

/**
 * Custom error class for payment required errors (HTTP 402)
 */
export class ChatModelPaymentRequiredError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'ChatModelPaymentRequiredError';
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, ChatModelPaymentRequiredError);
    }
  }
  toString(): string {
    return `${this.name}: ${this.message}${this.cause ? ` (Caused by: ${this.cause})` : ''}`;
  }
}

/**
 * Checks if an error is a payment required error (HTTP 402)
 */
export function isPaymentRequiredError(error: unknown): boolean {
  if (!(error instanceof Error) || isPerMinuteLimit(error)) return false;
  const msg = error.message.toLowerCase();
  return (
    msg.match(/\b402\b/) !== null ||
    msg.includes('payment required') ||
    msg.includes('prepayment') ||
    msg.includes('credits are depleted') ||
    msg.includes('depleted') ||
    msg.includes('billing')
  );
}

/**
 * Checks if an error is related to extension conflicts
 *
 * @param error - The error to check
 * @returns boolean indicating if it's an extension conflict error
 */
export function isExtensionConflictError(error: unknown): boolean {
  const errorMessage = (error instanceof Error ? error.message : String(error)).toLowerCase();

  return errorMessage.includes('cannot access a chrome-extension') && errorMessage.includes('of different extension');
}

export class RequestCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RequestCancelledError';
  }
}

export class ExtensionConflictError extends Error {
  /**
   * Creates a new ExtensionConflictError
   *
   * @param message - The error message
   * @param cause - The original error that caused this error
   */
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'ExtensionConflictError';

    // Maintains proper stack trace for where our error was thrown
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, ExtensionConflictError);
    }
  }

  /**
   * Returns a string representation of the error
   */
  toString(): string {
    return `${this.name}: ${this.message}${this.cause ? ` (Caused by: ${this.cause})` : ''}`;
  }
}

/**
 * Custom error class for when maximum execution steps are reached
 */
export class MaxStepsReachedError extends Error {
  /**
   * Creates a new MaxStepsReachedError
   *
   * @param message - The localized error message (should use t('exec_errors_maxStepsReached'))
   * @param cause - The original error that caused this error
   */
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'MaxStepsReachedError';

    // Maintains proper stack trace for where our error was thrown
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, MaxStepsReachedError);
    }
  }

  /**
   * Returns a string representation of the error
   */
  toString(): string {
    return `${this.name}: ${this.message}${this.cause ? ` (Caused by: ${this.cause})` : ''}`;
  }
}

/**
 * Custom error class for when maximum consecutive failures are reached
 */
export class MaxFailuresReachedError extends Error {
  /**
   * Creates a new MaxFailuresReachedError
   *
   * @param message - The localized error message (should use t('exec_errors_maxFailuresReached'))
   * @param cause - The original error that caused this error
   */
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'MaxFailuresReachedError';

    // Maintains proper stack trace for where our error was thrown
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, MaxFailuresReachedError);
    }
  }

  /**
   * Returns a string representation of the error
   */
  toString(): string {
    return `${this.name}: ${this.message}${this.cause ? ` (Caused by: ${this.cause})` : ''}`;
  }
}

/**
 * Custom error class for when LLM response cannot be parsed into expected format
 */
export class ResponseParseError extends Error {
  /**
   * Creates a new ResponseParseError
   *
   * @param message - The error message describing the parsing failure
   * @param cause - The original error that caused this error
   */
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'ResponseParseError';
  }

  /**
   * Returns a string representation of the error
   */
  toString(): string {
    return `${this.name}: ${this.message}${this.cause ? ` (Caused by: ${this.cause})` : ''}`;
  }
}

/**
 * A plain-language sentence for the failures a person can fix themselves (key, credit, connection, rate limit), as an
 * i18n key, or null when the raw message is all there is to say. The raw message is still shown below it.
 */
export function friendlyFailureKey(error: unknown):
  | 'fail_badKey' | 'fail_tokenExpired' | 'fail_noCredit' | 'fail_offline' | 'fail_rateLimit' | 'fail_noAccess' | 'fail_modelGone' | 'models_check_ollamaOrigins' | null {
  if (!(error instanceof Error)) return null;
  if (isModelNotFoundError(error)) return 'fail_modelGone';
  if (isQuotaExhaustedError(error) || isPaymentRequiredError(error)) return 'fail_noCredit';
  // Before the key check: the 403 message itself mentions the API key.
  // ResponseError is what Ollama's client throws. It has no keys: a 403 there is Ollama turning the extension away.
  if (isForbiddenError(error)) return (error.cause as Error | undefined)?.name === 'ResponseError' ? 'models_check_ollamaOrigins' : 'fail_noAccess';
  // Google's words for an access token past its hour: the key was right when it was pasted.
  if (/\b401\b/.test(error.message) && /ACCESS_TOKEN_(EXPIRED|TYPE_UNSUPPORTED)|Expected OAuth 2 access token/i.test(error.message)) return 'fail_tokenExpired';
  if (isAuthenticationError(error)) return 'fail_badKey';
  if (isNetworkError(error)) return 'fail_offline';
  if (isRateLimitError(error)) return 'fail_rateLimit';
  return null;
}
