import { Readable } from 'node:stream';
import { DsmlStreamBuffer } from './dsml-recovery.js';
import { declaredTools } from './upstream.js';
export function usageOfChunk(chunk) {
    const usage = chunk['usage'];
    if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) return undefined;
    const record = usage;
    const count = (value)=>typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
    const promptTokens = count(record['prompt_tokens']);
    const completionTokens = count(record['completion_tokens']);
    const details = record['prompt_tokens_details'];
    const fromDetails = typeof details === 'object' && details !== null && !Array.isArray(details) ? count(details['cached_tokens']) : undefined;
    const cachedTokens = fromDetails ?? count(record['prompt_cache_hit_tokens']);
    const credit = count(record['credit']);
    if (promptTokens === undefined && completionTokens === undefined && cachedTokens === undefined && credit === undefined) {
        return undefined;
    }
    return {
        ...promptTokens === undefined ? {} : {
            promptTokens
        },
        ...completionTokens === undefined ? {} : {
            completionTokens
        },
        ...cachedTokens === undefined ? {} : {
            cachedTokens
        },
        ...credit === undefined ? {} : {
            credit
        }
    };
}
function dataPayload(frame) {
    for (const line of frame.split('\n')){
        const trimmed = line.trimEnd();
        if (!trimmed.startsWith('data:')) continue;
        return trimmed.slice('data:'.length).trim();
    }
    return undefined;
}
function finishReasonOf(choice) {
    const reason = choice['finish_reason'];
    return typeof reason === 'string' ? reason : '';
}
function callsFrame(chunk, choice, calls) {
    const toolCalls = calls.map((call, index)=>({
            index,
            id: call.id,
            type: 'function',
            function: {
                name: call.name,
                arguments: call.arguments
            }
        }));
    const next = {
        ...chunk,
        choices: [
            {
                ...choice,
                delta: {
                    tool_calls: toolCalls
                },
                finish_reason: 'tool_calls'
            }
        ]
    };
    return `data: ${JSON.stringify(next)}\n\n`;
}
function contentFrame(chunk, choice, content) {
    const delta = {
        ...choice['delta'],
        content
    };
    const next = {
        ...chunk,
        choices: [
            {
                ...choice,
                delta
            }
        ]
    };
    return `data: ${JSON.stringify(next)}\n\n`;
}
export class RecoveryStream {
    sink;
    logger;
    onUsage;
    onCredit;
    carry = '';
    decoder = new TextDecoder('utf-8');
    held = [];
    windowOpened = false;
    windowClosed = false;
    wroteContent = false;
    sawResidue = false;
    sawDone = false;
    nativeCallsSeen = false;
    lastChunk;
    lastChoice;
    buffer;
    notice;
    usageReported = false;
    creditReported = false;
    constructor(sink, gate, logger, notice, onUsage, onCredit){
        this.sink = sink;
        this.logger = logger;
        this.onUsage = onUsage;
        this.onCredit = onCredit;
        this.buffer = gate === undefined ? undefined : new DsmlStreamBuffer(gate);
        this.notice = notice;
    }
    flushNotice() {
        const notice = this.notice;
        if (notice === undefined) return;
        this.notice = undefined;
        if (!this.sink.writable) return;
        const chunk = {
            choices: [
                {
                    index: 0,
                    delta: {},
                    finish_reason: ''
                }
            ]
        };
        const choiceRecord = {
            index: 0,
            delta: {},
            finish_reason: ''
        };
        this.windowOpened = true;
        this.emitFrame(contentFrame(chunk, choiceRecord, notice));
    }
    get delivered() {
        return this.wroteContent;
    }
    get residueSeen() {
        return this.sawResidue;
    }
    emitFrame(frame) {
        if (frame.endsWith('\n\n')) {
            this.sink.write(frame);
            return;
        }
        this.sink.write(frame.endsWith('\n') ? `${frame}\n` : `${frame}\n\n`);
    }
    noteResidue(seen) {
        this.sawResidue ||= seen;
    }
    async consume(body) {
        if (body === null) return;
        const source = Readable.fromWeb(body);
        try {
            for await (const chunk of source){
                this.push(this.decoder.decode(chunk, {
                    stream: true
                }));
            }
        } catch (error) {
            const aborted = error instanceof Error && (error.name === 'AbortError' || error.code === 'ABORT_ERR' || /aborted|cancelled/i.test(error.message));
            if (!aborted) this.logger?.warn('qoder-connect-workbuddy: upstream stream failed mid-flight', error);
        }
        const tail = this.carry;
        this.carry = '';
        if (tail !== '') {
            const lineTerminated = tail.endsWith('\n');
            this.handleFrame(lineTerminated ? `${tail}\n` : `${tail}\n\n`);
        }
        this.decoder.decode();
    }
    finish() {
        const flushed = this.buffer?.flush();
        if (flushed !== undefined) {
            this.emitFlushedCalls(flushed);
            if (flushed.text !== '') {
                this.noteResidue(!flushed.prose);
                this.emitContent(flushed.text);
            }
        }
        this.closeWindow();
        if (!this.sawDone && this.sink.writable) this.emitFrame('data: [DONE]\n\n');
        if (this.sink.writable) this.sink.end();
    }
    discard() {
        this.held = [];
        this.windowClosed = true;
    }
    push(text) {
        this.carry += text;
        let start = 0;
        for(;;){
            const newline = this.carry.indexOf('\n', start);
            if (newline === -1) break;
            const line = this.carry.slice(start, newline);
            if (line.trim() === '') {
                const frame = this.carry.slice(0, newline + 1);
                this.carry = this.carry.slice(newline + 1);
                start = 0;
                this.handleFrame(frame);
                continue;
            }
            start = newline + 1;
        }
    }
    noteUsage(chunk) {
        if ((this.usageReported || this.onUsage === undefined) && (this.creditReported || this.onCredit === undefined)) return;
        const usage = usageOfChunk(chunk);
        if (usage === undefined) return;
        if (!this.creditReported && this.onCredit !== undefined && usage.credit !== undefined) {
            this.creditReported = true;
            this.onCredit(usage.credit);
        }
        if (this.usageReported || this.onUsage === undefined) return;
        this.usageReported = true;
        try {
            this.onUsage(usage);
        } catch (error) {
            this.logger?.warn('qoder-connect-workbuddy: usage report failed', error);
        }
    }
    handleFrame(frame) {
        const payload = dataPayload(frame);
        if (payload === undefined) {
            this.send(frame, false);
            return;
        }
        if (payload === '[DONE]') {
            this.sawDone = true;
            this.send(frame, false);
            return;
        }
        let chunk;
        try {
            chunk = JSON.parse(payload);
        } catch  {
            this.send(frame, false);
            return;
        }
        const choices = chunk['choices'];
        this.noteUsage(chunk);
        const choice = Array.isArray(choices) ? choices[0] : undefined;
        if (typeof choice !== 'object' || choice === null || Array.isArray(choice)) {
            this.send(frame, false);
            return;
        }
        const choiceRecord = choice;
        const deltaValue = choiceRecord['delta'];
        const delta = typeof deltaValue === 'object' && deltaValue !== null && !Array.isArray(deltaValue) ? deltaValue : undefined;
        if (delta === undefined) {
            this.send(frame, false);
            return;
        }
        const nativeCalls = delta['tool_calls'];
        if (Array.isArray(nativeCalls) && nativeCalls.length > 0) {
            this.nativeCallsSeen = true;
            this.buffer?.standDown();
            this.windowOpened = true;
            this.flushNotice();
            this.send(frame, false);
            this.wroteContent = true;
            this.closeWindow();
            return;
        }
        const content = delta['content'];
        if (typeof content !== 'string' || content === '') {
            const reason = finishReasonOf(choiceRecord);
            if (reason !== '') this.drainBuffer();
            this.send(frame, reason !== '');
            return;
        }
        if (this.buffer === undefined) {
            this.windowOpened = true;
            this.flushNotice();
            this.closeWindow();
            this.emitFrame(frame);
            this.wroteContent = true;
            return;
        }
        this.windowOpened = true;
        this.lastChunk = chunk;
        this.lastChoice = choiceRecord;
        const outcome = this.buffer.add(content);
        if (outcome.calls !== undefined && outcome.calls.length > 0) {
            this.flushNotice();
            this.send(callsFrame(chunk, choiceRecord, outcome.calls), false);
            this.wroteContent = true;
            this.closeWindow();
            if (outcome.text !== '') this.emitFrame(contentFrame(chunk, choiceRecord, outcome.text));
            return;
        }
        this.noteResidue(!outcome.prose && outcome.text !== '');
        if (outcome.text === '') {
            this.send(contentFrame(chunk, choiceRecord, ''), false);
            return;
        }
        if (outcome.prose) {
            this.flushNotice();
            this.send(contentFrame(chunk, choiceRecord, outcome.text), false);
            this.wroteContent = true;
            this.closeWindow();
            return;
        }
        this.send(contentFrame(chunk, choiceRecord, outcome.text), false);
    }
    drainBuffer() {
        const flushed = this.buffer?.flush();
        if (flushed === undefined) return;
        this.emitFlushedCalls(flushed);
        if (flushed.text === '') return;
        this.noteResidue(!flushed.prose);
        this.emitContent(flushed.text);
    }
    emitFlushedCalls(flushed) {
        if (flushed.calls === undefined || flushed.calls.length === 0) return;
        const chunk = this.lastChunk;
        const choice = this.lastChoice;
        if (chunk === undefined || choice === undefined) {
            this.logger?.warn('qoder-connect-workbuddy: recovered a call with no frame template to send it in');
            return;
        }
        this.flushNotice();
        this.send(callsFrame(chunk, choice, flushed.calls), false);
        this.wroteContent = true;
        this.closeWindow();
    }
    emitContent(text) {
        const chunk = {
            choices: [
                {
                    index: 0,
                    delta: {},
                    finish_reason: ''
                }
            ]
        };
        const choiceRecord = {
            index: 0,
            delta: {},
            finish_reason: ''
        };
        this.windowOpened = true;
        const frame = contentFrame(chunk, choiceRecord, text);
        if (text.trim() !== '') {
            this.flushNotice();
            this.send(frame, false);
            this.wroteContent = true;
            this.closeWindow();
            return;
        }
        this.send(frame, false);
    }
    send(frame, final) {
        if (this.windowClosed || !this.windowOpened) {
            this.emitFrame(frame);
            return;
        }
        const entry = {
            frame,
            final
        };
        if (!final) {
            const at = this.held.findIndex((item)=>item.final);
            if (at !== -1) {
                this.held.splice(at, 0, entry);
                return;
            }
        }
        this.held.push(entry);
    }
    closeWindow() {
        this.windowClosed = true;
        const pending = this.held;
        this.held = [];
        for (const entry of pending)this.emitFrame(entry.frame);
    }
}
export function gateForBody(bodyJson) {
    const declared = declaredTools(bodyJson);
    if (declared === undefined) return undefined;
    return {
        declaredNames: declared.names,
        requiredParameters: declared.requiredParameters,
        acceptedParameters: declared.acceptedParameters,
        inferFromSchema: true,
        repairNearMissName: true,
        bareMarkup: true,
        ...declared.pinnedToolName === undefined ? {} : {
            pinnedToolName: declared.pinnedToolName
        }
    };
}


//# sourceURL=recovery-stream.ts