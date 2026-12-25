export function formatContextWindow(value) {
    if (!Number.isFinite(value) || value <= 0) return '-';
    if (value >= 1_000_000) {
        const m = Math.round(value / 100_000) / 10;
        return `${Number.isInteger(m) ? String(m) : m.toFixed(1)}M`;
    }
    if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
    return String(Math.round(value));
}


//# sourceURL=token-format.ts