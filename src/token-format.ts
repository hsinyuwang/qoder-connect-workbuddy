/** Compact context-window label: 960000 -> "960K", 1000000 -> "1M", 1500000 -> "1.5M". */
export function formatContextWindow(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '-'
  if (value >= 1_000_000) {
    const m = Math.round(value / 100_000) / 10
    return `${Number.isInteger(m) ? String(m) : m.toFixed(1)}M`
  }
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`
  return String(Math.round(value))
}
