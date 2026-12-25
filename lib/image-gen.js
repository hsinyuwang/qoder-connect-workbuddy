export const IMAGE_TAG_TEXT_TO_IMAGE = 'text-to-image';
export const IMAGE_TAG_IMAGE_TO_IMAGE = 'image-to-image';
export const DEFAULT_IMAGE_SIZE = '1024x1024';
export const IMAGE_SIZE_LIMITS_WIDE = {
    minEdge: 512,
    maxEdge: 2560,
    maxPixels: 4_194_304
};
export const IMAGE_SIZE_LIMITS_V3 = {
    minEdge: 512,
    maxEdge: 2048,
    maxPixels: 1_048_576
};
export function imageSizeLimitsOf(modelId) {
    return modelId.startsWith('hunyuan-image-v3') ? IMAGE_SIZE_LIMITS_V3 : IMAGE_SIZE_LIMITS_WIDE;
}
export const IMAGE_MODEL_NO_WATERMARK = 'hunyuan-image-v3.0';
export function isWatermarkFreeImageModel(modelId) {
    return modelId === IMAGE_MODEL_NO_WATERMARK;
}
export const IMAGE_MODEL_NO_WATERMARK_ENTRY = {
    id: IMAGE_MODEL_NO_WATERMARK,
    name: 'Hunyuan Image v3.0（无水印）',
    tags: [
        IMAGE_TAG_TEXT_TO_IMAGE
    ]
};
export function imageModelChoices(models, tag) {
    const group = models.filter((model)=>model.tags.includes(tag));
    if (group.length === 0) return group;
    if (tag !== IMAGE_TAG_TEXT_TO_IMAGE) return group;
    if (group.some((model)=>model.id === IMAGE_MODEL_NO_WATERMARK)) return group;
    return [
        ...group,
        IMAGE_MODEL_NO_WATERMARK_ENTRY
    ];
}
export const IMAGE_GENERATIONS_PATH = '/v2/images/generations';
export const IMAGE_EDITS_PATH = '/v2/images/edits';
export const VIDEO_TAG_TEXT_TO_VIDEO = 'text-to-video';
export const VIDEO_TAG_IMAGE_TO_VIDEO = 'image-to-video';
export const MEDIA_TAGS = [
    IMAGE_TAG_TEXT_TO_IMAGE,
    IMAGE_TAG_IMAGE_TO_IMAGE,
    VIDEO_TAG_TEXT_TO_VIDEO,
    VIDEO_TAG_IMAGE_TO_VIDEO
];
export class WorkBuddyImageError extends Error {
    code;
    constructor(message, code){
        super(message);
        this.name = 'WorkBuddyImageError';
        this.code = code;
    }
}
function asString(value) {
    return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}
function stringList(value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const item of value){
        const text = asString(item);
        if (text !== undefined) out.push(text);
    }
    return out;
}
function asFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
export function readVideoGeneration(raw) {
    if (typeof raw !== 'object' || raw === null) return undefined;
    const record = raw;
    const resolutions = stringList(record['resolutions']);
    const defaultResolution = asString(record['defaultResolution']);
    const defaultSeconds = asFiniteNumber(record['defaultSeconds']);
    const minSeconds = asFiniteNumber(record['minSeconds']);
    const maxSeconds = asFiniteNumber(record['maxSeconds']);
    const aspectRatios = stringList(record['aspectRatios']);
    const capabilities = {};
    for (const key of [
        'supportsFirstFrame',
        'supportsFirstLastFrame',
        'lastFrameRequiresFirstFrame',
        'allowMixedReferenceMaterials',
        'framesExclusiveWithReferenceMaterials',
        'referenceAudioRequiresVisualMaterial'
    ]){
        if (typeof record[key] === 'boolean') capabilities[key] = record[key];
    }
    for (const key of [
        'maxReferenceImages',
        'maxReferenceVideos',
        'maxReferenceAudios',
        'maxReferenceMaterials'
    ]){
        const value = asFiniteNumber(record[key]);
        if (value !== undefined) capabilities[key] = value;
    }
    const config = {
        ...resolutions.length === 0 ? {} : {
            resolutions
        },
        ...defaultResolution === undefined ? {} : {
            defaultResolution
        },
        ...defaultSeconds === undefined ? {} : {
            defaultSeconds
        },
        ...minSeconds === undefined ? {} : {
            minSeconds
        },
        ...maxSeconds === undefined ? {} : {
            maxSeconds
        },
        ...aspectRatios.length === 0 ? {} : {
            aspectRatios
        },
        ...capabilities
    };
    return Object.keys(config).length === 0 ? undefined : config;
}
export function selectMediaModels(rawModels, tag = IMAGE_TAG_TEXT_TO_IMAGE) {
    const wanted = typeof tag === 'string' ? [
        tag
    ] : tag;
    if (!Array.isArray(rawModels)) return [];
    const out = [];
    const seen = new Set();
    for (const entry of rawModels){
        if (typeof entry !== 'object' || entry === null) continue;
        const record = entry;
        const id = asString(record['id']);
        if (id === undefined || seen.has(id)) continue;
        const tags = stringList(record['tags']);
        if (!wanted.some((one)=>tags.includes(one))) continue;
        seen.add(id);
        const videoGeneration = readVideoGeneration(record['videoGeneration']);
        out.push({
            id,
            name: asString(record['name']) ?? id,
            tags,
            ...videoGeneration === undefined ? {} : {
                videoGeneration
            }
        });
    }
    return out;
}
function tagLabel(tag) {
    if (tag === IMAGE_TAG_IMAGE_TO_IMAGE) return '图生图';
    if (tag === IMAGE_TAG_TEXT_TO_IMAGE) return '文生图';
    return tag;
}
export function pickMediaModel(models, requested, tag = IMAGE_TAG_TEXT_TO_IMAGE) {
    const group = models.filter((model)=>model.tags.includes(tag));
    if (requested !== undefined && requested !== '') {
        const found = group.find((model)=>model.id === requested);
        if (found === undefined) {
            const known = group.map((model)=>model.id).join(', ');
            throw new WorkBuddyImageError(`workbuddy image: 目录里没有${tagLabel(tag)}模型「${requested}」。可用：${known === '' ? '（空）' : known}`, 'NO_IMAGE_MODEL');
        }
        return found;
    }
    const first = group[0];
    if (first === undefined) {
        throw new WorkBuddyImageError(`workbuddy image: 该区账号的产品配置里没有任何带 ${tag} 标签的模型（${tagLabel(tag)}）。` + '国内区文生图应是 hunyuan-image-alpha、改图是 hunyuan-image-alpha-edit；' + '国际区 hy-image-3.5 同时带这两个标签；一个都没有说明该区目录暂时没有这类模型。', 'NO_IMAGE_MODEL');
    }
    return first;
}
export function pickImageModel(models, requested) {
    return pickMediaModel(models, requested, IMAGE_TAG_TEXT_TO_IMAGE);
}
export function buildImageBody(request) {
    const model = request.model;
    const body = {
        model,
        prompt: request.prompt,
        size: request.size ?? DEFAULT_IMAGE_SIZE
    };
    if (model.startsWith('hunyuan-')) {
        body['n'] = request.n ?? 1;
        return body;
    }
    if (model.startsWith('gemini-')) return body;
    body['response_format'] = 'b64_json';
    if (request.n !== undefined) body['n'] = request.n;
    return body;
}
export function buildEditBody(request) {
    const body = buildImageBody(request);
    body['image'] = [
        ...request.image
    ];
    if (request.inputFidelity !== undefined && request.inputFidelity !== '') {
        body['input_fidelity'] = request.inputFidelity;
    }
    return body;
}
export const MAX_INPUT_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_MIME_BY_EXTENSION = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.tif': 'image/tiff',
    '.tiff': 'image/tiff'
};
export function imageMimeForPath(path) {
    const lower = path.toLowerCase();
    const dot = lower.lastIndexOf('.');
    if (dot < 0) return undefined;
    return IMAGE_MIME_BY_EXTENSION[lower.slice(dot)];
}
export function sniffImageMime(bytes) {
    const at = (index)=>bytes[index] ?? -1;
    if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return 'image/png';
    if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
    if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38) return 'image/gif';
    if (at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 && at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50) return 'image/webp';
    if (at(0) === 0x42 && at(1) === 0x4d) return 'image/bmp';
    return 'image/png';
}
export function imageDataUrl(mime, base64) {
    return `data:${mime};base64,${base64}`;
}
export function parseImageDataUrl(value) {
    const match = /^data:([^;,]+);base64,(.+)$/s.exec(value.trim());
    if (match === null) return undefined;
    const mime = match[1] ?? '';
    const base64 = match[2] ?? '';
    if (!mime.startsWith('image/') || base64 === '') return undefined;
    return {
        mime,
        base64
    };
}
const BARE_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
export function isBareBase64Image(value) {
    const text = value.trim();
    if (text.length < 100) return false;
    if (text.includes('/') || text.includes('\\')) return false;
    return BARE_BASE64.test(text);
}
export function parseImageResponse(payload) {
    if (typeof payload !== 'object' || payload === null) {
        throw new WorkBuddyImageError('workbuddy image: 上游返回的不是 JSON 对象', 'UPSTREAM');
    }
    const envelope = payload;
    const code = typeof envelope['code'] === 'number' ? envelope['code'] : undefined;
    if (code !== undefined && code !== 0) {
        const message = asString(envelope['msg']) ?? 'unknown error';
        const requestId = asString(envelope['request_id']);
        throw new WorkBuddyImageError(`workbuddy image: 上游拒绝（code ${code}）: ${message}` + (requestId === undefined ? '' : `（request_id ${requestId}）`), 'UPSTREAM');
    }
    const data = envelope['data'];
    if (typeof data !== 'object' || data === null) {
        throw new WorkBuddyImageError('workbuddy image: 响应缺少 data 字段', 'UPSTREAM');
    }
    const record = data;
    const items = Array.isArray(record['data']) ? record['data'] : [];
    const first = items.length > 0 ? items[0] : undefined;
    let url;
    let b64;
    if (typeof first === 'object' && first !== null) {
        const item = first;
        url = asString(item['url']);
        b64 = asString(item['b64_json']);
    }
    if (url === undefined && b64 === undefined) {
        throw new WorkBuddyImageError('workbuddy image: 上游返回成功但 data.data 里既没有 url 也没有 b64_json', 'EMPTY_RESULT');
    }
    const usage = typeof record['usage'] === 'object' && record['usage'] !== null ? record['usage'] : {};
    const credit = typeof usage['credit'] === 'number' && Number.isFinite(usage['credit']) ? usage['credit'] : undefined;
    const created = typeof record['created'] === 'number' ? record['created'] : undefined;
    return {
        ...url === undefined ? {} : {
            url
        },
        ...b64 === undefined ? {} : {
            b64
        },
        ...created === undefined ? {} : {
            created
        },
        ...credit === undefined ? {} : {
            credit
        }
    };
}
function isCreditExhausted(text) {
    if (/14018/.test(text)) return true;
    const lowered = text.toLowerCase();
    return [
        'credits exhausted',
        'credit exhausted',
        'insufficient credit',
        'quota exceeded'
    ].some((marker)=>lowered.includes(marker)) || [
        '额度用尽',
        '积分不足',
        '余额不足'
    ].some((marker)=>text.includes(marker));
}
export function describeImageFailure(status, bodyText) {
    const text = bodyText.trim();
    let detail = text.slice(0, 240);
    if (text.startsWith('{')) {
        try {
            const parsed = JSON.parse(text);
            if (typeof parsed === 'object' && parsed !== null) {
                const record = parsed;
                const message = asString(record['msg']);
                const code = typeof record['code'] === 'number' ? record['code'] : undefined;
                if (message !== undefined) detail = code === undefined ? message : `code ${code}: ${message}`;
            }
        } catch  {}
    }
    if (isCreditExhausted(text)) {
        return new WorkBuddyImageError(`workbuddy image: 账号额度已用尽，请购买加量包或换一个账号。${detail === '' ? '' : ` ${detail}`}`, 'OUT_OF_CREDIT');
    }
    if (status === 401 || status === 403) {
        return new WorkBuddyImageError(`workbuddy image: 凭据被上游拒绝（HTTP ${status}），请在插件设置里重新登录 WorkBuddy。${detail === '' ? '' : ` ${detail}`}`, 'AUTH');
    }
    if (status === 429) {
        return new WorkBuddyImageError(`workbuddy image: 触发上游限流（HTTP 429），稍后再试。${detail === '' ? '' : ` ${detail}`}`, 'RATE_LIMIT');
    }
    if (status === 404) {
        return new WorkBuddyImageError(`workbuddy image: 上游没有这条生图路由（HTTP 404）——该区网关没有开放生图接口。${detail === '' ? '' : ` ${detail}`}`, 'NO_ROUTE');
    }
    return new WorkBuddyImageError(`workbuddy image: 上游失败（HTTP ${status}）${detail === '' ? '' : `: ${detail}`}`, 'UPSTREAM');
}


//# sourceURL=image-gen.ts