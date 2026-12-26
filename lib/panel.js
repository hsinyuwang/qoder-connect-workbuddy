import { loadConfig } from './config.js';
import { createStacks, readAllCredits } from './ops.js';
import { WorkBuddyNoAccountError } from './stack.js';
export { PANEL_MIME, PANEL_RESOURCE_URI } from './panel/types.js';
export { configRevision, isRecord, maskApiKey, mergeProbes } from './panel/utils.js';
export { buildSnapshot } from './panel/snapshot.js';
export { applyPanelSet } from './panel/set.js';
export { runPanelAction } from './panel/actions.js';
export async function panelContextFromDisk(logger) {
    const config = await loadConfig({
        ensureApiKey: true
    });
    return {
        config,
        stacks: createStacks(config, logger ?? {
            warn: ()=>undefined,
            error: ()=>undefined
        }),
        ...logger === undefined ? {} : {
            logger
        }
    };
}
export { WorkBuddyNoAccountError, readAllCredits };


//# sourceURL=panel.ts