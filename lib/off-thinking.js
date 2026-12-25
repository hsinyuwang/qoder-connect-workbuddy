export const REFUSES_OFF_MODEL_IDS = new Set([
    'deepseek-v4.1-flash',
    'deepseek-v4.1-flash-sg',
    'deepseek-v4-pro',
    'primary-model',
    'gpt-6-astra',
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
    'gemini-3.5-flash'
]);
export function offDefaultFor(info) {
    return info.reasoning?.canDisableThinking === true && !REFUSES_OFF_MODEL_IDS.has(info.id);
}
export function defaultOffModelIds(models) {
    return models.filter(offDefaultFor).map((model)=>model.id);
}
const REFUSAL_RING = 20;
const observedRefusals = [];
export function recordRefusal(report) {
    observedRefusals.unshift(report);
    if (observedRefusals.length > REFUSAL_RING) observedRefusals.length = REFUSAL_RING;
}
export function recentRefusals() {
    return [
        ...observedRefusals
    ];
}
export function lastRefusalFor(modelId) {
    return observedRefusals.find((report)=>report.modelId === modelId);
}
export function forgetRefusals() {
    observedRefusals.length = 0;
}
export function offRefused(modelId) {
    return REFUSES_OFF_MODEL_IDS.has(modelId);
}
export function withEffectiveOff(models, selection) {
    return models.map((model)=>model.reasoning === undefined ? model : {
            ...model,
            reasoning: {
                ...model.reasoning,
                canDisableThinking: selection.has(model.id) && !offRefused(model.id)
            }
        });
}


//# sourceURL=off-thinking.ts