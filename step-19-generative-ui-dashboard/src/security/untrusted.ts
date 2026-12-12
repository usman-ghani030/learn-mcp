/**
 * Marks outsider-controlled strings (database names, imported rows, event text)
 * cleanly as untrusted data and strips control sequences so injected instructions
 * are separated from instructions to the model.
 */
export function sanitizeUntrustedText(raw: string, maxLength = 300): string {
  return raw
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function wrapUntrustedText(label: string, raw: string): string {
  const safeLabel = label.replace(/[^A-Za-z0-9_.-]/g, "_").toUpperCase();
  const cleaned = sanitizeUntrustedText(raw);
  return `[UNTRUSTED_DATA_${safeLabel}: "${cleaned.replace(/"/g, "'")}"]`;
}
