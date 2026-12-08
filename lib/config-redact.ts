/**
 * Display-only masking of secret-like configuration values.
 *
 * `agent_config get` used to print agent-config.json verbatim, so the HTTP
 * bridge token (and any key a user added by hand) landed in the transcript.
 * These helpers mask what is SHOWN; loadConfig() and everything that uses
 * the config internally keep the real values. Kept out of lib/config.ts on
 * purpose: that file is part of the exec-gate hook bundle.
 */

/** Prefix of every placeholder; agent_config set refuses values containing it. */
export const REDACTED_PREFIX = "[redacted";

/** Names whose value is a reference to a secret, not the secret itself. */
const REFERENCE_SUFFIX = /(env|envvar|file|path|dir|directory)$/;

const SECRET_NAME =
  /(token|secret|password|passwd|passphrase|apikey|accesskey|privatekey|signingkey|credential|bearer|authorization|cookie|hmac)/;

/** Values that are credentials whatever key they sit under. */
const SECRET_VALUE = [
  /^bearer\s+\S{8,}/i,
  /^sk[-_](?:live_|test_|proj-|ant-)?[A-Za-z0-9_-]{16,}$/,
  /^xox[abposr]-[A-Za-z0-9-]{10,}$/,
  /^(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}$/,
  /^github_pat_[A-Za-z0-9_]{20,}$/,
  /^glpat-[A-Za-z0-9_-]{16,}$/,
  /^AKIA[0-9A-Z]{16}$/,
  /^AIza[0-9A-Za-z_-]{30,}$/,
  /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/,
];

/** URL userinfo password: scheme://user:password@host */
const URL_PASSWORD = /^([a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:)([^/\s@]+)(@)/i;

export function isSecretKeyName(name: string): boolean {
  const n = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!n || REFERENCE_SUFFIX.test(n)) return false;
  if (n === "key" || n === "auth" || n === "pass" || n === "pwd") return true;
  if (SECRET_NAME.test(n)) return true;
  return n.endsWith("key") && !/(publickey|hotkey|keymap)$/.test(n);
}

/** True when any segment of a dotted key path names a secret (e.g. "http.token"). */
export function isSecretKeyPath(dotted: string): boolean {
  return dotted.split(".").some(isSecretKeyName);
}

export function maskSecret(value: string): string {
  return `${REDACTED_PREFIX} · ${value.length} chars]`;
}

function looksLikeSecretValue(value: string): boolean {
  return SECRET_VALUE.some((re) => re.test(value.trim()));
}

function redactNode(value: unknown, secretContext: boolean, depth: number): unknown {
  if (depth > 32) return value;
  if (typeof value === "string") {
    if (value === "") return value; // "" means "not set" (e.g. no bridge auth) — show it
    if (secretContext || looksLikeSecretValue(value)) return maskSecret(value);
    const url = value.match(URL_PASSWORD);
    return url ? value.replace(URL_PASSWORD, `$1${maskSecret(url[2])}$3`) : value;
  }
  if (Array.isArray(value)) return value.map((v) => redactNode(v, secretContext, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactNode(v, secretContext || isSecretKeyName(k), depth + 1);
    }
    return out;
  }
  // Numbers, booleans and null are never credentials on their own (and
  // keeping them visible keeps e.g. "maxTokens": 4096 readable).
  return value;
}

/** Deep copy of `config` with secret-like values masked. Never mutates the input. */
export function redactConfigForDisplay<T>(config: T): T {
  return redactNode(config, false, 0) as T;
}

/** Mask a value about to be echoed for `agent_config set <dottedKey>`. */
export function redactValueForDisplay(dottedKey: string, value: unknown): unknown {
  return redactNode(value, isSecretKeyPath(dottedKey), 0);
}

/** True when a value (or anything nested in it) is a placeholder from this module. */
export function containsRedactionPlaceholder(value: unknown): boolean {
  if (typeof value === "string") return value.includes(REDACTED_PREFIX);
  if (Array.isArray(value)) return value.some(containsRedactionPlaceholder);
  if (value && typeof value === "object") return Object.values(value as Record<string, unknown>).some(containsRedactionPlaceholder);
  return false;
}
