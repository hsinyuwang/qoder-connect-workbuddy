import { createHash } from 'node:crypto';
export function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function mergeProbes(...lists) {
    const byAccount = new Map();
    for (const list of lists){
        for (const item of list){
            if (!isRecord(item) || typeof item['accountId'] !== 'string' || item['accountId'] === '') continue;
            const atMs = typeof item['atMs'] === 'number' ? item['atMs'] : 0;
            const row = {
                ...item,
                accountId: item['accountId'],
                atMs
            };
            const previous = byAccount.get(row.accountId);
            if (previous === undefined) {
                byAccount.set(row.accountId, row['status'] !== undefined && typeof row['statusAtMs'] !== 'number' ? {
                    ...row,
                    statusAtMs: atMs
                } : row);
                continue;
            }
            if (row.atMs >= previous.atMs) {
                const next = row['status'] !== undefined ? {
                    ...row,
                    statusAtMs: typeof row['statusAtMs'] === 'number' ? row['statusAtMs'] : atMs
                } : row;
                if (next['status'] === undefined && previous['status'] !== undefined) {
                    next['status'] = previous['status'];
                    const previousStatusAt = typeof previous['statusAtMs'] === 'number' ? previous['statusAtMs'] : previous.atMs;
                    next['statusAtMs'] = previousStatusAt;
                }
                byAccount.set(row.accountId, next);
            } else if (previous['status'] === undefined && row['status'] !== undefined) {
                byAccount.set(row.accountId, {
                    ...previous,
                    status: row['status'],
                    statusAtMs: typeof row['statusAtMs'] === 'number' ? row['statusAtMs'] : atMs
                });
            }
        }
    }
    return [
        ...byAccount.values()
    ];
}
export function maskApiKey(apiKey) {
    if (apiKey.length <= 10) return apiKey === '' ? '(not generated yet)' : '••••••';
    return `${apiKey.slice(0, 5)}…${apiKey.slice(-4)}`;
}
export function configRevision(config) {
    const copy = structuredClone(config);
    copy.gateway.apiKey = '';
    return createHash('sha256').update(JSON.stringify(copy)).digest('hex').slice(0, 16);
}


//# sourceURL=panel/utils.ts