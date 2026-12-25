export const WORKBUDDY_BUSY_LEVELS = [
    'idle',
    'normal',
    'busy',
    'congested',
    'unavailable',
    'unknown'
];
export const WORKBUDDY_BUSY_BATCH_SIZE = 50;
export function normalizeBusyLevel(value) {
    return typeof value === 'string' && WORKBUDDY_BUSY_LEVELS.includes(value) ? value : 'unknown';
}
export function parseBusyLevels(entries) {
    const levels = new Map();
    for (const entry of Array.isArray(entries) ? entries : []){
        if (typeof entry !== 'object' || entry === null) continue;
        const raw = entry;
        const id = typeof raw['model'] === 'string' ? raw['model'] : '';
        if (id === '') continue;
        levels.set(id, normalizeBusyLevel(raw['busy_level']));
    }
    return levels;
}
export function batchModelIds(ids, size = WORKBUDDY_BUSY_BATCH_SIZE) {
    const unique = [
        ...new Set(ids.filter((id)=>id !== ''))
    ];
    const batches = [];
    for(let index = 0; index < unique.length; index += size){
        batches.push(unique.slice(index, index + size));
    }
    return batches;
}
const BUSY_LABELS_ZH = {
    idle: '空闲',
    busy: '轻微拥堵',
    congested: '极度拥堵',
    unavailable: '不可用'
};
const BUSY_LABELS_EN = {
    idle: 'Idle',
    busy: 'Slightly congested',
    congested: 'Extremely congested',
    unavailable: 'Unavailable'
};
export function busyLabel(level, locale = 'zh') {
    return (locale === 'en' ? BUSY_LABELS_EN : BUSY_LABELS_ZH)[level];
}
export const BUSY_ICONS = [
    'idle',
    'normal',
    'busy',
    'congested',
    'unavailable'
];
export function busyIcon(level) {
    if (level === undefined) return undefined;
    if (level === 'unknown') return undefined;
    return level;
}
export function busySymbol(level) {
    switch(level){
        case 'congested':
            return '🧍🧍🧍';
        case 'busy':
            return '🧍🧍';
        case 'normal':
            return '🧍';
        case 'idle':
            return '🚀';
        case 'unavailable':
            return '🚫';
        default:
            return '';
    }
}
export function busyDisplaySuffix(level, locale = 'zh') {
    if (level === undefined || !DRAWN_IN_PICKER.has(level)) return '';
    const symbol = busySymbol(level);
    if (symbol === '') return '';
    return ` ${symbol}`;
}
const DRAWN_IN_PICKER = new Set([
    'idle',
    'normal',
    'busy',
    'congested',
    'unavailable'
]);
export function attachBusyLevels(models, levels) {
    return models.map((model)=>{
        const level = levels.get(model.id);
        return level === undefined || level === model.busyLevel ? model : {
            ...model,
            busyLevel: level
        };
    });
}


//# sourceURL=busy.ts