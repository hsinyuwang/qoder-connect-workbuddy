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
export const FALLBACK_WORKBUDDY_MODELS_GLOBAL = [
    {
        id: 'fast-model',
        name: 'Fast',
        contextWindow: 200_000,
        maxTokens: 32_000
    },
    {
        id: 'balanced-model',
        name: 'Balanced',
        contextWindow: 256_000,
        maxTokens: 32_000
    },
    {
        id: 'primary-model',
        name: 'Primary',
        contextWindow: 272_000,
        maxTokens: 72_000
    },
    {
        id: 'hy4-preview',
        name: 'Hy4 Preview',
        contextWindow: 1_000_000,
        maxTokens: 64_000
    },
    {
        id: 'hy3',
        name: 'Hy3',
        contextWindow: 192_000,
        maxTokens: 64_000
    },
    {
        id: 'deepseek-v4.1-flash',
        name: 'DeepSeek-V4.1-Flash',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'deepseek-v4.1-flash-sg',
        name: 'DeepSeek-V4.1-Flash',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'gpt-6-astra',
        name: 'GPT-6-Astra',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'gpt-6.1-sol',
        name: 'GPT-6.1-Sol',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'gpt-6-sol',
        name: 'GPT-6-Sol',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'gpt-6-luna',
        name: 'GPT-6-Luna',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'gpt-5.6-sol',
        name: 'GPT-5.6-Sol',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'gpt-5.6-terra',
        name: 'GPT-5.6-Terra',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'gpt-5.6-luna',
        name: 'GPT-5.6-Luna',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'gpt-5.5',
        name: 'GPT-5.5',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'gpt-5.4',
        name: 'GPT-5.4',
        contextWindow: 272_000,
        maxTokens: 72_000
    },
    {
        id: 'grok-4.7',
        name: 'Grok-4.7',
        contextWindow: 500_000,
        maxTokens: 128_000
    },
    {
        id: 'gemini-3.8-flash',
        name: 'Gemini-3.8-Flash',
        contextWindow: 1_000_000,
        maxTokens: 65_536
    },
    {
        id: 'glm-5.3-flash',
        name: 'GLM-5.3-Flash',
        contextWindow: 1_000_000,
        maxTokens: 32_000
    },
    {
        id: 'glm-5.3',
        name: 'GLM-5.3',
        contextWindow: 1_000_000,
        maxTokens: 48_000
    },
    {
        id: 'glm-5.2',
        name: 'GLM-5.2',
        contextWindow: 1_000_000,
        maxTokens: 48_000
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
        id: 'kimi-k3.1-pro-highspeed',
        name: 'Kimi-K3.1-Pro-Highspeed',
        contextWindow: 1_000_000,
        maxTokens: 32_000
    },
    {
        id: 'kimi-k3',
        name: 'Kimi-K3',
        contextWindow: 1_000_000,
        maxTokens: 32_000
    },
    {
        id: 'max-model',
        name: 'Max',
        contextWindow: 272_000,
        maxTokens: 72_000
    },
    {
        id: 'hy4std',
        name: 'Hy4',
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
        id: 'hy4flash-free',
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
        id: 'gpt-6.2-astra',
        name: 'GPT-6.2-Astra',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'gpt-6.2-sol',
        name: 'GPT-6.2-Sol',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'gpt-6.1-terra',
        name: 'GPT-6.1-Terra',
        contextWindow: 1_000_000,
        maxTokens: 128_000
    },
    {
        id: 'gemini-4-hydrogen',
        name: 'Gemini-4-Hydrogen',
        contextWindow: 1_000_000,
        maxTokens: 65_536
    },
    {
        id: 'gemini-4-argon',
        name: 'Gemini-4-Argon',
        contextWindow: 1_000_000,
        maxTokens: 65_536
    },
    {
        id: 'glm-5.4',
        name: 'GLM-5.4',
        contextWindow: 1_000_000,
        maxTokens: 32_768
    },
    {
        id: 'step-5',
        name: 'Step-5',
        contextWindow: 1_000_000,
        maxTokens: 64_000
    }
];
export function fallbackModelsFor(region) {
    return region === 'global' ? FALLBACK_WORKBUDDY_MODELS_GLOBAL : FALLBACK_WORKBUDDY_MODELS;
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