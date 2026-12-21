/**
 * Errors raised by pension provider clients. `code` is stable and safe to show
 * to the renderer; `message` may include provider detail and is for logs only.
 */

const PENSION_ERROR_CODES = Object.freeze({
  INVALID_CREDENTIALS: 'invalid_credentials', // provider rejected the ID / phone
  INVALID_OTP: 'invalid_otp', // the SMS code was wrong or expired
  TOKEN_EXPIRED: 'token_expired', // long-term token rejected: verify the phone again
  ACCOUNT_BLOCKED: 'account_blocked',
  NETWORK_ERROR: 'network_error', // HTTP failure / timeout
  UNEXPECTED_RESPONSE: 'unexpected_response', // the provider's API changed shape
});

class PensionProviderError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message || code);
    this.name = 'PensionProviderError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

module.exports = { PENSION_ERROR_CODES, PensionProviderError };
