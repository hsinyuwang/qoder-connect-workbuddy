export const WORKBUDDY_QUEUE_WAITING = 6020;
export const WORKBUDDY_QUEUE_FULL = 6021;
export const WORKBUDDY_QUEUE_USER_LIMIT = 6022;
const WORKBUDDY_QUEUE_CODES = [
    WORKBUDDY_QUEUE_WAITING,
    WORKBUDDY_QUEUE_FULL,
    WORKBUDDY_QUEUE_USER_LIMIT
];
export function isQueueCode(value) {
    return typeof value === 'number' && WORKBUDDY_QUEUE_CODES.includes(value);
}
function reportFrom(code, data) {
    if (!isQueueCode(code)) return undefined;
    const body = typeof data === 'object' && data !== null ? data : {};
    const numberField = (key)=>typeof body[key] === 'number' && Number.isFinite(body[key]) ? body[key] : undefined;
    const position = numberField('queue_position');
    const size = numberField('queue_size');
    return {
        code,
        ...position === undefined ? {} : {
            position
        },
        ...size === undefined ? {} : {
            size
        }
    };
}
export function parseQueueAnswer(text) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch  {
        return undefined;
    }
    const direct = readEnvelope(parsed);
    if (direct !== undefined) return direct;
    if (typeof parsed === 'object' && parsed !== null) {
        const meta = parsed['_meta'];
        if (typeof meta === 'object' && meta !== null) {
            const message = meta['codebuddy.ai/errorMessage'];
            if (typeof message === 'string') {
                try {
                    return readEnvelope(JSON.parse(message));
                } catch  {
                    return undefined;
                }
            }
        }
    }
    return undefined;
}
function readEnvelope(value) {
    if (typeof value !== 'object' || value === null) return undefined;
    const envelope = value;
    const top = reportFrom(envelope['code'], envelope['data']);
    if (top !== undefined) return top;
    const data = envelope['data'];
    if (typeof data === 'object' && data !== null) {
        const inner = data;
        return reportFrom(inner['code'], inner['data'] ?? inner);
    }
    return undefined;
}
export function queueNoticeText(report) {
    if (report.code === WORKBUDDY_QUEUE_WAITING) {
        const position = report.position === undefined ? '未知' : `${report.position}`;
        const size = report.size === undefined ? '' : `，队列共 ${report.size} 个请求`;
        return `模型排队中：你排在第 ${position} 位${size}。请稍后重新发送这条消息，或换一个模型`;
    }
    if (report.code === WORKBUDDY_QUEUE_FULL) {
        const size = report.size === undefined ? '' : `（共 ${report.size} 个请求排队）`;
        return `模型队列已满${size}，现在无法排队；请稍后重试或换一个模型`;
    }
    const size = report.size === undefined ? '' : `（共 ${report.size} 个请求排队）`;
    return `你的排队任务已达上限${size}，请等待已排队请求完成后再试`;
}


//# sourceURL=queue.ts