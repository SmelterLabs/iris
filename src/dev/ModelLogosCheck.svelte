<script lang="ts">
  import LabIcon from '../lib/components/LabIcon.svelte';
  import ModelLabel from '../lib/components/ModelLabel.svelte';
  import ModelLogo from '../lib/components/ModelLogo.svelte';
  import { ICON_SOURCES, isInkIcon, type IconId } from '../lib/labIcons';
  import { describeProvider, modelDisplayName } from '../lib/modelDisplay';
  import { modelTint, modelTintStyle } from '../lib/modelTint';

  const ICONS: IconId[] = [...(Object.keys(ICON_SOURCES) as IconId[]), 'generic'];
  const SIZES = [12, 14, 16, 24];

  /** One invented id per family, plus the same model through resellers. */
  const MODELS: Array<{ model: string; provider?: string }> = [
    { model: 'claude-opus-5-5' },
    { model: 'gpt-6.2-sol' },
    { model: 'o4-mini' },
    { model: 'gemini-4-neon' },
    { model: 'gemma-4-27b-it' },
    { model: 'grok-4.7' },
    { model: 'llama-3.3-70b-instruct' },
    { model: 'mistral-large-2512' },
    { model: 'deepseek-v4-pro' },
    { model: 'qwen3.8-max' },
    { model: 'kimi-k3.1' },
    { model: 'moonshot-v1-128k' },
    { model: 'glm-5.3' },
    { model: 'command-a' },
    { model: 'nova-pro' },
    { model: 'titan-text-premier' },
    { model: 'phi-4' },
    { model: 'nemotron-3-super-120b-a12b' },
    { model: 'sonar-pro' },
    { model: 'minimax-m3' },
    { model: 'mimo-v2.6-pro' },
    { model: 'hy3' },
    { model: 'step-3.7-flash' },
    { model: 'solar-pro4' },
    { model: 'fugu-ultra' },
    { model: 'hermes-4-405b' },
    { model: 'anthropic/claude-opus-5.5', provider: 'openrouter' },
    { model: 'us.anthropic.claude-sonnet-5-5-v1:0', provider: 'bedrock' },
    { model: 'google/gemini-4-neon', provider: 'openrouter' },
    { model: 'x-ai/grok-4.7', provider: 'openrouter' },
    { model: 'big-pickle', provider: 'provider-alpha' },
  ];

  /** One model per tint, the last one on the fallback. */
  const TINTED = ['gemini-4-neon', 'claude-opus-5-5', 'gpt-6.2-sol', 'grok-4.7', 'deepseek-v4-pro', 'big-pickle'];

  const PROVIDERS = [
    'anthropic', 'openai', 'gemini', 'antigravity', 'vertex', 'xai', 'mistral', 'deepseek',
    'alibaba', 'kimi-coding', 'zai', 'bedrock', 'aws', 'azure-foundry', 'nvidia', 'nous',
    'openrouter', 'opencode-zen', 'huggingface', 'ollama-cloud', 'lmstudio', 'fireworks',
    'novita', 'ai-gateway', 'kilocode', 'deepinfra', 'nebius', 'gmi', 'arcee', 'groq',
    'together', 'cerebras', 'copilot', 'commandcode', 'provider-alpha',
  ];

  const SURFACES = [
    { name: 'Theme surface', style: '' },
    { name: 'Light surface', style: 'background:#f6f4ef;color:#1d1b24;--logo-dark-fill:initial' },
  ];
</script>

<main class="min-h-screen space-y-6 p-6 text-[13px] iris-ink">
  <h1 class="text-base font-semibold">Model logos</h1>

  {#each SURFACES as surface (surface.name)}
    <section class="rounded-lg p-4" style={surface.style} data-surface={surface.name}>
      <h2 class="mb-3 text-[11px] font-semibold uppercase tracking-wide opacity-70">
        {surface.name}: every logo at {SIZES.join(', ')} px
      </h2>
      <div class="grid grid-cols-5 gap-x-6 gap-y-2">
        {#each ICONS as icon (icon)}
          <div class="flex items-center gap-2">
            {#each SIZES as size (size)}
              <span class="inline-flex" style="font-size:{size / 1.15}px"><LabIcon {icon} /></span>
            {/each}
            <span class="truncate text-[11px] opacity-70">{icon}{isInkIcon(icon) ? ' (ink)' : ''}</span>
          </div>
        {/each}
      </div>

      <h2 class="mb-3 mt-5 text-[11px] font-semibold uppercase tracking-wide opacity-70">
        Model labels: sidebar size, then normal size
      </h2>
      <div class="grid grid-cols-3 gap-x-6 gap-y-1.5">
        {#each MODELS as entry (entry.model)}
          <div class="flex items-center gap-4">
            <span class="w-40 text-[11px]"><ModelLabel model={entry.model} provider={entry.provider} size="dense" /></span>
            <span class="text-[13px]"><ModelLabel model={entry.model} provider={entry.provider} /></span>
          </div>
        {/each}
      </div>

      <!-- Tints are theme tokens, so they are judged on the theme's own surface only. -->
      {#if !surface.style}
      <h2 class="mb-3 mt-5 text-[11px] font-semibold uppercase tracking-wide opacity-70">
        Borderless model logos: tinted pill working, pill idle, compact working, compact idle, in text
      </h2>
      <div class="grid grid-cols-2 gap-x-6 gap-y-2">
        {#each TINTED as model (model)}
          {@const tint = modelTint(model)}
          <div class="flex items-center gap-3" data-tint-row={tint.id}>
            {#each [true, false] as working (working)}
              <span class="check-tint-pill" style={modelTintStyle(tint)}>
                <ModelLogo {model} {working} decorative />
                <span>{modelDisplayName(model)}</span>
              </span>
            {/each}
            <ModelLogo {model} size={16} working />
            <ModelLogo {model} size={16} />
            <span>with <ModelLogo {model} size={15} ring={false} /> in a sentence</span>
          </div>
        {/each}
      </div>
      {/if}

      <h2 class="mb-3 mt-5 text-[11px] font-semibold uppercase tracking-wide opacity-70">
        Provider group headers: connected, then not connected
      </h2>
      <div class="grid grid-cols-5 gap-x-6 gap-y-1.5">
        {#each PROVIDERS as slug (slug)}
          {@const brand = describeProvider(slug)}
          <div class="flex items-center gap-1.5 text-[11px] font-semibold">
            <LabIcon icon={brand.icon} label={brand.iconLabel} />
            <LabIcon icon={brand.icon} muted />
            <span class="truncate">{slug}</span>
          </div>
        {/each}
      </div>
    </section>
  {/each}
</main>

<style>
  .check-tint-pill {
    display: inline-flex;
    align-items: center;
    gap: 9px;
    padding: 6px 15px 6px 8px;
    border-radius: 999px;
    background: var(--model-tint-bg);
    color: var(--model-tint-ink);
    box-shadow: inset 0 0 0 1px var(--model-tint-edge);
    font-size: 12.5px;
    font-weight: 500;
  }
</style>
