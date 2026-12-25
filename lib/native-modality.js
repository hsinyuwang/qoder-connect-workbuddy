export const NATIVE_MODALITY_BY_MODEL_ID = {
    'deepseek-v4-pro': 'text',
    'glm-5.1': 'text',
    'glm-5.2': 'text',
    'glm-5.3': 'text',
    'hy3': 'text',
    'deepseek-v4.1-flash': 'multimodal',
    'glm-5.3-flash': 'multimodal',
    'glm-5v-turbo': 'multimodal',
    'kimi-k2.6': 'multimodal',
    'kimi-k2.7': 'multimodal',
    'kimi-k3-1': 'multimodal',
    'minimax-m3': 'multimodal',
    'hy4free': 'multimodal',
    'hy4std': 'multimodal',
    'minimax-m3.1-flash': 'multimodal',
    'space-bunny': 'multimodal'
};
export const ROUTER_MODEL_IDS = new Set([
    'auto',
    'default-model'
]);
export function isRouterModelId(modelId) {
    return ROUTER_MODEL_IDS.has(modelId);
}
export function nativeModalityOf(modelId) {
    if (isRouterModelId(modelId)) return 'router';
    const exact = NATIVE_MODALITY_BY_MODEL_ID[modelId];
    if (exact !== undefined) return exact;
    if (modelId.startsWith('hy4')) return 'multimodal';
    return 'unknown';
}
export function imageDefaultFor(info) {
    if (info.supportsImages === false) return false;
    return nativeModalityOf(info.id) === 'multimodal';
}


//# sourceURL=native-modality.ts