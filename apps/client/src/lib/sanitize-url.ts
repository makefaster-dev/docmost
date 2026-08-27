import { sanitizeUrl as braintreeSanitizeUrl } from "@braintree/sanitize-url";

/**
 * Same behavior as the sanitizeUrl exported by @docmost/editor-ext, but
 * defined locally so boot-critical modules do not pull the whole editor
 * extension barrel (tiptap/prosemirror) into the entry chunk.
 */
export function sanitizeUrl(url: string | undefined): string {
  if (!url) return "";

  const sanitized = braintreeSanitizeUrl(url);

  // Return empty string instead of "about:blank"
  return sanitized === "about:blank" ? "" : sanitized;
}
