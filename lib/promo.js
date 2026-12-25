function record(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
}
function text(value) {
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
function minutesOfClock(value) {
    if (typeof value !== 'string') return undefined;
    const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
    if (match === null) return undefined;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return undefined;
    if (minutes > 59) return undefined;
    if (hours > 24) return undefined;
    if (hours === 24) return minutes === 0 ? 24 * 60 : undefined;
    return hours * 60 + minutes;
}
function parseInstant(value) {
    const raw = text(value);
    if (raw === undefined) return undefined;
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? undefined : ms;
}
function parseModelIds(value) {
    if (!Array.isArray(value)) return undefined;
    const ids = [];
    for (const entry of value){
        const id = text(entry);
        if (id !== undefined && !ids.includes(id)) ids.push(id);
    }
    return ids.length === 0 ? undefined : ids;
}
function parseBadge(value) {
    const raw = record(value);
    if (raw === undefined) return undefined;
    const label = text(raw['label']) ?? text(raw['labelEn']) ?? text(raw['shortLabel']) ?? text(raw['shortLabelEn']);
    if (label === undefined) return undefined;
    const labelEn = text(raw['labelEn']);
    const shortLabel = text(raw['shortLabel']);
    const shortLabelEn = text(raw['shortLabelEn']);
    const color = text(raw['color']);
    const display = raw['display'] === 'activeOnly' ? 'activeOnly' : undefined;
    return {
        label,
        ...labelEn === undefined ? {} : {
            labelEn
        },
        ...shortLabel === undefined ? {} : {
            shortLabel
        },
        ...shortLabelEn === undefined ? {} : {
            shortLabelEn
        },
        ...color === undefined ? {} : {
            color
        },
        ...display === undefined ? {} : {
            display
        }
    };
}
function parseHover(value) {
    const raw = record(value);
    if (raw === undefined) return undefined;
    const textZh = text(raw['textZh']);
    const textEn = text(raw['textEn']);
    if (textZh === undefined && textEn === undefined) return undefined;
    return {
        ...textZh === undefined ? {} : {
            textZh
        },
        ...textEn === undefined ? {} : {
            textEn
        }
    };
}
function shapeOf(value) {
    if (typeof value === 'number') return 'number';
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    return typeof value;
}
function parseDaily(value, label) {
    if (!Array.isArray(value)) return undefined;
    const windows = [];
    for (const entry of value){
        const raw = record(entry);
        if (raw === undefined) continue;
        const start = text(raw['start']);
        const end = text(raw['end']);
        if (start === undefined || end === undefined || minutesOfClock(start) === undefined || minutesOfClock(end) === undefined) {
            try {
                console.warn(`[dsh-connect-workbuddy] promotion "${label}": dropped an unreadable daily window ` + `(start: ${shapeOf(raw['start'])}, end: ${shapeOf(raw['end'])}); ` + 'the upstream may have changed the time format');
            } catch  {}
            continue;
        }
        windows.push({
            start,
            end
        });
    }
    return windows.length === 0 ? undefined : windows;
}
function multiplierOfCredits(value) {
    const raw = text(value);
    if (raw === undefined) return undefined;
    const stripped = raw.replace(/x$/i, '').trim();
    if (stripped === '') return undefined;
    const parsed = Number(stripped);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}
function parseDiscount(value) {
    const raw = record(value);
    if (raw === undefined) return undefined;
    const fromString = multiplierOfCredits(raw['discountedCredits']);
    const fromFactor = typeof raw['factor'] === 'number' && Number.isFinite(raw['factor']) && raw['factor'] >= 0 ? raw['factor'] : undefined;
    const multiplier = fromString ?? fromFactor;
    const displayMode = raw['displayMode'] === 'replace' || raw['displayMode'] === 'strikethrough' ? raw['displayMode'] : undefined;
    if (multiplier === undefined && displayMode === undefined) return undefined;
    return {
        ...multiplier === undefined ? {} : {
            multiplier
        },
        ...displayMode === undefined ? {} : {
            displayMode
        }
    };
}
function parseSchedule(value, label) {
    const raw = record(value);
    if (raw === undefined) return undefined;
    const timezone = text(raw['timezone']);
    const validFrom = parseInstant(raw['validFrom']);
    const validUntil = parseInstant(raw['validUntil']);
    const daily = parseDaily(raw['daily'], label);
    const dailyUnusable = daily === undefined && Array.isArray(raw['daily']) && raw['daily'].length > 0;
    if (timezone === undefined && validFrom === undefined && validUntil === undefined && daily === undefined && !dailyUnusable) return undefined;
    return {
        ...timezone === undefined ? {} : {
            timezone
        },
        ...validFrom === undefined ? {} : {
            validFrom
        },
        ...validUntil === undefined ? {} : {
            validUntil
        },
        ...daily === undefined ? {} : {
            daily
        },
        ...dailyUnusable ? {
            dailyUnusable: true
        } : {}
    };
}
function parsePromo(value, source) {
    const raw = record(value);
    if (raw === undefined) return undefined;
    if (raw['enabled'] === false) return undefined;
    const modelIds = parseModelIds(raw['modelIds']);
    if (modelIds === undefined) return undefined;
    const badge = parseBadge(raw['badge']);
    if (badge === undefined) return undefined;
    const hover = parseHover(raw['hover']);
    const id = text(raw['id']) ?? `${source}:${modelIds.join(',')}`;
    const schedule = parseSchedule(raw['schedule'], id);
    const discount = parseDiscount(raw['discount']);
    const priority = typeof raw['priority'] === 'number' && Number.isFinite(raw['priority']) ? raw['priority'] : 0;
    return {
        id,
        source,
        modelIds,
        badge,
        ...hover === undefined ? {} : {
            hover
        },
        ...schedule === undefined ? {} : {
            schedule
        },
        ...discount === undefined ? {} : {
            discount
        },
        priority
    };
}
export function parseWorkBuddyPromos(rawPromotions, rawTiers) {
    const promos = [];
    for (const entry of Array.isArray(rawPromotions) ? rawPromotions : []){
        const promo = parsePromo(entry, 'promotion');
        if (promo !== undefined) promos.push(promo);
    }
    for (const entry of Array.isArray(rawTiers) ? rawTiers : []){
        const tier = parsePromo(entry, 'tier');
        if (tier !== undefined) promos.push(tier);
    }
    return promos;
}
export function attachPromos(models, promos) {
    if (promos.length === 0) return [
        ...models
    ];
    const byModel = new Map();
    for (const promo of promos){
        for (const modelId of promo.modelIds){
            const list = byModel.get(modelId);
            if (list === undefined) byModel.set(modelId, [
                promo
            ]);
            else list.push(promo);
        }
    }
    return models.map((model)=>{
        const list = byModel.get(model.id);
        if (list === undefined) return model;
        return {
            ...model,
            promos: [
                ...list
            ].sort((a, b)=>b.priority - a.priority)
        };
    });
}
function zonedMinutes(nowMs, timeZone) {
    const zone = timeZone ?? 'UTC';
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: zone,
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23'
        }).formatToParts(new Date(nowMs));
        const hour = Number(parts.find((part)=>part.type === 'hour')?.value ?? '0');
        const minute = Number(parts.find((part)=>part.type === 'minute')?.value ?? '0');
        if (!Number.isFinite(hour) || !Number.isFinite(minute)) return 0;
        return hour * 60 + minute;
    } catch  {
        return 0;
    }
}
function withinDailyWindows(windows, nowMinutes) {
    return windows.some((window)=>{
        const start = minutesOfClock(window.start);
        const end = minutesOfClock(window.end);
        if (start === undefined || end === undefined) return false;
        if (start === end) return true;
        if (end > start) return nowMinutes >= start && nowMinutes < end;
        return nowMinutes >= start || nowMinutes < end;
    });
}
export function promoWithinAbsoluteWindow(promo, nowMs) {
    const schedule = promo.schedule;
    if (schedule === undefined) return true;
    if (schedule.validFrom !== undefined && nowMs < schedule.validFrom) return false;
    if (schedule.validUntil !== undefined && nowMs >= schedule.validUntil) return false;
    return true;
}
export function promoWithinDailyWindow(promo, nowMs) {
    const schedule = promo.schedule;
    if (schedule === undefined) return true;
    if (schedule.dailyUnusable === true) return false;
    if (schedule.daily === undefined || schedule.daily.length === 0) return true;
    return withinDailyWindows(schedule.daily, zonedMinutes(nowMs, schedule.timezone));
}
export function promoActiveAt(promo, nowMs) {
    return promoWithinAbsoluteWindow(promo, nowMs) && promoWithinDailyWindow(promo, nowMs);
}
function hasSchedule(promo) {
    return promo.schedule !== undefined;
}
export function selectPromoMultiplier(promos, nowMs) {
    if (promos === undefined || promos.length === 0) return undefined;
    const sorted = [
        ...promos
    ].sort((a, b)=>b.priority - a.priority || (a.source === b.source ? 0 : a.source === 'promotion' ? -1 : 1));
    for (const promo of sorted){
        const discount = promo.discount;
        if (discount === undefined || discount.multiplier === undefined) continue;
        if (discount.displayMode !== 'replace' && discount.displayMode !== 'strikethrough') continue;
        if (!promoActiveAt(promo, nowMs)) continue;
        return discount.multiplier;
    }
    return undefined;
}
export function selectPromoBadge(promos, nowMs) {
    if (promos === undefined || promos.length === 0) return undefined;
    const sorted = [
        ...promos
    ].sort((a, b)=>b.priority - a.priority || (a.source === b.source ? 0 : a.source === 'promotion' ? -1 : 1));
    const running = sorted.find((promo)=>hasSchedule(promo) && promoActiveAt(promo, nowMs));
    if (running !== undefined) return running;
    return sorted.find((promo)=>promo.badge.display !== 'activeOnly' && promoWithinAbsoluteWindow(promo, nowMs) && promo.schedule?.dailyUnusable !== true);
}
export function promoBadgeColor(promo) {
    const color = promo.badge.color;
    if (color === undefined) return undefined;
    return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(color) ? color : undefined;
}
export function promoBadgeTone(promo) {
    const color = promoBadgeColor(promo);
    if (color === undefined) return 'neutral';
    const hex = color.replace('#', '');
    if (hex.length !== 6) return 'neutral';
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return 'neutral';
    if (g > r + 24 && g > b + 24) return 'success';
    if (b > r + 24 && b > g + 8) return 'info';
    if (r > b + 24) return 'warning';
    return 'neutral';
}


//# sourceURL=promo.ts