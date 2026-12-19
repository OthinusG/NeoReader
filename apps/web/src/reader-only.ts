/**
 * Central reader-only switch. The shipping default hides library management
 * surfaces while keeping their code, storage and APIs intact. Developers can
 * restore them with an explicit Vite build or dev flag:
 * VITE_NEOREAD_READER_ONLY=0 pnpm dev
 */
const managementFlags = new Set(["0", "false", "off", "no"]);

export function parseReaderOnlyFlag(value: unknown): boolean {
  if (typeof value !== "string") return true;
  return !managementFlags.has(value.trim().toLowerCase());
}

export const readerOnly = parseReaderOnlyFlag(
  import.meta.env.VITE_NEOREAD_READER_ONLY,
);
