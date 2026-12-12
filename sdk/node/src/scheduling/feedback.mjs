import {
  AREA_PROBE_FEEDBACK_OUTCOMES,
  AREA_PROBE_PRESSURE_LEVELS,
} from "./policy.mjs";

export const AREA_PROBE_FAILURE_CATEGORIES = Object.freeze({
  TIMEOUT: "timeout",
  RATE_LIMIT: "rate-limit",
  SERVER_ERROR: "server-error",
  QUOTA: "quota",
  TRANSPORT: "transport",
  OTHER: "other",
});

export function classifyAreaProbeFailure(error) {
  const message = String(error?.requestDiagnostics?.error ?? error?.message ?? error ?? "");
  const normalizedMessage = message.toLowerCase();
  const status = normalizeHttpStatus(error?.status ?? error?.statusCode ?? error?.response?.status);
  const code = String(error?.code ?? error?.cause?.code ?? "").toUpperCase();
  const name = String(error?.name ?? "").toLowerCase();
  const retryAfterMs = normalizeRetryAfterMillis(error?.retryAfterMs);

  let category = AREA_PROBE_FAILURE_CATEGORIES.OTHER;
  let pressure = AREA_PROBE_PRESSURE_LEVELS.TRANSIENT;
  if (
    name === "timeouterror"
    || code === "ETIMEDOUT"
    || code === "UND_ERR_CONNECT_TIMEOUT"
    || /(?:timed?\s*out|timeout|aborted due to timeout)/i.test(message)
  ) {
    category = AREA_PROBE_FAILURE_CATEGORIES.TIMEOUT;
  } else if (status === 429 || /(?:http\s*)?429\b|too many requests|rate[ -]?limit/i.test(message)) {
    category = AREA_PROBE_FAILURE_CATEGORIES.RATE_LIMIT;
    pressure = AREA_PROBE_PRESSURE_LEVELS.THROTTLE;
  } else if (/\bquota\b|over[_ -]?query[_ -]?limit|resource[_ -]?exhausted|daily limit/i.test(normalizedMessage)) {
    category = AREA_PROBE_FAILURE_CATEGORIES.QUOTA;
    pressure = AREA_PROBE_PRESSURE_LEVELS.THROTTLE;
  } else if ((status !== null && status >= 500 && status <= 599) || /\bhttp\s+5\d\d\b/i.test(message)) {
    category = AREA_PROBE_FAILURE_CATEGORIES.SERVER_ERROR;
  } else if (
    code === "ECONNRESET"
    || code === "ECONNREFUSED"
    || code === "ENOTFOUND"
    || code === "EAI_AGAIN"
    || /fetch failed|network error|socket hang up/i.test(message)
  ) {
    category = AREA_PROBE_FAILURE_CATEGORIES.TRANSPORT;
  }

  return Object.freeze({
    outcome: AREA_PROBE_FEEDBACK_OUTCOMES.FAILURE,
    pressure,
    category,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
}

export function createAreaProbeHttpError(label, response, options = {}) {
  const status = normalizeHttpStatus(response?.status);
  const statusText = status ?? String(response?.status ?? "unknown");
  const error = new Error(`${label} HTTP ${statusText}`);
  error.name = "AreaProbeHttpError";
  if (status !== null) error.status = status;
  const retryAfterHeader = response?.headers?.get?.("retry-after");
  const retryAfterMs = parseRetryAfterMillis(retryAfterHeader, options.nowMillis ?? Date.now());
  if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs;
  return error;
}

export function parseRetryAfterMillis(value, nowMillis = Date.now()) {
  if (value === undefined || value === null || String(value).trim() === "") return undefined;
  const text = String(value).trim();
  const seconds = Number(text);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);
  const timestamp = Date.parse(text);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.max(0, Math.ceil(timestamp - Number(nowMillis)));
}

function normalizeHttpStatus(value) {
  const status = Number(value);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

function normalizeRetryAfterMillis(value) {
  if (value === undefined || value === null) return undefined;
  const millis = Number(value);
  return Number.isFinite(millis) && millis >= 0 ? Math.ceil(millis) : undefined;
}
