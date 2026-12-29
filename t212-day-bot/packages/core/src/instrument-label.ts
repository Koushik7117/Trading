export function formatInstrumentLabel(
  ticker: string,
  name: string | null | undefined,
): string {
  const trimmed = name?.trim();
  return trimmed ? `${ticker} — ${trimmed}` : ticker;
}
