export const WORKBUDDY_CREDENTIAL_OWNERS = [
    'plugin',
    'desktop',
    'import',
    'unknown'
];
export function isWorkBuddyCredentialOwner(value) {
    return typeof value === 'string' && WORKBUDDY_CREDENTIAL_OWNERS.includes(value);
}
export function isRenewableCredentialOwner(owner) {
    return owner === 'plugin';
}
export function isReadOnlyCredentialOwner(owner) {
    return owner === 'desktop' || owner === 'import';
}
export function isExpiredReadOnlyOwner(owner, expiresAtMs, nowMs = Date.now()) {
    if (!isReadOnlyCredentialOwner(owner)) return false;
    return expiresAtMs === undefined || expiresAtMs <= 0 || nowMs >= expiresAtMs;
}
export function isAuthoritativeVaultOwner(owner) {
    return owner === 'plugin' || owner === 'import';
}


//# sourceURL=credential-owner.ts