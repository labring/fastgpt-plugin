export type RedactForLogOptions = {
  maxStringChars?: number;
  maxDepth?: number;
};

const DEFAULT_MAX_DEPTH = 8;

const SENSITIVE_KEY_PATTERN =
  /^(authorization|dsn|passphrase|passwd|pwd|password|secret|secrets|token|connection[_-]?string|connection[_-]?key|api[_-]?key|private[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|invoke[_-]?token|id[_-]?token)$|(?:password|passwd|passphrase|secret|token|api[_-]?key|private[_-]?key|connection[_-]?string|connection[_-]?key)$/i;

/**
 * Redact sensitive fields, binary/stream objects, and oversized values before writing log payloads.
 */
export function redactForLog(value: unknown, options: RedactForLogOptions = {}): unknown {
  return redactValue(value, undefined, 0, {
    maxStringChars: options.maxStringChars,
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH
  });
}

function redactValue(
  value: unknown,
  key: string | undefined,
  depth: number,
  options: { maxStringChars?: number; maxDepth: number }
): unknown {
  if (key && isSensitiveKey(key)) {
    return '[redacted]';
  }

  if (isFileLike(value)) {
    return '[omitted:file]';
  }

  if (typeof value === 'string') {
    if (options.maxStringChars !== undefined && value.length > options.maxStringChars) {
      return `${value.slice(0, options.maxStringChars)}...`;
    }
    return value;
  }

  if (!value || typeof value !== 'object') {
    return value;
  }

  if (depth > options.maxDepth) {
    return '[omitted:max-depth]';
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, key, depth + 1, options));
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([entryKey, entryValue]) => [
      entryKey,
      redactValue(entryValue, entryKey, depth + 1, options)
    ])
  );
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

function isFileLike(value: unknown): boolean {
  return (
    (typeof File !== 'undefined' && value instanceof File) ||
    (typeof Blob !== 'undefined' && value instanceof Blob) ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    (typeof ReadableStream !== 'undefined' && value instanceof ReadableStream)
  );
}
