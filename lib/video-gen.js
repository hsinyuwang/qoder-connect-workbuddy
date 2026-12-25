export const VIDEO_TAG_TEXT_TO_VIDEO = 'text-to-video';
export const VIDEO_TAG_IMAGE_TO_VIDEO = 'image-to-video';
export const VIDEO_GENERATIONS_PATH = '/v2/videos/generations';
export const VIDEO_TASKS_PATH = '/v2/videos/tasks';
export const DEFAULT_VIDEO_SECONDS = 5;
export const DEFAULT_VIDEO_ASPECT_RATIO = '16:9';
export const VIDEO_ASPECT_RATIOS = [
    '16:9',
    '9:16',
    '1:1'
];
export const DEFAULT_VIDEO_ENABLE_AUDIO = true;
export const MEDIA_TAGS = [
    'text-to-image',
    'image-to-image',
    VIDEO_TAG_TEXT_TO_VIDEO,
    VIDEO_TAG_IMAGE_TO_VIDEO
];
export class WorkBuddyVideoError extends Error {
    code;
    constructor(message, code){
        super(message);
        this.name = 'WorkBuddyVideoError';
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
function asBoolean(value) {
    return typeof value === 'boolean' ? value : undefined;
}
const VIDEO_CAPABILITY_BOOLEANS = [
    'supportsFirstFrame',
    'supportsFirstLastFrame',
    'lastFrameRequiresFirstFrame',
    'allowMixedReferenceMaterials',
    'framesExclusiveWithReferenceMaterials',
    'referenceAudioRequiresVisualMaterial'
];
const VIDEO_CAPABILITY_NUMBERS = [
    'maxReferenceImages',
    'maxReferenceVideos',
    'maxReferenceAudios',
    'maxReferenceMaterials'
];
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
    for (const key of VIDEO_CAPABILITY_BOOLEANS){
        const value = asBoolean(record[key]);
        if (value !== undefined) capabilities[key] = value;
    }
    for (const key of VIDEO_CAPABILITY_NUMBERS){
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
export function parseSupportedSecondsRange(text) {
    const match = /supported range:\s*(\d+(?:\.\d+)?)\s*(?:-|–|—|~|to)\s*(\d+(?:\.\d+)?)/i.exec(text);
    if (match === null) return undefined;
    const minSeconds = Number(match[1]);
    const maxSeconds = Number(match[2]);
    if (!Number.isFinite(minSeconds) || !Number.isFinite(maxSeconds)) return undefined;
    if (minSeconds <= 0 || maxSeconds < minSeconds) return undefined;
    return {
        minSeconds,
        maxSeconds
    };
}
export function selectMediaModels(rawModels, tag = VIDEO_TAG_TEXT_TO_VIDEO) {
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
    if (tag === VIDEO_TAG_IMAGE_TO_VIDEO) return '图生视频';
    if (tag === VIDEO_TAG_TEXT_TO_VIDEO) return '文生视频';
    return tag;
}
export function pickVideoModel(models, requested, tag = VIDEO_TAG_TEXT_TO_VIDEO) {
    const group = models.filter((model)=>model.tags.includes(tag));
    if (requested !== undefined && requested !== '') {
        const found = group.find((model)=>model.id === requested);
        if (found === undefined) {
            const known = group.map((model)=>model.id).join(', ');
            throw new WorkBuddyVideoError(`workbuddy video: 目录里没有${tagLabel(tag)}模型「${requested}」。可用：${known === '' ? '（空）' : known}`, 'NO_VIDEO_MODEL');
        }
        return found;
    }
    const first = group[0];
    if (first === undefined) {
        throw new WorkBuddyVideoError(`workbuddy video: 该区账号的产品配置里没有任何带 ${tag} 标签的模型（${tagLabel(tag)}）。` + '国内区文生视频/图生视频是 kling-video-v3、minimax-video-h3；' + '国际区 kling-video-v3 同时带这两个标签；一个都没有说明该区目录暂时没有这类模型。', 'NO_VIDEO_MODEL');
    }
    return first;
}
export function buildVideoBody(request, isImageToVideo) {
    const body = {
        prompt: request.prompt,
        model: request.model,
        seconds: request.seconds,
        negative_prompt: request.negativePrompt ?? '',
        watermark: true
    };
    if (request.image !== undefined) body['image_url'] = request.image;
    if (request.lastImage !== undefined) body['last_image_url'] = request.lastImage;
    if (request.referenceImages !== undefined && request.referenceImages.length > 0) {
        body['reference_images'] = request.referenceImages.map((url)=>({
                image_url: url
            }));
    }
    if (request.referenceVideos !== undefined && request.referenceVideos.length > 0) {
        body['reference_videos'] = request.referenceVideos.map((url)=>({
                video_url: url
            }));
    }
    if (request.referenceAudios !== undefined && request.referenceAudios.length > 0) {
        body['reference_audios'] = request.referenceAudios.map((url)=>({
                audio_url: url
            }));
    }
    const extra = {
        resolution: request.resolution,
        enable_audio: request.enableAudio ?? DEFAULT_VIDEO_ENABLE_AUDIO
    };
    if (!isImageToVideo) {
        const aspectRatio = request.aspectRatio ?? DEFAULT_VIDEO_ASPECT_RATIO;
        extra['aspect_ratio'] = aspectRatio;
    } else if (request.image === undefined && request.lastImage === undefined && request.aspectRatio !== undefined) {
        extra['aspect_ratio'] = request.aspectRatio;
    }
    body['extra_parameters'] = extra;
    return body;
}
function referenceCount(list) {
    return list?.length ?? 0;
}
export function hasVisualReferences(request) {
    return referenceCount(request.referenceImages) + referenceCount(request.referenceVideos) > 0;
}
export function validateVideoReferences(request, config) {
    const images = referenceCount(request.referenceImages);
    const videos = referenceCount(request.referenceVideos);
    const audios = referenceCount(request.referenceAudios);
    const total = images + videos + audios;
    const model = request.model;
    const fail = (message)=>{
        throw new WorkBuddyVideoError(`workbuddy video: ${message}`, 'INVALID_ARGS');
    };
    const checkCount = (label, count, max)=>{
        if (count === 0) return;
        const limit = max ?? 0;
        if (limit <= 0) fail(`模型 ${model} 在目录里没有声明支持参考${label}（收到 ${count} 个）。`);
        if (count > limit) fail(`模型 ${model} 最多收 ${limit} 个参考${label}，收到 ${count} 个；不会静默丢掉多出的那几个。`);
    };
    checkCount('图', images, config?.maxReferenceImages);
    checkCount('视频', videos, config?.maxReferenceVideos);
    checkCount('音频', audios, config?.maxReferenceAudios);
    if (config?.maxReferenceMaterials !== undefined && total > config.maxReferenceMaterials) {
        fail(`模型 ${model} 的参考素材合计最多 ${config.maxReferenceMaterials} 个，收到 ${total} 个。`);
    }
    if ([
        images,
        videos,
        audios
    ].filter((count)=>count > 0).length > 1 && config?.allowMixedReferenceMaterials !== true) {
        fail(`模型 ${model} 不允许混用参考图、参考视频、参考音频。`);
    }
    const hasFirst = request.image !== undefined;
    const hasLast = request.lastImage !== undefined;
    if (hasFirst && config?.supportsFirstFrame === false) fail(`模型 ${model} 不支持首帧。`);
    if (hasLast && config?.supportsFirstLastFrame === false) fail(`模型 ${model} 不支持尾帧。`);
    if (hasLast && !hasFirst && config?.lastFrameRequiresFirstFrame === true) {
        fail(`模型 ${model} 给尾帧时必须同时给首帧（image）。`);
    }
    if ((hasFirst || hasLast) && total > 0 && config?.framesExclusiveWithReferenceMaterials === true) {
        fail(`模型 ${model} 的首尾帧与参考素材不能同时给：要锁住画面用 image / last_image，要锁住主体外观用 reference_images。`);
    }
    if (audios > 0 && config?.referenceAudioRequiresVisualMaterial === true && !hasFirst && !hasLast && images === 0 && videos === 0) {
        fail(`模型 ${model} 给参考音频时还需要至少一个视觉素材（首帧、参考图或参考视频）。`);
    }
}
export function resolveVideoParams(request, config) {
    const warnings = [];
    const prompt = request.prompt ?? '';
    if (prompt.length > 2500) {
        throw new WorkBuddyVideoError('workbuddy video: prompt 不能超过 2500 字符。', 'INVALID_ARGS');
    }
    if ((request.negativePrompt?.length ?? 0) > 2500) {
        throw new WorkBuddyVideoError('workbuddy video: negative_prompt 不能超过 2500 字符。', 'INVALID_ARGS');
    }
    const hasFrames = request.image !== undefined || request.lastImage !== undefined;
    const referenceOnly = !hasFrames && hasVisualReferences(request);
    const isImageToVideo = hasFrames || referenceOnly;
    validateVideoReferences(request, config);
    const minSeconds = config?.minSeconds;
    const maxSeconds = config?.maxSeconds;
    let seconds = request.seconds ?? config?.defaultSeconds ?? DEFAULT_VIDEO_SECONDS;
    if (request.seconds !== undefined) {
        if (minSeconds !== undefined && maxSeconds !== undefined && (seconds < minSeconds || seconds > maxSeconds)) {
            throw new WorkBuddyVideoError(`workbuddy video: 时长必须在 ${minSeconds} 到 ${maxSeconds} 秒之间（给定 ${seconds}）。`, 'INVALID_ARGS');
        }
    }
    const resolutions = config?.resolutions ?? [];
    const defaultResolution = config?.defaultResolution;
    let resolution = defaultResolution;
    if (request.resolution !== undefined) {
        const requested = request.resolution;
        if (resolutions.length === 0) {
            resolution = requested;
        } else {
            const matched = resolutions.includes(requested) ? requested : resolutions.find((one)=>one.toLowerCase() === requested.toLowerCase());
            if (matched === undefined) {
                warnings.push(`resolution ${requested} 不被模型 ${request.model} 支持；改用 ${defaultResolution ?? '上游默认'}`);
                resolution = defaultResolution;
            } else {
                resolution = matched;
            }
        }
    }
    let aspectRatio;
    if (referenceOnly) {
        if (request.aspectRatio !== undefined) {
            const allowed = config?.aspectRatios ?? VIDEO_ASPECT_RATIOS;
            if (!allowed.includes(request.aspectRatio)) {
                throw new WorkBuddyVideoError(`workbuddy video: 模型 ${request.model} 的 aspect_ratio 只能是 ${allowed.join('、')} 之一（给定 ${request.aspectRatio}）。`, 'INVALID_ARGS');
            }
            aspectRatio = request.aspectRatio;
        }
    } else if (!isImageToVideo) {
        const ar = request.aspectRatio ?? DEFAULT_VIDEO_ASPECT_RATIO;
        if (!VIDEO_ASPECT_RATIOS.includes(ar)) {
            throw new WorkBuddyVideoError(`workbuddy video: aspect_ratio 只能是 ${VIDEO_ASPECT_RATIOS.join('、')} 之一（给定 ${ar}）。`, 'INVALID_ARGS');
        }
        aspectRatio = ar;
    }
    return {
        seconds,
        resolution,
        aspectRatio,
        warnings
    };
}
export function parseVideoSubmission(payload) {
    if (typeof payload !== 'object' || payload === null) {
        throw new WorkBuddyVideoError('workbuddy video: 上游返回的不是 JSON 对象', 'UPSTREAM');
    }
    const envelope = payload;
    const code = typeof envelope['code'] === 'number' ? envelope['code'] : undefined;
    if (code !== undefined && code !== 0) {
        const message = asString(envelope['msg']) ?? 'unknown error';
        const requestId = asString(envelope['request_id']);
        throw new WorkBuddyVideoError(`workbuddy video: 提交失败（code ${code}）: ${message}` + (requestId === undefined ? '' : `（request_id ${requestId}）`), 'UPSTREAM');
    }
    const data = typeof envelope['data'] === 'object' && envelope['data'] !== null ? envelope['data'] : {};
    const taskId = asString(data['id']);
    if (taskId === undefined) {
        throw new WorkBuddyVideoError('workbuddy video: 上游没返回 task id，无法进入轮询。', 'EMPTY_RESULT');
    }
    return {
        taskId,
        warnings: []
    };
}
export function parseVideoTask(payload) {
    if (typeof payload !== 'object' || payload === null) {
        throw new WorkBuddyVideoError('workbuddy video: 轮询响应不是 JSON 对象', 'UPSTREAM');
    }
    const envelope = payload;
    const code = typeof envelope['code'] === 'number' ? envelope['code'] : undefined;
    if (code !== undefined && code !== 0) {
        const message = asString(envelope['msg']) ?? 'unknown error';
        const requestId = asString(envelope['request_id']);
        throw new WorkBuddyVideoError(`workbuddy video: 轮询失败（code ${code}）: ${message}` + (requestId === undefined ? '' : `（request_id ${requestId}）`), 'UPSTREAM');
    }
    const data = typeof envelope['data'] === 'object' && envelope['data'] !== null ? envelope['data'] : {};
    const status = asString(data['status']) ?? 'unknown';
    if (status === 'completed') {
        const items = Array.isArray(data['data']) ? data['data'] : [];
        const videos = [];
        for (const item of items){
            if (typeof item !== 'object' || item === null) continue;
            const url = asString(item['url']);
            if (url !== undefined) videos.push(url);
        }
        const usage = typeof data['usage'] === 'object' && data['usage'] !== null ? data['usage'] : {};
        const credit = typeof usage['credit'] === 'number' && Number.isFinite(usage['credit']) ? usage['credit'] : undefined;
        return {
            status,
            videos,
            credit
        };
    }
    return {
        status,
        videos: [],
        detail: describeUnknownTaskFields(data)
    };
}
function describeUnknownTaskFields(data) {
    const known = new Set([
        'status',
        'data',
        'usage'
    ]);
    const extra = {};
    for (const [key, value] of Object.entries(data)){
        if (known.has(key)) continue;
        if (value === undefined || value === null || value === '') continue;
        extra[key] = value;
    }
    if (Object.keys(extra).length === 0) return undefined;
    let text;
    try {
        text = JSON.stringify(extra);
    } catch  {
        return '（上游返回了无法序列化的额外字段）';
    }
    return text.length > 400 ? `${text.slice(0, 400)}…` : text;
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
export function describeVideoFailure(status, bodyText, phase = 'submit') {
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
    const where = phase === 'submit' ? '提交生视频任务' : '轮询生视频任务';
    if (phase === 'submit' && isCreditExhausted(text)) {
        return new WorkBuddyVideoError(`workbuddy video: 账号额度已用尽，请购买加量包或换一个账号。${detail === '' ? '' : ` ${detail}`}`, 'OUT_OF_CREDIT');
    }
    if (status === 401 || status === 403) {
        return new WorkBuddyVideoError(`workbuddy video: 凭据被上游拒绝（HTTP ${status}），请在插件设置里重新登录 WorkBuddy。${detail === '' ? '' : ` ${detail}`}`, 'AUTH');
    }
    if (status === 429) {
        return new WorkBuddyVideoError(`workbuddy video: 触发上游限流（HTTP 429），稍后再试。${detail === '' ? '' : ` ${detail}`}`, 'RATE_LIMIT');
    }
    if (status === 404) {
        return new WorkBuddyVideoError(`workbuddy video: 上游没有这条生视频路由（HTTP 404）——该区网关没有开放视频接口。${detail === '' ? '' : ` ${detail}`}`, 'NO_ROUTE');
    }
    if (phase === 'submit' && status >= 400 && status < 500) {
        const range = parseSupportedSecondsRange(detail);
        return new WorkBuddyVideoError(`workbuddy video: 上游拒绝了这次生视频请求（HTTP ${status}），没有创建任务、没有扣积分` + `${range === undefined ? '' : `；该模型支持的时长是 ${range.minSeconds}-${range.maxSeconds} 秒`}` + `。按下面的提示改参数后可以立刻重试。${detail === '' ? '' : ` ${detail}`}`, 'REJECTED');
    }
    return new WorkBuddyVideoError(`workbuddy video: ${where}失败（HTTP ${status}）${detail === '' ? '' : `: ${detail}`}`, 'UPSTREAM');
}


//# sourceURL=video-gen.ts