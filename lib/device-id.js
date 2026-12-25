import { createHash } from 'node:crypto';
export const WORKBUDDY_DEVICE_ID_LENGTH = 36;
export const WORKBUDDY_DEVICE_SALT_LENGTH = 64;
const DEVICE_ID_NAMESPACE = 'dsh-connect-workbuddy/device/v1';
const DEVICE_ID_PATTERN = /^[0-9a-f]{36}$/u;
const DEVICE_SALT_PATTERN = /^[0-9a-f]{64}$/u;
export function deriveDeviceId(uid, purpose, salt) {
    if (uid === '' || salt === '') return '';
    return createHash('sha256').update(`${DEVICE_ID_NAMESPACE}\0${salt}\0${purpose}\0${uid}`, 'utf8').digest('hex').slice(0, WORKBUDDY_DEVICE_ID_LENGTH);
}
export function isDeviceId(value) {
    return DEVICE_ID_PATTERN.test(value);
}
export function isDeviceSalt(value) {
    return DEVICE_SALT_PATTERN.test(value);
}


//# sourceURL=device-id.ts