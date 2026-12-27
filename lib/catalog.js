import { isRouterModelId } from './native-modality.js';
export const FALLBACK_WORKBUDDY_MODELS = [
    {
        id: 'hy4std',
        name: 'Hy4',
        contextWindow: 960_000,
        maxTokens: 64_000
    },
    {
        id: 'hy4flash-free',
        name: 'Hy4 flash',
        contextWindow: 960_000,
        maxTokens: 64_000
    },
    {
        id: 'hy4flash',
        name: 'Hy4 flash',
        contextWindow: 960_000,
        maxTokens: 64_000
    },
    {
        id: 'minimax-m4',
        name: 'MiniMax-M4',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'deepseek-v4.1-flash',
        name: 'DeepSeek-V4.1-Flash',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'glm-5.4',
        name: 'GLM-5.4',
        contextWindow: 1_000_000,
        maxTokens: 32_768
    },
    {
        id: 'glm-5.3',
        name: 'GLM-5.3',
        contextWindow: 1_000_000,
        maxTokens: 64_000
    },
    {
        id: 'glm-5.3-flash',
        name: 'GLM-5.3-Flash',
        contextWindow: 1_000_000,
        maxTokens: 131_072
    },
    {
        id: 'glm-5.2',
        name: 'GLM-5.2',
        contextWindow: 1_000_000,
        maxTokens: 64_000
    },
    {
        id: 'space-bunny',
        name: 'Space-Bunny',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'minimax-m3.1-flash',
        name: 'MiniMax-M3.1-Flash',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'kimi-k3.1-pro',
        name: 'Kimi-K3.1-Pro',
        contextWindow: 1_000_000,
        maxTokens: 32_000
    },
    {
        id: 'kimi-k3-1',
        name: 'Kimi-K3',
        contextWindow: 1_000_000,
        maxTokens: 32_000
    },
    {
        id: 'kimi-k2.8-preview',
        name: 'Kimi-K2.8-Preview',
        contextWindow: 1_000_000,
        maxTokens: 64_000
    },
    {
        id: 'deepseek-v4-pro',
        name: 'DeepSeek-V4-Pro',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'step-5',
        name: 'Step-5',
        contextWindow: 1_000_000,
        maxTokens: 64_000
    },
    {
        id: 'mimo-v2.6-pro',
        name: 'Xiaomi MiMo-V2.6-Pro',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    }
];
export function fallbackModelsFor(_region = 'cn') {
    return FALLBACK_WORKBUDDY_MODELS;
}
export function withoutRouters(models) {
    return models.filter((model)=>!isRouterModelId(model.id));
}
export function applyContextBudgets(catalog, budgets = {}) {
    return catalog.map((model)=>({
            ...model,
            contextWindow: budgets[model.id] === undefined ? model.contextWindow : Math.min(model.contextWindow, budgets[model.id])
        }));
}
export function effectiveContextBudget(nativeContextWindow, savedBudget) {
    return savedBudget === undefined ? nativeContextWindow : Math.min(nativeContextWindow, savedBudget);
}
export function deriveCatalog(catalog, enabled, budgets = {}) {
    const selected = enabled.size === 0 ? catalog : catalog.filter((model)=>enabled.has(model.id));
    return applyContextBudgets(selected.length === 0 && enabled.size > 0 ? catalog : selected, budgets);
}
export class WorkBuddyCatalog {
    models;
    live = false;
    usable = true;
    enabled = true;
    degraded;
    constructor(region = 'cn'){
        this.models = fallbackModelsFor(region);
    }
    current() {
        return this.usable && this.enabled ? this.models : [];
    }
    hasLiveRoster() {
        return this.live;
    }
    isRegionUsable() {
        return this.usable;
    }
    isRegionEnabled() {
        return this.enabled;
    }
    setRegionUsable(usable) {
        if (this.usable === usable) return false;
        this.usable = usable;
        return true;
    }
    setRegionEnabled(enabled) {
        if (this.enabled === enabled) return false;
        this.enabled = enabled;
        return true;
    }
    set(models, origin = 'upstream', degraded) {
        if (models.length === 0) throw new Error('workbuddy model catalog cannot be empty');
        if (origin === 'upstream') {
            this.live = true;
            this.degraded = degraded;
        }
        this.models = models.map((model)=>({
                ...model
            }));
    }
    degradation() {
        return this.degraded;
    }
}


//# sourceURL=catalog.ts