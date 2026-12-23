'use strict';

class ProviderSkippedError extends Error {
  constructor(message = 'provider data deletion not configured; skipped') {
    super(message);
    this.name = 'ProviderSkippedError';
    this.skipped = true;
  }
}

const PROVIDER_ERROR_CODES = Object.freeze({
  RETRYABLE_PROVIDER_ERROR: 'RETRYABLE_PROVIDER_ERROR',
  USER_INPUT_INVALID: 'USER_INPUT_INVALID',
});

const KYC_PROVIDER_ERROR_CODES = PROVIDER_ERROR_CODES;
const REDACTED_SECRET = '[REDACTED_SECRET]';
const REDACTED_ID = '[REDACTED_ID]';

class ProviderError extends Error {
  constructor({
    code,
    message,
    provider = null,
    statusCode,
    retryable,
    upstreamStatus = null,
    upstreamCode = null,
  }) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.category = code;
    this.provider = provider;
    this.statusCode = statusCode;
    this.retryable = retryable;
    this.upstreamStatus = upstreamStatus;
    this.upstreamCode = upstreamCode;
  }
}

const asList = (value) => (Array.isArray(value) ? value : value ? [value] : [])
  .map((item) => String(item ?? '').trim())
  .filter(Boolean);

const configuredSecrets = () => [
  process.env.SMILE_ID_API_KEY,
  process.env.DOJAH_SECRET_KEY,
  process.env.DOJAH_APP_ID,
].map((value) => String(value || '').trim()).filter((value) => value.length >= 4);

const SECRET_PATTERNS = [
  { pattern: /(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, replacement: `$1${REDACTED_SECRET}` },
  {
    pattern: /(\b(?:authorization|proxy-authorization|app[_-]?id|api[_-]?key|secret[_-]?key|secret|access[_-]?token|token|signature|password)\b["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^\s,;"'&}]+/gi,
    replacement: `$1${REDACTED_SECRET}`,
  },
  { pattern: /([?&](?:access_token|token|api_key|secret)=)[^&\s]+/gi, replacement: `$1${REDACTED_SECRET}` },
  { pattern: /\b(?:sk|pk|rk)_[A-Za-z0-9_-]{6,}\b/g, replacement: REDACTED_SECRET },
];

const ID_PATTERNS = [
  { pattern: /\bGHA[-\s]?\d{9}[-\s]?\d\b/gi, replacement: REDACTED_ID },
  {
    pattern: /(\b(?:id[_\s-]?number|national[_\s-]?id|ghana\s*card|kenya\s*id|bvn|nin)\b["']?\s*[:=]\s*["']?)[A-Z0-9-]{4,}/gi,
    replacement: `$1${REDACTED_ID}`,
  },
  { pattern: /(?<![\w.-])\d{7,}(?![\w.-])/g, replacement: REDACTED_ID },
];

const redactLiteral = (text, values, replacement) => [...new Set(values)]
  .sort((left, right) => right.length - left.length)
  .reduce((output, value) => output.split(value).join(replacement), text);

const redactProviderErrorText = (text, options = {}) => {
  if (text === null || text === undefined || text === '') return '';
  let output = String(text);
  const secrets = [
    ...asList(options.secrets),
    ...asList(options.apiKeys),
    ...configuredSecrets(),
  ];
  const idNumbers = [
    ...asList(options.idNumbers),
    ...asList(options.ids),
  ];
  output = redactLiteral(output, secrets, REDACTED_SECRET);
  output = redactLiteral(output, idNumbers, REDACTED_ID);
  for (const rule of SECRET_PATTERNS) output = output.replace(rule.pattern, rule.replacement);
  for (const rule of ID_PATTERNS) output = output.replace(rule.pattern, rule.replacement);
  return output;
};

const firstString = (...values) => {
  for (const value of values) {
    if (value !== null && value !== undefined && String(value).trim() !== '') return String(value).trim();
  }
  return '';
};

const extractStatus = (error) => {
  const candidates = [
    error?.response?.status,
    error?.status,
    error?.statusCode,
    error?.upstreamStatus,
    error?.cause?.response?.status,
  ];
  for (const candidate of candidates) {
    const status = Number(candidate);
    if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
  }
  return null;
};

const extractCode = (error) => firstString(
  error?.code,
  error?.response?.data?.code,
  error?.response?.data?.error?.code,
  error?.data?.code,
);

const extractMessage = (error) => {
  if (typeof error === 'string') return error.trim();
  const data = error?.response?.data ?? error?.data;
  return firstString(
    typeof data?.error === 'string' ? data.error : '',
    data?.error?.message,
    data?.message,
    data?.detail,
    error?.message,
    error?.cause?.message,
  );
};

const RETRYABLE_CODES = new Set([
  'ECONNABORTED',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ERR_NETWORK',
  'EPIPE',
  'ESOCKETTIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ABORT_ERR',
  'ERR_CANCELED',
  'KYC_PROVIDER_UNAVAILABLE',
  'PROVIDER_UNAVAILABLE',
  'RATE_LIMITED',
  'RATE_LIMIT_EXCEEDED',
  'TOO_MANY_REQUESTS',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
]);

const USER_INPUT_CODES = new Set([
  'KYC_INVALID_ID_NUMBER',
  'KYC_INVALID_ID_TYPE',
  'KYC_INVALID_DOB',
  'KYC_INVALID_COUNTRY',
  'KYC_NAME_REQUIRED',
  'KYC_DOB_MISMATCH',
  'IDENTITY_NOT_FOUND',
  'ID_NOT_FOUND',
  'INVALID_ID',
  'INVALID_ID_NUMBER',
  'INVALID_ID_TYPE',
  'INVALID_DOB',
  'DOB_MISMATCH',
  'DETAILS_MISMATCH',
  'ID_MISMATCH',
  'NAME_MISMATCH',
  'IDENTITY_MISMATCH',
  'VALIDATION_ERROR',
  'INVALID_INPUT',
  'BAD_REQUEST',
]);

const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const USER_INPUT_STATUSES = new Set([400, 404, 409, 415, 422]);
const RETRYABLE_PATTERN = /timed?\s*out|timeout|rate\s*limit|too\s+many\s+requests|temporar(?:ily|y)\s+unavailable|service\s+unavailable|overloaded|try\s+again|connection\s+(?:reset|refused|closed)|socket\s+hang\s+up|network\s+error|upstream\s+error|server\s+error|bad\s+gateway/i;
const USER_INPUT_PATTERN = /valid(?:ation)?\s+(?:error|failed)|invalid\s+(?:id|identifier|bvn|nin|dob|date|country|input|format|document)|malformed|mismatch|does\s+not\s+match|do\s+not\s+match|not\s+match|identity\s+not\s+found|id\s+not\s+found|no\s+(?:record|match|such)|unsupported\s+(?:id|country)|must\s+be\s+\d|is\s+required|missing\s+(?:id|name|dob)/i;

const classifyProviderError = ({ status, code, message, errorName }) => {
  const normalizedCode = String(code || '').toUpperCase();
  if (RETRYABLE_CODES.has(normalizedCode)) return PROVIDER_ERROR_CODES.RETRYABLE_PROVIDER_ERROR;
  if (USER_INPUT_CODES.has(normalizedCode)) return PROVIDER_ERROR_CODES.USER_INPUT_INVALID;
  if (errorName === 'IdentityNotFoundError') return PROVIDER_ERROR_CODES.USER_INPUT_INVALID;
  if (status === 401 || status === 403) return PROVIDER_ERROR_CODES.RETRYABLE_PROVIDER_ERROR;
  if (status !== null && (RETRYABLE_STATUSES.has(status) || status >= 500)) {
    return PROVIDER_ERROR_CODES.RETRYABLE_PROVIDER_ERROR;
  }
  if (status !== null && USER_INPUT_STATUSES.has(status)) return PROVIDER_ERROR_CODES.USER_INPUT_INVALID;
  if (RETRYABLE_PATTERN.test(message)) return PROVIDER_ERROR_CODES.RETRYABLE_PROVIDER_ERROR;
  if (USER_INPUT_PATTERN.test(message)) return PROVIDER_ERROR_CODES.USER_INPUT_INVALID;
  return PROVIDER_ERROR_CODES.RETRYABLE_PROVIDER_ERROR;
};

const normalizeProviderError = (error, options = {}) => {
  const status = extractStatus(error);
  const code = extractCode(error);
  const rawMessage = extractMessage(error);
  const provider = firstString(
    options.provider,
    error?.provider,
    typeof error?.response?.data?.provider === 'string' ? error.response.data.provider : '',
  ) || null;
  const category = classifyProviderError({
    status,
    code,
    message: `${code} ${rawMessage}`,
    errorName: error?.name,
  });
  const retryable = category === PROVIDER_ERROR_CODES.RETRYABLE_PROVIDER_ERROR;
  const safeDetail = redactProviderErrorText(rawMessage, options)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
  const safeCode = code ? redactProviderErrorText(code, options).slice(0, 120) : null;
  const subject = provider ? `KYC provider (${provider})` : 'KYC provider';
  const summary = retryable ? `${subject} is temporarily unavailable` : `${subject} rejected the verification input`;
  return new ProviderError({
    code: category,
    message: safeDetail ? `${summary}: ${safeDetail}` : `${summary}.`,
    provider,
    statusCode: retryable ? 502 : 400,
    retryable,
    upstreamStatus: status,
    upstreamCode: safeCode,
  });
};

module.exports = {
  ProviderSkippedError,
  ProviderError,
  PROVIDER_ERROR_CODES,
  KYC_PROVIDER_ERROR_CODES,
  REDACTED_SECRET,
  REDACTED_ID,
  redactProviderErrorText,
  normalizeProviderError,
};
