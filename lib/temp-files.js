import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
export const TEMP_MEDIA_KEEP = 20;
export async function pruneTempDir(dir, keep = TEMP_MEDIA_KEEP, extensions = [
    '.png',
    '.mp4'
]) {
    let names;
    try {
        names = (await readdir(dir)).filter((name)=>extensions.some((ext)=>name.endsWith(ext)));
    } catch  {
        return 0;
    }
    if (names.length <= keep) return 0;
    const dated = await Promise.all(names.map(async (name)=>{
        const path = join(dir, name);
        try {
            return {
                path,
                mtimeMs: (await stat(path)).mtimeMs
            };
        } catch  {
            return {
                path,
                mtimeMs: 0
            };
        }
    }));
    dated.sort((a, b)=>b.mtimeMs - a.mtimeMs);
    let removed = 0;
    for (const entry of dated.slice(Math.max(0, keep))){
        try {
            await rm(entry.path, {
                force: true
            });
            removed += 1;
        } catch  {}
    }
    return removed;
}


//# sourceURL=temp-files.ts