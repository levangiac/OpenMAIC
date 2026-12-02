/**
 * Clean a credential the way it was most likely pasted. Keys are copied from
 * dashboards, `.env` lines, curl examples and wrapped terminal output, which
 * add what is not part of the key: surrounding spaces, line breaks, wrapping
 * quotes and an `Authorization` scheme. None of them can be part of a key, so
 * removing them cannot change a valid one.
 */
export function normalizeSecretInput(raw: string): string {
  let value = raw.replace(/[\r\n]+/g, '').trim();
  const quoted = /^(["'`])(.*)\1$/.exec(value);
  if (quoted) value = quoted[2].trim();
  return value.replace(/^bearer\s+/i, '');
}
