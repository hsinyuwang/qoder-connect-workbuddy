import { randomUUID } from 'node:crypto';
export const FULLWIDTH_BAR = '\uff5c';
export const MARKUP_TOKEN = `${FULLWIDTH_BAR}${FULLWIDTH_BAR}DSML${FULLWIDTH_BAR}${FULLWIDTH_BAR}`;
const BARS = `${FULLWIDTH_BAR}${FULLWIDTH_BAR}?`;
export const MARKUP_RE = new RegExp(`${BARS}DSML${BARS}`, 'g');
const MARKUP_PREFIXES = [
    `${FULLWIDTH_BAR}${FULLWIDTH_BAR}DSML${FULLWIDTH_BAR}${FULLWIDTH_BAR}`,
    '||DSML||',
    '|DSML|'
];
const ASCII_PREFIXES = [
    '||DSML||',
    '|DSML|'
];
const BLOCK_TAGS = [
    'tool_calls',
    'invoke'
];
const KEYWORD_TAGS = [
    'tool_calls',
    'tool-calls',
    'toolcalls',
    'invoke',
    'parameter',
    'calls',
    'tool'
];
const CANONICAL_TAG_NAMES = new Map([
    [
        'tool_calls',
        'tool_calls'
    ],
    [
        'tool-calls',
        'tool_calls'
    ],
    [
        'toolcalls',
        'tool_calls'
    ],
    [
        'calls',
        'tool_calls'
    ],
    [
        'invoke',
        'invoke'
    ],
    [
        'parameter',
        'parameter'
    ]
]);
const MARKER_ONLY_TAG_NAMES = new Set([
    'tool-calls',
    'toolcalls',
    'calls'
]);
const PROTOCOL_VOCABULARY = [
    'tool_call',
    'tool_calls',
    'tool-call',
    'tool-calls',
    'toolcalls',
    'invoke',
    'parameter',
    'arg_key',
    'arg_value',
    'arguments'
];
const FENCE_MARKERS = [
    '```',
    '~~~'
];
const NEAR_NAME_MIN_LENGTH = 4;
function withinOneEdit(a, b) {
    if (a === b) return true;
    const [short, long] = a.length <= b.length ? [
        a,
        b
    ] : [
        b,
        a
    ];
    if (long.length - short.length > 1) return false;
    let i = 0;
    while(i < short.length && short[i] === long[i])i++;
    if (short.length === long.length) {
        return short.slice(i + 1) === long.slice(i + 1);
    }
    return long.slice(i + 1) === short.slice(i);
}
function nearMissNameFor(written, declaredNames) {
    if (declaredNames.has(written)) return undefined;
    if (written.length < NEAR_NAME_MIN_LENGTH) return undefined;
    let fit;
    for (const candidate of declaredNames){
        if (candidate.length < NEAR_NAME_MIN_LENGTH) continue;
        if (!withinOneEdit(written, candidate)) continue;
        if (fit !== undefined) return undefined;
        fit = candidate;
    }
    return fit;
}
function ignoredSpans(text) {
    const spans = [];
    let i = 0;
    let fence;
    let fenceStart = 0;
    while(i < text.length){
        const atLineStart = i === 0 || text.charAt(i - 1) === '\n';
        if (fence !== undefined) {
            if (atLineStart && text.startsWith(fence, i)) {
                const lineEnd = text.indexOf('\n', i);
                const end = lineEnd === -1 ? text.length : lineEnd + 1;
                spans.push({
                    start: fenceStart,
                    end,
                    open: false
                });
                fence = undefined;
                i = end;
                continue;
            }
            i += 1;
            continue;
        }
        if (atLineStart) {
            const marker = FENCE_MARKERS.find((candidate)=>text.startsWith(candidate, i));
            if (marker !== undefined) {
                fence = marker;
                fenceStart = i;
                i += marker.length;
                continue;
            }
        }
        if (text.charAt(i) === '`') {
            const end = codeSpanEnd(text, i);
            if (end === -1) {
                spans.push({
                    start: i,
                    end: text.length,
                    open: true
                });
                break;
            }
            spans.push({
                start: i,
                end,
                open: false
            });
            i = end;
            continue;
        }
        const xml = xmlIgnoredEnd(text, i);
        if (xml !== undefined) {
            spans.push(xml);
            if (xml.end >= text.length && xml.open) break;
            i = xml.end;
            continue;
        }
        i += 1;
    }
    if (fence !== undefined) spans.push({
        start: fenceStart,
        end: text.length,
        open: true
    });
    return spans;
}
function codeSpanEnd(text, start) {
    let ticks = 0;
    let i = start;
    while(i < text.length && text.charAt(i) === '`'){
        ticks += 1;
        i += 1;
    }
    if (ticks === 0 || ticks >= 3) return -1;
    let end = i;
    while(end < text.length){
        if (text.charAt(end) !== '`') {
            end += 1;
            continue;
        }
        let closingTicks = 0;
        let j = end;
        while(j < text.length && text.charAt(j) === '`'){
            closingTicks += 1;
            j += 1;
        }
        if (closingTicks === ticks) return j;
        end = j;
    }
    return -1;
}
function xmlIgnoredEnd(text, index) {
    const forms = [
        [
            '<![CDATA[',
            ']]>'
        ],
        [
            '<!--',
            '-->'
        ],
        [
            '<?',
            '?>'
        ]
    ];
    for (const [open, close] of forms){
        if (!text.startsWith(open, index)) continue;
        const found = text.indexOf(close, index + open.length);
        if (found === -1) return {
            start: index,
            end: text.length,
            open: true
        };
        return {
            start: index,
            end: found + close.length,
            open: false
        };
    }
    return undefined;
}
function skipIgnored(spans, index, cursor) {
    while(cursor.at < spans.length){
        const span = spans[cursor.at];
        if (span === undefined || index < span.start) return index;
        if (index < span.end) return span.end;
        cursor.at += 1;
    }
    return index;
}
function prefixLengthAt(text, index) {
    for (const prefix of MARKUP_PREFIXES){
        if (text.startsWith(prefix, index)) return prefix.length;
    }
    const normalized = normalizeFullwidth(text.slice(index, index + 8));
    for (const prefix of ASCII_PREFIXES){
        if (normalized.startsWith(prefix)) return prefix.length;
    }
    return 0;
}
function isNameCharacter(text, index) {
    return /[\p{L}\p{N}_-]/u.test(text.charAt(index));
}
function readName(text, index) {
    const prefixLength = prefixLengthAt(text, index);
    const marked = prefixLength > 0;
    let position = index + prefixLength;
    while(position < text.length && /\s/.test(text.charAt(position)))position += 1;
    const start = position;
    while(position < text.length && isNameCharacter(text, position))position += 1;
    if (position === start) return {
        name: '',
        end: index,
        marked
    };
    return {
        name: text.slice(start, position).toLowerCase(),
        end: position,
        marked
    };
}
function scanTag(text, index) {
    if (text.charAt(index) !== '<') return undefined;
    let position = index + 1;
    let closing = false;
    if (text.charAt(position) === '/') {
        closing = true;
        position += 1;
    }
    while(position < text.length && /\s/.test(text.charAt(position)))position += 1;
    const read = readName(text, position);
    if (read.name === '') return undefined;
    const canonical = CANONICAL_TAG_NAMES.get(read.name);
    const name = canonical !== undefined && !(MARKER_ONLY_TAG_NAMES.has(read.name) && !read.marked) ? canonical : read.name;
    const attributesStart = read.end;
    let selfClosing = false;
    let cursor = read.end;
    while(cursor < text.length){
        const character = text.charAt(cursor);
        if (character === '>') {
            return {
                start: index,
                end: cursor,
                name,
                closing,
                selfClosing,
                marked: read.marked,
                attributes: text.slice(attributesStart, cursor).trim()
            };
        }
        if (character === '/' && text.charAt(cursor + 1) === '>') {
            selfClosing = true;
            return {
                start: index,
                end: cursor + 1,
                name,
                closing,
                selfClosing,
                marked: read.marked,
                attributes: text.slice(attributesStart, cursor).trim()
            };
        }
        cursor += 1;
    }
    return undefined;
}
function findTag(text, spans, from) {
    const cursor = {
        at: 0
    };
    let index = Math.max(from, 0);
    while(index < text.length){
        const skipped = skipIgnored(spans, index, cursor);
        if (skipped !== index) {
            index = skipped;
            continue;
        }
        if (text.charAt(index) === '<') {
            const tag = scanTag(text, index);
            if (tag !== undefined) return tag;
        }
        index += 1;
    }
    return undefined;
}
function findMatchingClose(text, spans, open) {
    let depth = 1;
    let index = open.end + 1;
    while(index < text.length){
        const tag = findTag(text, spans, index);
        if (tag === undefined) return undefined;
        if (tag.name === open.name) {
            if (tag.closing) {
                depth -= 1;
                if (depth === 0) return tag;
            } else if (!tag.selfClosing) {
                depth += 1;
            }
        }
        index = tag.end + 1;
    }
    return undefined;
}
function findFirstOpener(text, spans) {
    let index = 0;
    while(index < text.length){
        const tag = findTag(text, spans, index);
        if (tag === undefined) return undefined;
        if (!tag.closing && BLOCK_TAGS.includes(tag.name)) {
            const close = findMatchingClose(text, spans, tag);
            return close === undefined ? {
                open: tag
            } : {
                open: tag,
                close
            };
        }
        index = tag.end + 1;
    }
    return undefined;
}
function decodeEntities(text) {
    if (!text.includes('&')) return text;
    const named = new Map([
        [
            'amp',
            '&'
        ],
        [
            'lt',
            '<'
        ],
        [
            'gt',
            '>'
        ],
        [
            'quot',
            '"'
        ],
        [
            'apos',
            "'"
        ]
    ]);
    return text.replace(/&(#[0-9]+|#x[0-9a-f]+|[a-z]+);/gi, (whole, body)=>{
        if (body.startsWith('#')) {
            const hex = body.charAt(1).toLowerCase() === 'x';
            const digits = hex ? body.slice(2) : body.slice(1);
            const code = Number.parseInt(digits, hex ? 16 : 10);
            if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
            return String.fromCodePoint(code);
        }
        return named.get(body.toLowerCase()) ?? whole;
    });
}
function parseAttributes(text) {
    const attributes = {};
    const pattern = /([a-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    let match = pattern.exec(text);
    while(match !== null){
        const key = match[1];
        const value = match[2] ?? match[3];
        if (key !== undefined && value !== undefined) attributes[key] = decodeEntities(value);
        match = pattern.exec(text);
    }
    return attributes;
}
function parseParameters(body) {
    const parameters = {};
    const spans = ignoredSpans(body);
    let index = 0;
    while(index < body.length){
        const tag = findTag(body, spans, index);
        if (tag === undefined) break;
        if (tag.closing || tag.selfClosing) {
            index = tag.end + 1;
            continue;
        }
        const close = findMatchingClose(body, spans, tag);
        if (close === undefined) {
            index = tag.end + 1;
            continue;
        }
        const value = body.slice(tag.end + 1, close.start).trim();
        const attributes = parseAttributes(tag.attributes);
        const explicitName = tag.name === 'parameter' ? attributes['name'] : undefined;
        const name = explicitName ?? tag.name;
        if (name !== undefined && name !== '' && (explicitName !== undefined || parameters[name] === undefined)) {
            parameters[name] = value.startsWith('<![CDATA[') && value.endsWith(']]>') ? value.slice(9, -3) : nestedOrText(value);
        }
        index = close.end + 1;
    }
    return parameters;
}
function nestedOrText(value) {
    if (!value.includes('<') || !value.includes('>')) return decodeEntities(value);
    const nested = parseParameters(value);
    return Object.keys(nested).length > 0 ? nested : decodeEntities(value);
}
function parseBlock(block, gate, seen) {
    const calls = [];
    let withheld = false;
    const spans = ignoredSpans(block);
    let index = 0;
    while(index < block.length){
        const tag = findTag(block, spans, index);
        if (tag === undefined) break;
        if (!tag.closing && tag.name === 'invoke') {
            const close = findMatchingClose(block, spans, tag);
            if (close === undefined) break;
            const call = parseInvoke(tag, close, block, gate);
            if (call !== undefined) calls.push(call);
            else if (tag.attributes.trim() === '' && gate.onWithheld !== undefined) {
                seen.reason ??= 'unnamed-invoke';
                withheld = true;
            }
            index = close.end + 1;
            continue;
        }
        index = tag.end + 1;
    }
    return {
        calls,
        withheld
    };
}
function parseInvoke(open, close, block, gate) {
    const attributes = parseAttributes(open.attributes);
    const declared = attributes['name'];
    const parameters = parseParameters(block.slice(open.end + 1, close.start));
    let name;
    if (declared !== undefined && declared !== '') {
        if (!gate.declaredNames.has(declared)) {
            const repaired = gate.repairNearMissName === true ? nearMissNameFor(declared, gate.declaredNames) : undefined;
            if (repaired === undefined) return undefined;
            name = repaired;
        } else {
            name = declared;
        }
    } else if (open.attributes.trim() === '') {
        name = inferNameFromSchema(parameters, gate);
        if (name === undefined) return undefined;
    } else {
        return undefined;
    }
    const pinned = gate.pinnedToolName;
    if (pinned !== undefined && pinned !== 'auto' && pinned !== 'required' && pinned !== 'none' && pinned !== name) {
        return undefined;
    }
    const required = gate.requiredParameters?.get(name);
    if (required !== undefined && required.some((parameter)=>parameters[parameter] === undefined)) return undefined;
    return {
        id: `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        name,
        arguments: JSON.stringify(parameters)
    };
}
function inferNameFromSchema(parameters, gate) {
    const tags = Object.keys(parameters);
    if (tags.length === 0) return undefined;
    let fit;
    for (const tool of gate.declaredNames){
        const accepted = gate.acceptedParameters?.get(tool);
        if (accepted === undefined) return undefined;
        if (tags.some((tag)=>!accepted.has(tag))) continue;
        const required = gate.requiredParameters?.get(tool);
        if (required !== undefined && required.some((parameter)=>parameters[parameter] === undefined)) continue;
        if (fit !== undefined) return undefined;
        fit = tool;
    }
    return fit;
}
function isProtocolWord(name) {
    const folded = name.toLowerCase().replace(/-/gu, '_');
    return PROTOCOL_VOCABULARY.some((word)=>word.replace(/-/gu, '_') === folded);
}
function scanBareTag(text, index) {
    if (text.charAt(index) !== '<') return undefined;
    let position = index + 1;
    let closing = false;
    if (text.charAt(position) === '/') {
        closing = true;
        position += 1;
    }
    if (position >= text.length || !/[\p{L}_]/u.test(text.charAt(position))) return undefined;
    const start = position;
    while(position < text.length && isNameCharacter(text, position))position += 1;
    const name = text.slice(start, position).toLowerCase();
    if (name === '') return undefined;
    const attributesStart = position;
    let selfClosing = false;
    let cursor = position;
    while(cursor < text.length){
        const character = text.charAt(cursor);
        if (character === '>') {
            return {
                start: index,
                end: cursor,
                name,
                closing,
                selfClosing,
                marked: false,
                attributes: text.slice(attributesStart, cursor).trim()
            };
        }
        if (character === '/' && text.charAt(cursor + 1) === '>') {
            return {
                start: index,
                end: cursor + 1,
                name,
                closing,
                selfClosing: true,
                marked: false,
                attributes: text.slice(attributesStart, cursor).trim()
            };
        }
        if (character === '<') return undefined;
        cursor += 1;
    }
    return undefined;
}
function isBareCandidate(name, gate) {
    if (isProtocolWord(name)) return true;
    if (gate.declaredNames.has(name)) return true;
    for (const accepted of gate.acceptedParameters?.values() ?? []){
        if (accepted.has(name)) return true;
    }
    return false;
}
function hasBareProtocolWord(text) {
    const spans = ignoredSpans(text);
    const cursor = {
        at: 0
    };
    for(let index = 0; index < text.length; index++){
        index = skipIgnored(spans, index, cursor);
        if (index >= text.length) break;
        if (text.charAt(index) !== '<') continue;
        const tag = scanBareTag(text, index);
        if (tag !== undefined && isProtocolWord(tag.name)) return true;
    }
    return false;
}
function parseBareBlock(block, gate) {
    const spans = ignoredSpans(block);
    const first = findBareOpener(block, spans);
    if (first === undefined) return undefined;
    let name;
    const attributes = parseAttributes(first.attributes);
    const declared = attributes['name'];
    if (first.name === 'tool_call' || first.name === 'tool_calls' || first.name === 'tool-call' || first.name === 'tool-calls' || first.name === 'toolcalls' || first.name === 'invoke') {
        if (declared !== undefined && declared !== '') name = declared;
    } else if (!isProtocolWord(first.name)) {
        name = first.name;
    }
    if (name === undefined) return undefined;
    if (!gate.declaredNames.has(name)) return undefined;
    const pinned = gate.pinnedToolName;
    if (pinned !== undefined && pinned !== 'auto' && pinned !== 'required' && pinned !== 'none' && pinned !== name) {
        return undefined;
    }
    const closer = bareBlockClose(block, spans, first);
    if (closer === undefined) return undefined;
    const parameters = parseBareParameters(block.slice(0, closer), spans, name, gate);
    if (parameters === undefined) return undefined;
    const required = gate.requiredParameters?.get(name);
    if (required !== undefined && required.some((parameter)=>parameters[parameter] === undefined)) return undefined;
    return {
        id: `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        name,
        arguments: JSON.stringify(parameters)
    };
}
function bareBlockClose(text, spans, opener) {
    const names = [
        opener.name,
        'tool_call',
        'tool_calls',
        'tool-call',
        'tool-calls',
        'toolcalls',
        'invoke'
    ];
    let best;
    for (const name of names){
        const close = findBareClose(text, spans, name, opener.end);
        if (close === undefined) continue;
        const after = close.end + 1;
        if (best === undefined || after < best) best = after;
    }
    return best;
}
function findBareOpener(text, spans) {
    const cursor = {
        at: 0
    };
    let index = 0;
    while(index < text.length){
        const skipped = skipIgnored(spans, index, cursor);
        if (skipped !== index) {
            index = skipped;
            continue;
        }
        if (text.charAt(index) === '<') {
            const tag = scanBareTag(text, index);
            if (tag !== undefined && !tag.closing) return tag;
        }
        index += 1;
    }
    return undefined;
}
function parseBareParameters(block, spans, toolDisplay, gate) {
    const parameters = {};
    const accepted = gate.acceptedParameters?.get(toolDisplay);
    const required = gate.requiredParameters?.get(toolDisplay) ?? [];
    let truncatedKey;
    let index = 0;
    while(index < block.length){
        const skipped = skipIgnored(spans, index, {
            at: 0
        });
        if (skipped !== index) {
            index = skipped;
            continue;
        }
        if (block.charAt(index) !== '<') {
            index += 1;
            continue;
        }
        const tag = scanBareTag(block, index);
        if (tag === undefined) {
            index += 1;
            continue;
        }
        if (tag.name === 'arg_key' && !tag.closing) {
            const close = findBareClose(block, spans, 'arg_key', tag.end + 1);
            if (close === undefined) {
                index += 1;
                continue;
            }
            const key = block.slice(tag.end + 1, close.start).trim();
            const valueTag = scanBareTag(block, skipWhitespace(block, close.end + 1));
            if (valueTag !== undefined && valueTag.name === 'arg_value' && !valueTag.closing) {
                const valueClose = findBareClose(block, spans, 'arg_value', valueTag.end + 1);
                if (valueClose !== undefined && key !== '') {
                    parameters[key] = block.slice(valueTag.end + 1, valueClose.start).trim();
                    index = valueClose.end + 1;
                    continue;
                }
            }
            index = close.end + 1;
            continue;
        }
        if (tag.closing) {
            index = tag.end + 1;
            continue;
        }
        if (isProtocolWord(tag.name) || accepted === undefined || !accepted.has(tag.name)) {
            index = tag.end + 1;
            continue;
        }
        const close = findBareClose(block, spans, tag.name, tag.end + 1);
        if (close === undefined) {
            index = tag.end + 1;
            continue;
        }
        parameters[tag.name] = block.slice(tag.end + 1, close.start).trim();
        index = close.end + 1;
    }
    const truncated = /<([\p{L}\p{N}_-]+)(?=\s*<\/arg_key>)/u.exec(block);
    if (truncated?.[1] !== undefined) {
        const key = truncated[1].toLowerCase();
        const known = accepted?.has(key) === true;
        const gaps = required.filter((parameter)=>parameters[parameter] === undefined);
        if (known && gaps.length === 1 && gaps[0] === key) {
            const valueTag = afterTruncatedKeyValue(block, truncated.index + truncated[0].length);
            if (valueTag !== undefined) {
                parameters[key] = valueTag;
                truncatedKey = key;
            }
        }
    }
    void truncatedKey;
    if (Object.keys(parameters).length === 0) return undefined;
    return parameters;
}
function skipWhitespace(text, from) {
    let index = from;
    while(index < text.length && /\s/u.test(text.charAt(index)))index += 1;
    return index;
}
function findBareClose(text, spans, name, from) {
    const cursor = {
        at: 0
    };
    let index = from;
    while(index < text.length){
        const skipped = skipIgnored(spans, index, cursor);
        if (skipped !== index) {
            index = skipped;
            continue;
        }
        if (text.charAt(index) === '<') {
            const tag = scanBareTag(text, index);
            if (tag !== undefined && tag.closing && tag.name === name) return tag;
        }
        index += 1;
    }
    return undefined;
}
function afterTruncatedKeyValue(text, from) {
    const open = text.indexOf('<arg_value>', from);
    if (open === -1) return undefined;
    const close = text.indexOf('</arg_value>', open);
    if (close === -1) return undefined;
    return text.slice(open + '<arg_value>'.length, close).trim();
}
function stripBareBlock(text, gate) {
    const start = findBareBlockStart(text, gate);
    if (start === -1) return text;
    const end = bareBlockEnd(text, start, gate);
    return end === -1 ? text.slice(0, start) : text.slice(0, start) + text.slice(end);
}
function bareBlockEnd(text, start, gate) {
    const spans = ignoredSpans(text);
    const opener = findBareOpener(text.slice(start), ignoredSpans(text.slice(start)));
    if (opener === undefined) return -1;
    const from = start + opener.end;
    const names = [
        opener.name,
        'tool_call',
        'tool_calls',
        'tool-call',
        'tool-calls',
        'toolcalls',
        'invoke'
    ];
    let best = -1;
    for (const name of names){
        const close = findBareClose(text, spans, name, from);
        if (close === undefined) continue;
        const after = close.end + 1;
        if (best === -1 || after < best) best = after;
    }
    return best;
}
function firstBareCandidateAt(text, gate) {
    const spans = ignoredSpans(text);
    const cursor = {
        at: 0
    };
    let index = 0;
    while(index < text.length){
        const skipped = skipIgnored(spans, index, cursor);
        if (skipped !== index) {
            index = skipped;
            continue;
        }
        if (text.charAt(index) === '<') {
            const tag = scanBareTag(text, index);
            if (tag !== undefined && !tag.closing && isBareCandidate(tag.name, gate)) return index;
        }
        index += 1;
    }
    return -1;
}
function findBareBlockStart(text, gate) {
    if (!hasBareProtocolWord(text)) return -1;
    const spans = ignoredSpans(text);
    const cursor = {
        at: 0
    };
    let index = 0;
    while(index < text.length){
        const skipped = skipIgnored(spans, index, cursor);
        if (skipped !== index) {
            index = skipped;
            continue;
        }
        if (text.charAt(index) === '<') {
            const tag = scanBareTag(text, index);
            if (tag !== undefined && !tag.closing && isBareCandidate(tag.name, gate)) return index;
        }
        index += 1;
    }
    return -1;
}
export function parseToolCalls(text, gate) {
    if (gate.declaredNames.size === 0) return [];
    const calls = [];
    const seen = {};
    let remaining = text;
    while(remaining !== ''){
        const found = findFirstOpener(remaining, ignoredSpans(remaining));
        if (found === undefined || found.close === undefined) break;
        calls.push(...parseBlock(remaining.slice(found.open.start, found.close.end + 1), gate, seen).calls);
        remaining = remaining.slice(found.close.end + 1);
    }
    if (gate.bareMarkup === true && hasBareProtocolWord(text)) {
        const call = parseBareBlock(text, gate);
        if (call !== undefined) calls.push(call);
    }
    if (seen.reason !== undefined) gate.onWithheld?.(seen.reason);
    return calls;
}
export function stripMarkup(text) {
    const spans = ignoredSpans(text);
    const cursor = {
        at: 0
    };
    let result = '';
    let index = 0;
    while(index < text.length){
        const skipped = skipIgnored(spans, index, cursor);
        if (skipped !== index) {
            result += text.slice(index, skipped);
            index = skipped;
            continue;
        }
        const tag = text.charAt(index) === '<' ? scanTag(text, index) : undefined;
        if (tag === undefined || !tag.marked) {
            result += text.charAt(index);
            index += 1;
            continue;
        }
        const bracketed = !tag.closing && !tag.selfClosing && KEYWORD_TAGS.includes(tag.name);
        const close = bracketed ? findMatchingClose(text, spans, tag) : undefined;
        index = close === undefined ? tag.end + 1 : close.end + 1;
    }
    return result;
}
function stripStray(text, seen) {
    const cleaned = stripMarkup(text);
    if (cleaned !== text) seen.reason ??= 'stray-markup';
    return cleaned;
}
function stripLoneClosers(text, seen, openerSeen) {
    if (openerSeen) return text;
    const cleaned = stripMarkup(text);
    if (cleaned !== text) seen.reason ??= 'stray-markup';
    return cleaned;
}
function hasMarkedOpener(text) {
    const spans = ignoredSpans(text);
    const cursor = {
        at: 0
    };
    let index = 0;
    while(index < text.length){
        const skipped = skipIgnored(spans, index, cursor);
        if (skipped !== index) {
            index = skipped;
            continue;
        }
        if (text.charAt(index) === '<') {
            const tag = scanTag(text, index);
            if (tag !== undefined && tag.marked && !tag.closing) return true;
        }
        index += 1;
    }
    return false;
}
function dropUnfinishedMarkerTail(text, seen) {
    const lastLt = text.lastIndexOf('<');
    if (lastLt === -1) return text;
    if (!isLateMarkerFragment(text.slice(lastLt))) return text;
    seen.reason ??= 'stray-markup';
    return text.slice(0, lastLt);
}
function isLateMarkerFragment(tail) {
    if (!tail.startsWith('<')) return false;
    if (tail.includes('>')) return false;
    let body = tail.slice(1);
    if (body.startsWith('/')) body = body.slice(1);
    if (body === '') return false;
    if (isPartialMarker(body)) return true;
    const prefixLength = prefixLengthAt(body, 0);
    if (prefixLength === 0) return false;
    return /^[A-Za-z_-]*$/.test(body.slice(prefixLength).trim());
}
export function hasProse(text) {
    return stripMarkup(text).trim() !== '';
}
function holdFrom(text, spans, gate) {
    let hold = text.length;
    const lastLt = text.lastIndexOf('<');
    if (lastLt !== -1 && looksLikeTagStart(text.slice(lastLt))) hold = Math.min(hold, lastLt);
    if (lastLt !== -1) {
        const tail = text.slice(lastLt);
        const unfinishedThink = !tail.includes('>') && (possibleThinkPrefixLength(tail) === tail.length || /^<think[\s:]/u.test(tail));
        if (unfinishedThink) hold = Math.min(hold, lastLt);
    }
    if (gate?.bareMarkup === true && lastLt !== -1) {
        const tail = text.slice(lastLt);
        if (!tail.includes('>') && couldStartBareCandidate(tail, gate)) hold = Math.min(hold, lastLt);
    }
    for (const span of spans){
        if (span.open) hold = Math.min(hold, span.start);
    }
    return hold;
}
function couldStartBareCandidate(tail, gate) {
    if (!tail.startsWith('<')) return false;
    let body = tail.slice(1);
    if (body === '') return true;
    if (body.startsWith('/')) return false;
    if (!/[\p{L}_]/u.test(body.charAt(0))) return false;
    const match = /^[\p{L}\p{N}_-]*/u.exec(body);
    const partial = (match?.[0] ?? '').toLowerCase();
    if (partial === '') return true;
    const candidates = [
        ...PROTOCOL_VOCABULARY,
        ...gate.declaredNames
    ];
    for (const accepted of gate.acceptedParameters?.values() ?? [])candidates.push(...accepted);
    return candidates.some((candidate)=>{
        const name = candidate.toLowerCase();
        return name.startsWith(partial) || partial.startsWith(name);
    });
}
function looksLikeTagStart(tail) {
    if (!tail.startsWith('<')) return false;
    if (tail.includes('>')) return false;
    let body = tail.slice(1);
    if (body.startsWith('/')) body = body.slice(1);
    if (body === '' || isPartialMarker(body)) return true;
    const prefixLength = prefixLengthAt(body, 0);
    if (prefixLength > 0) return true;
    body = body.slice(prefixLength).trim().toLowerCase();
    if (body === '' || isPartialMarker(body)) return true;
    const openers = [
        'tool',
        'invoke',
        'tool_calls',
        'tool-calls',
        'toolcalls',
        'tool_call',
        'tool-call'
    ];
    return openers.some((opener)=>opener.startsWith(body) || body.startsWith(opener));
}
function isPartialMarker(body) {
    const trimmed = body.trimStart();
    if (trimmed === '') return true;
    const forms = [
        ...MARKUP_PREFIXES,
        ...ASCII_PREFIXES
    ];
    const candidates = [
        trimmed,
        normalizeFullwidth(trimmed.slice(0, 8))
    ];
    return candidates.some((candidate)=>candidate !== '' && forms.some((form)=>form.startsWith(candidate) && candidate.length < form.length));
}
function normalizeFullwidth(text) {
    let normalized = '';
    for (const character of text){
        const code = character.codePointAt(0) ?? 0;
        normalized += code >= 0xff01 && code <= 0xff5e ? String.fromCodePoint(code - 0xfee0) : character;
    }
    return normalized;
}
function possibleThinkClosePrefixLength(text) {
    const TAG = '</think';
    for(let length = Math.min(TAG.length, text.length); length > 0; length--){
        if (text.endsWith(TAG.slice(0, length))) return length;
    }
    return 0;
}
function possibleThinkPrefixLength(text) {
    const TAG = '<think';
    for(let length = Math.min(TAG.length, text.length); length > 0; length--){
        if (text.endsWith(TAG.slice(0, length))) return length;
    }
    return 0;
}
export class DsmlStreamBuffer {
    pending = '';
    thinkOpen = false;
    gate;
    withHeld = {};
    withheldOnce = false;
    noticeSent = false;
    openerSeen = false;
    constructor(gate){
        this.gate = gate;
    }
    standDown() {
        this.nativeCalls = true;
    }
    nativeCalls = false;
    add(chunk) {
        this.pending += chunk;
        const think = this.scrubThinkChannel();
        if (think.inside) {
            return {
                text: think.emitted,
                prose: hasProse(think.emitted),
                withheld: false
            };
        }
        const parts = [];
        const calls = [];
        if (this.gate.declaredNames.size === 0) {
            const text = this.pending;
            this.pending = '';
            return {
                text,
                prose: hasProse(text),
                withheld: false
            };
        }
        this.openerSeen ||= hasMarkedOpener(this.pending);
        for(;;){
            const found = findFirstOpener(this.pending, ignoredSpans(this.pending));
            if (found === undefined) break;
            this.openerSeen = true;
            if (this.nativeCalls) {
                const head = stripMarkup(this.pending.slice(0, found.open.start)).trimEnd();
                if (head !== '') parts.push(head);
                this.pending = this.pending.slice(found.close === undefined ? found.open.start : found.close.end + 1);
                if (found.close === undefined) return finish(parts, calls, this.takeWithheld());
                continue;
            }
            const head = this.stripDebris(this.pending.slice(0, found.open.start));
            if (head !== '') parts.push(head);
            if (found.close === undefined) {
                this.pending = this.pending.slice(found.open.start);
                return finish(parts, calls, this.takeWithheld());
            }
            const body = this.pending.slice(found.open.start, found.close.end + 1);
            const parsed = parseBlock(body, this.gate, this.withHeld);
            if (parsed.calls.length > 0) calls.push(...parsed.calls);
            else if (!parsed.withheld) parts.push(body);
            this.pending = this.pending.slice(found.close.end + 1);
        }
        if (this.gate.bareMarkup === true && !this.nativeCalls) {
            const start = findBareBlockStart(this.pending, this.gate);
            if (start !== -1) {
                this.bareSeen = true;
                const head = this.stripDebris(this.pending.slice(0, start));
                if (head !== '') parts.push(head);
                this.pending = this.pending.slice(start);
                return finish(parts, calls, this.takeWithheld());
            }
            if (hasBareProtocolWord(this.pending)) {
                const holdAt = firstBareCandidateAt(this.pending, this.gate);
                if (holdAt !== -1) {
                    const head = this.stripDebris(this.pending.slice(0, holdAt));
                    if (head !== '') parts.push(head);
                    this.pending = this.pending.slice(holdAt);
                    this.bareSeen = true;
                    return finish(parts, calls, this.takeWithheld());
                }
            }
        }
        const hold = holdFrom(this.pending, ignoredSpans(this.pending), this.gate);
        if (hold > 0) {
            const tail = this.stripDebris(this.pending.slice(0, hold));
            if (tail !== '') parts.push(tail);
        }
        this.pending = this.pending.slice(hold);
        return finish(parts, calls, this.takeWithheld());
    }
    bareSeen = false;
    flush() {
        if (this.thinkOpen) {
            this.pending = '';
            this.thinkOpen = false;
            return {
                text: '',
                prose: false,
                withheld: false
            };
        }
        let text = this.pending;
        this.pending = '';
        const bareCalls = [];
        if (this.bareSeen && this.gate.bareMarkup === true && !this.nativeCalls) {
            const call = parseBareBlock(text, this.gate);
            if (call !== undefined) {
                const start = findBareBlockStart(text, this.gate);
                text = start === -1 ? text : stripBareBlock(text, this.gate);
                bareCalls.push(call);
            }
        }
        if (isUnnamedInvoke(text) && this.gate.onWithheld !== undefined) {
            this.withHeld.reason ??= 'unnamed-invoke';
            text = '';
        }
        if (this.openerSeen || this.debris()) {
            text = dropUnfinishedMarkerTail(text, this.nativeCalls ? {} : this.withHeld);
            text = this.nativeCalls ? stripMarkup(text) : stripLoneClosers(text, this.withHeld, this.openerSeen);
        }
        const state = this.takeWithheld();
        const outcome = {
            text,
            prose: hasProse(text),
            withheld: state.withheld
        };
        if (state.withheldReason !== undefined) outcome.withheldReason = state.withheldReason;
        if (bareCalls.length > 0) outcome.calls = bareCalls;
        return outcome;
    }
    stripDebris(text) {
        if (this.nativeCalls) return stripMarkup(text);
        if (this.debris()) return stripStray(text, this.withHeld);
        return stripLoneClosers(text, this.withHeld, this.openerSeen);
    }
    debris() {
        return this.withheldOnce || this.withHeld.reason !== undefined;
    }
    scrubThinkChannel() {
        const OPEN = /<think(?=[>\s:])[^>]*>/u;
        const CLOSE = /<\/think(?=[>\s:])[^>]*>/u;
        let text = this.pending;
        let kept = '';
        for(;;){
            if (this.thinkOpen) {
                const close = CLOSE.exec(text);
                if (close === null) {
                    this.pending = text;
                    return {
                        inside: true,
                        emitted: kept
                    };
                }
                text = text.slice(close.index + close[0].length);
                this.thinkOpen = false;
                continue;
            }
            const open = OPEN.exec(text);
            if (open === null) {
                kept += text;
                break;
            }
            kept += text.slice(0, open.index);
            text = text.slice(open.index + open[0].length);
            this.thinkOpen = true;
        }
        this.pending = kept;
        return {
            inside: this.thinkOpen,
            emitted: ''
        };
    }
    takeWithheld() {
        const reason = this.withHeld.reason;
        if (reason === undefined) return {
            withheld: false
        };
        this.withHeld = {};
        this.withheldOnce = true;
        if (this.noticeSent) return {
            withheld: true
        };
        this.noticeSent = true;
        this.gate.onWithheld?.(reason);
        return {
            withheld: true,
            withheldReason: reason
        };
    }
}
function isUnnamedInvoke(body) {
    const open = scanTag(body, 0);
    return open !== undefined && !open.closing && open.name === 'invoke' && open.attributes.trim() === '';
}
function finish(parts, calls, state) {
    const text = parts.join('');
    const outcome = {
        text,
        prose: hasProse(text),
        withheld: state.withheld
    };
    if (state.withheldReason !== undefined) outcome.withheldReason = state.withheldReason;
    if (calls.length > 0) outcome.calls = [
        ...calls
    ];
    return outcome;
}


//# sourceURL=dsml-recovery.ts