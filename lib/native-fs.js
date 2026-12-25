import { existsSync as nodeExistsSync } from 'node:fs';
import { createRequire } from 'node:module';
function loadOriginalFs() {
    try {
        const specifier = 'original-fs';
        return createRequire(import.meta.url)(specifier);
    } catch  {
        return undefined;
    }
}
export function createNativeExistsSync(load = loadOriginalFs) {
    let selected;
    let resolved = false;
    return (path)=>{
        if (!resolved) {
            try {
                selected = load();
            } catch  {
                selected = undefined;
            }
            resolved = true;
        }
        return (selected ?? {
            existsSync: nodeExistsSync
        }).existsSync(path);
    };
}
export const existsSyncNoAsar = createNativeExistsSync();


//# sourceURL=native-fs.ts