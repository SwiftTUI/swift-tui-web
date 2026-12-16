export const maximumDiagnosticText = 16_384;

// Diagnostics may contain the page, worker and WASM URLs, including
// credentials or signed asset queries. Keep wasm-function indices and
// offsets. Do not serialize arbitrary exception properties, causes or inputs.
export function diagnosticText(
  value: unknown,
  limit = maximumDiagnosticText,
): string {
  if (typeof value !== "string") return "";
  return value
    .slice(0, limit)
    .replace(/\b(?:https?|wss?|file|blob|data|ftp):\S*/gi, "<url>")
    .replace(/(^|[^:])\/\/\S+/g, "$1<url>")
    .replace(/[?#]\S*/g, "")
    .slice(0, limit);
}
