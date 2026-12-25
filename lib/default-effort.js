const THINKING_LEVELS = [
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max'
];
export const WORKBUDDY_DEFAULT_EFFORT = 'high';
export function declaredEfforts(reasoning) {
    const supported = reasoning?.supportedEfforts ?? [];
    return THINKING_LEVELS.filter((level)=>supported.includes(level));
}
export function defaultEffortFor(model, saved = {}) {
    const declared = declaredEfforts(model.reasoning);
    if (declared.length === 0) return undefined;
    const asked = saved[model.id];
    if (typeof asked === 'string' && declared.includes(asked)) return asked;
    const upstreamDefault = model.reasoning?.defaultEffort;
    if (typeof upstreamDefault === 'string' && declared.includes(upstreamDefault)) return upstreamDefault;
    return declared[Math.floor(declared.length / 2)];
}
export function selectableEfforts(reasoning) {
    return declaredEfforts(reasoning);
}


//# sourceURL=default-effort.ts