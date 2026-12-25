import { describe, expect, it } from 'vitest';
import { hasBrandIcon, type IconId } from './labIcons';
import {
  LABS,
  MODEL_ICONS,
  describeModel,
  describeProvider,
  labelModelIds,
  labelModels,
  modelAccessibleName,
  modelDisplayName,
  modelMatchesSearch,
  modelTooltip,
  type LabId,
} from './modelDisplay';

type Row = [id: string, lab: LabId | null, name: string];

function check(rows: Row[]) {
  for (const [id, lab, name] of rows) {
    const display = describeModel(id);
    expect([id, display.lab, display.name]).toEqual([id, lab, name]);
    // The raw id is always carried through untouched.
    expect(display.id).toBe(id);
  }
}

describe('describeModel: one row per lab family', () => {
  it('names Anthropic models without the word Claude', () => {
    check([
      ['claude-fable-5-2', 'anthropic', 'Fable 5.2'],
      ['claude-opus-5-5', 'anthropic', 'Opus 5.5'],
      ['claude-opus-5', 'anthropic', 'Opus 5'],
      ['claude-sonnet-4-6', 'anthropic', 'Sonnet 4.6'],
      ['claude-haiku-5-5', 'anthropic', 'Haiku 5.5'],
      ['claude-opus-4-6-thinking', 'anthropic', 'Opus 4.6 Thinking'],
      // Older ids put the version before the tier.
      ['claude-3-5-haiku', 'anthropic', 'Haiku 3.5'],
      ['claude-3-opus', 'anthropic', 'Opus 3'],
    ]);
  });

  it('names OpenAI models in the official GPT and o-series styling', () => {
    check([
      ['gpt-6-1', 'openai', 'GPT-6.1'],
      ['gpt-6.2-sol', 'openai', 'GPT-6.2 Sol'],
      ['gpt-6.1-terra', 'openai', 'GPT-6.1 Terra'],
      ['gpt-5', 'openai', 'GPT-5'],
      ['gpt-5.4-mini', 'openai', 'GPT-5.4 Mini'],
      ['gpt-5.4-nano', 'openai', 'GPT-5.4 Nano'],
      ['gpt-5.5-pro', 'openai', 'GPT-5.5 Pro'],
      ['gpt-5.1-codex-max', 'openai', 'GPT-5.1 Codex Max'],
      ['gpt-5.6-luna-900k', 'openai', 'GPT-5.6 Luna 900K'],
      ['gpt-4o', 'openai', 'GPT-4o'],
      ['gpt-4o-mini', 'openai', 'GPT-4o Mini'],
      ['gpt-4.1', 'openai', 'GPT-4.1'],
      ['gpt-4-turbo', 'openai', 'GPT-4 Turbo'],
      ['gpt-3.5-turbo', 'openai', 'GPT-3.5 Turbo'],
      ['chatgpt-4o-latest', 'openai', 'ChatGPT-4o'],
      ['gpt-oss-120b', 'openai', 'gpt-oss-120b'],
      ['o3', 'openai', 'o3'],
      ['o3-mini', 'openai', 'o3-mini'],
      ['o4-mini', 'openai', 'o4-mini'],
      ['o1-pro', 'openai', 'o1-pro'],
      ['o3-deep-research', 'openai', 'o3 Deep Research'],
      ['codex-mini', 'openai', 'Codex Mini'],
    ]);
  });

  it('keeps Gemini as the family name for Google models', () => {
    check([
      ['gemini-4-neon', 'google', 'Gemini 4 Neon'],
      ['gemini-2.5-pro', 'google', 'Gemini 2.5 Pro'],
      ['gemini-2.5-flash', 'google', 'Gemini 2.5 Flash'],
      ['gemini-2.5-flash-lite', 'google', 'Gemini 2.5 Flash-Lite'],
      ['gemini-3.1-pro-preview', 'google', 'Gemini 3.1 Pro Preview'],
      ['gemini-1-5-pro', 'google', 'Gemini 1.5 Pro'],
      ['gemini-pro-orchestrator-neon', 'google', 'Gemini Pro Orchestrator Neon'],
      ['gemma-3-27b-it', 'google', 'Gemma 3 27B It'],
    ]);
  });

  it('names the other labs with their own casing', () => {
    check([
      ['grok-4.7', 'xai', 'Grok 4.7'],
      ['grok-4-1-fast', 'xai', 'Grok 4.1 Fast'],
      ['grok-code', 'xai', 'Grok Code'],
      ['grok-4.20-multi-agent', 'xai', 'Grok 4.20 Multi-Agent'],
      ['llama-3.3-70b-instruct', 'meta', 'Llama 3.3 70B Instruct'],
      ['llama3.2', 'meta', 'Llama 3.2'],
      ['muse-spark-1.3', 'meta', 'Muse Spark 1.3'],
      ['mistral-large-4', 'mistral', 'Mistral Large 4'],
      ['mistral-small-3.2', 'mistral', 'Mistral Small 3.2'],
      ['codestral-2', 'mistral', 'Codestral 2'],
      ['deepseek-v4-pro', 'deepseek', 'DeepSeek-V4 Pro'],
      ['deepseek-v4.1-flash', 'deepseek', 'DeepSeek-V4.1 Flash'],
      ['deepseek-chat', 'deepseek', 'DeepSeek Chat'],
      ['deepseek-flash', 'deepseek', 'DeepSeek Flash'],
      ['qwen3.8-flash', 'qwen', 'Qwen3.8 Flash'],
      ['qwen3-coder', 'qwen', 'Qwen3 Coder'],
      ['qwen4-35b-a3b', 'qwen', 'Qwen4 35B A3B'],
      ['qwq-32b', 'qwen', 'QwQ 32B'],
      ['kimi-k3.1-pro', 'moonshot', 'Kimi K3.1 Pro'],
      ['kimi-k2-thinking', 'moonshot', 'Kimi K2 Thinking'],
      ['glm-5.3', 'zhipu', 'GLM-5.3'],
      ['glm-5.3-flashx', 'zhipu', 'GLM-5.3 FlashX'],
      ['glm-5v-turbo', 'zhipu', 'GLM-5V Turbo'],
      ['glm-4.5-air', 'zhipu', 'GLM-4.5 Air'],
      ['command-r-plus', 'cohere', 'Command R+'],
      ['command-a', 'cohere', 'Command A'],
      ['aya-expanse-32b', 'cohere', 'Aya Expanse 32B'],
      ['nova-pro', 'amazon', 'Nova Pro'],
      ['amazon-ergo-1.0', 'amazon', 'Ergo 1.0'],
      ['phi-4', 'microsoft', 'Phi-4'],
      ['phi-3.5-mini', 'microsoft', 'Phi-3.5 Mini'],
      ['nemotron-3-super-120b-a12b', 'nvidia', 'Nemotron 3 Super 120B A12B'],
      ['nemotron-3.5-super-vl-120b-a12b', 'nvidia', 'Nemotron 3.5 Super VL 120B A12B'],
      ['sonar-pro', 'perplexity', 'Sonar Pro'],
      ['sonar-deep-research', 'perplexity', 'Sonar Deep Research'],
      ['minimax-m3.1-flash', 'minimax', 'MiniMax M3.1 Flash'],
      ['MiniMax-M3', 'minimax', 'MiniMax M3'],
      ['mimo-v2.6-pro', 'xiaomi', 'MiMo V2.6 Pro'],
      ['hy3', 'tencent', 'Hy3'],
      ['hy4-preview', 'tencent', 'Hy4 Preview'],
      ['step-3.7-flash', 'stepfun', 'Step 3.7 Flash'],
      ['solar-pro4', 'upstage', 'Solar Pro 4'],
      ['fugu-ultra', 'sakana', 'Fugu Ultra'],
    ]);
  });

  it('has at least one model row for every lab', () => {
    const samples: Record<LabId, string> = {
      anthropic: 'claude-opus-5-5',
      openai: 'gpt-6.2-sol',
      google: 'gemini-4-neon',
      xai: 'grok-4.7',
      meta: 'llama-3.3-70b-instruct',
      mistral: 'mistral-large-4',
      deepseek: 'deepseek-v4-pro',
      qwen: 'qwen3.8-flash',
      moonshot: 'kimi-k3',
      zhipu: 'glm-5.3',
      cohere: 'command-a',
      amazon: 'nova-pro',
      microsoft: 'phi-4',
      nvidia: 'nemotron-3-super-120b-a12b',
      perplexity: 'sonar-pro',
      minimax: 'minimax-m3',
      xiaomi: 'mimo-v2.6-pro',
      tencent: 'hy3',
      stepfun: 'step-3.7-flash',
      upstage: 'solar-pro4',
      sakana: 'fugu-ultra',
      nous: 'hermes-4-405b',
    };
    for (const lab of Object.keys(LABS) as LabId[]) {
      const display = describeModel(samples[lab]);
      expect([lab, display.lab, display.icon, display.labName]).toEqual([
        lab,
        lab,
        MODEL_ICONS.family[/^[a-z]+/.exec(samples[lab])![0]] ?? MODEL_ICONS.lab[lab],
        LABS[lab],
      ]);
    }
  });
});

describe('describeModel: logos', () => {
  it('shows the product logo of each family, else the logo of its lab', () => {
    const rows: Array<[string, IconId, string]> = [
      // Claude: the Claude mark, never the Anthropic one.
      ['claude-opus-5-5', 'claude', 'Anthropic'],
      ['claude-fable-5-2[1m]', 'claude', 'Anthropic'],
      ['claude-3-5-haiku-20241022', 'claude', 'Anthropic'],
      // Gemini: the Gemini sparkle, not the Google G or the Antigravity mark.
      ['gemini-4-neon', 'gemini', 'Google'],
      ['gemini-3.5-flash-lite', 'gemini', 'Google'],
      ['gemma-4-27b-it', 'gemma', 'Google'],
      // Grok: the Grok mark, not the xAI one.
      ['grok-4.7', 'grok', 'xAI'],
      ['grok-code-fast-2', 'grok', 'xAI'],
      ['gpt-6.2-sol', 'openai', 'OpenAI'],
      ['chatgpt-5-latest', 'openai', 'OpenAI'],
      ['codex-mini-latest', 'openai', 'OpenAI'],
      ['o4-mini', 'openai', 'OpenAI'],
      ['llama-3.3-70b-instruct', 'meta', 'Meta'],
      ['mistral-large-2512', 'mistral', 'Mistral AI'],
      ['codestral-2508', 'mistral', 'Mistral AI'],
      ['devstral-medium', 'mistral', 'Mistral AI'],
      ['deepseek-v4-pro', 'deepseek', 'DeepSeek'],
      ['qwen3.8-max', 'qwen', 'Alibaba Qwen'],
      ['qwq-32b', 'qwen', 'Alibaba Qwen'],
      ['kimi-k3.1', 'kimi', 'Moonshot AI'],
      ['moonshot-v1-128k', 'moonshot', 'Moonshot AI'],
      ['glm-5.3', 'zai', 'Z.ai'],
      ['command-a', 'cohere', 'Cohere'],
      ['aya-expanse-32b', 'cohere', 'Cohere'],
      ['nova-pro', 'nova', 'Amazon'],
      ['titan-text-premier', 'aws', 'Amazon'],
      ['phi-4', 'microsoft', 'Microsoft'],
      ['nemotron-3-super-120b-a12b', 'nvidia', 'NVIDIA'],
      ['sonar-pro', 'perplexity', 'Perplexity'],
      ['minimax-m3', 'minimax', 'MiniMax'],
      ['mimo-v2.6-pro', 'xiaomimimo', 'Xiaomi'],
      ['hy3', 'hunyuan', 'Tencent'],
      ['hunyuan-turbos-latest', 'hunyuan', 'Tencent'],
      ['step-3.7-flash', 'stepfun', 'StepFun'],
      ['solar-pro4', 'upstage', 'Upstage'],
      ['fugu-ultra', 'sakana', 'Sakana AI'],
      ['hermes-4-405b', 'nousresearch', 'Nous Research'],
    ];
    for (const [id, icon, labName] of rows) {
      const display = describeModel(id);
      expect([id, display.icon, display.labName]).toEqual([id, icon, labName]);
    }
  });

  it('keeps the model\'s own logo when a router, cloud or other reseller offers it', () => {
    const rows: Array<[string, string | null, IconId]> = [
      ['anthropic/claude-opus-5.5', 'openrouter', 'claude'],
      ['openrouter/anthropic/claude-fable-5.2', 'openrouter', 'claude'],
      ['us.anthropic.claude-sonnet-5-5-v1:0', 'bedrock', 'claude'],
      ['claude-opus-5-5', 'vertex', 'claude'],
      ['claude-sonnet-5-5', 'copilot', 'claude'],
      ['google/gemini-4-neon', 'openrouter', 'gemini'],
      ['gemini-4-neon', 'vertex', 'gemini'],
      ['x-ai/grok-4.7', 'openrouter', 'grok'],
      ['grok-4.7', 'azure-foundry', 'grok'],
      ['gpt-6.2-sol', 'azure-foundry', 'openai'],
      ['openai/gpt-6.2-sol', 'ai-gateway', 'openai'],
      ['moonshotai/kimi-k3.1', 'fireworks', 'kimi'],
      ['amazon.nova-pro-v1:0', 'bedrock', 'nova'],
      ['meta-llama/llama-3.3-70b-instruct', 'deepinfra', 'meta'],
      ['deepseek-v4-pro', 'provider-alpha', 'deepseek'],
      ['qwen3.8-27b', 'ollama', 'qwen'],
    ];
    for (const [id, provider, icon] of rows) {
      expect([id, provider, describeModel(id, { provider }).icon]).toEqual([id, provider, icon]);
    }
  });

  it('uses the lab logo for a model another lab built on a known family', () => {
    // The vendor segment names the maker; the family word alone does not.
    const display = describeModel('nvidia/llama-3.1-nemotron-70b-instruct');
    expect([display.lab, display.icon]).toEqual(['nvidia', 'nvidia']);
  });

  it('takes the lab logo for an unrecognised id from a provider that serves only its own lab', () => {
    expect(describeModel('fable-preview', { provider: 'anthropic' }).icon).toBe('claude');
    expect(describeModel('experimental-1206', { provider: 'gemini' }).icon).toBe('google');
    expect(describeModel('experimental-1206', { provider: 'openrouter' }).icon).toBe('generic');
  });

  it('names a logo for every lab and only for families Iris knows', () => {
    for (const lab of Object.keys(LABS) as LabId[]) {
      expect([lab, hasBrandIcon(MODEL_ICONS.lab[lab])]).toEqual([lab, true]);
    }
    for (const [family, icon] of Object.entries(MODEL_ICONS.family)) {
      expect([family, hasBrandIcon(icon), describeModel(`${family}-1`).icon]).toEqual([family, true, icon]);
    }
  });
});

describe('describeModel: prefixes', () => {
  it('strips routing and vendor prefixes and reports them as `via`', () => {
    const rows: Array<[string, LabId | null, string, string | null]> = [
      ['anthropic/claude-fable-5.2', 'anthropic', 'Fable 5.2', 'anthropic'],
      ['openai/gpt-6.2-sol', 'openai', 'GPT-6.2 Sol', 'openai'],
      ['openrouter/anthropic/claude-opus-5.5', 'anthropic', 'Opus 5.5', 'openrouter/anthropic'],
      ['google/gemini-4-neon', 'google', 'Gemini 4 Neon', 'google'],
      ['x-ai/grok-4.7', 'xai', 'Grok 4.7', 'x-ai'],
      ['z-ai/glm-5.3', 'zhipu', 'GLM-5.3', 'z-ai'],
      ['zai-org/glm-5', 'zhipu', 'GLM-5', 'zai-org'],
      ['moonshotai/kimi-k3', 'moonshot', 'Kimi K3', 'moonshotai'],
      ['mistralai/mistral-large-4-1t-a52b', 'mistral', 'Mistral Large 4 1T A52B', 'mistralai'],
      ['minimaxai/minimax-m3', 'minimax', 'MiniMax M3', 'minimaxai'],
      ['stepfun-ai/step-5-preview', 'stepfun', 'Step 5 Preview', 'stepfun-ai'],
      ['meta-llama/llama-3.3-70b-instruct', 'meta', 'Llama 3.3 70B Instruct', 'meta-llama'],
      ['accounts/fireworks/models/llama-3.3-70b', 'meta', 'Llama 3.3 70B', 'fireworks'],
      // provider:model
      ['openai:gpt-4o', 'openai', 'GPT-4o', 'openai'],
      ['anthropic:claude-sonnet-5-5', 'anthropic', 'Sonnet 5.5', 'anthropic'],
      ['openrouter:google/gemini-4-neon', 'google', 'Gemini 4 Neon', 'openrouter/google'],
      // Bedrock: region, vendor and a revision suffix.
      ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'anthropic', 'Sonnet 4.5', 'anthropic/us'],
      ['anthropic.claude-opus-4-1-20250805-v1:0', 'anthropic', 'Opus 4.1', 'anthropic'],
      ['eu.amazon.nova-pro-v1:0', 'amazon', 'Nova Pro', 'amazon/eu'],
      ['meta.llama3-70b-instruct-v1:0', 'meta', 'Llama 3 70B Instruct', 'meta'],
      // A company name glued to the front of the id.
      ['amazon-ergo-1.0', 'amazon', 'Ergo 1.0', 'amazon'],
    ];
    for (const [id, lab, name, via] of rows) {
      const display = describeModel(id);
      expect([id, display.lab, display.name, display.via]).toEqual([id, lab, name, via]);
    }
  });

  it('lets the vendor segment decide the lab when it names one', () => {
    // A fine-tune published by another lab than the family's.
    expect(describeModel('nvidia/llama-3.1-nemotron-70b-instruct').lab).toBe('nvidia');
    // A router is not a lab; the family decides.
    expect(describeModel('openrouter/claude-opus-5.5').lab).toBe('anthropic');
    expect(describeModel('groq/llama-3.3-70b').lab).toBe('meta');
  });
});

describe('describeModel: dates, builds and variants', () => {
  it('drops date stamps and build suffixes from the name and keeps them as `stamp`', () => {
    const rows: Array<[string, string, string | null]> = [
      ['claude-haiku-4-5-20251001', 'Haiku 4.5', '2025-10-01'],
      ['claude-opus-4-20250514', 'Opus 4', '2025-05-14'],
      ['gpt-4o-2024-08-06', 'GPT-4o', '2024-08-06'],
      ['claude-sonnet-4-5@20250929', 'Sonnet 4.5', '2025-09-29'],
      ['gemini-flash-latest', 'Gemini Flash', 'latest'],
      ['gemini-flash-lite-latest', 'Gemini Flash-Lite', 'latest'],
      ['llama3.2:latest', 'Llama 3.2', 'latest'],
      ['deepseek-v4-pro-0813', 'DeepSeek-V4 Pro', '08-13'],
      ['deepseek-r1-0528', 'DeepSeek-R1', '05-28'],
      ['grok-4.20-0309-reasoning', 'Grok 4.20 Reasoning', '03-09'],
      ['grok-4.20-0309-non-reasoning', 'Grok 4.20 Non-Reasoning', '03-09'],
      ['qwen3.8-max-0902', 'Qwen3.8 Max', '09-02'],
      ['glm-4-32b-0414-128k', 'GLM-4 32B 128K', '04-14'],
      ['mistral-large-2411', 'Mistral Large', '2024-11'],
      ['gpt-4-0613', 'GPT-4', '06-13'],
      ['claude-fable-5-2', 'Fable 5.2', null],
    ];
    for (const [id, name, stamp] of rows) {
      const display = describeModel(id);
      expect([id, display.name, display.stamp]).toEqual([id, name, stamp]);
    }
  });

  it('keeps meaningful variants as words', () => {
    check([
      ['claude-opus-5-5[1m]', 'anthropic', 'Opus 5.5 1M'],
      ['claude-fable-5-2[1m]', 'anthropic', 'Fable 5.2 1M'],
      ['gpt-6-astra-pro-fast', 'openai', 'GPT-6 Astra Pro Fast'],
      ['gemini-3-flash-preview', 'google', 'Gemini 3 Flash Preview'],
      ['glm-5-turbo', 'zhipu', 'GLM-5 Turbo'],
      ['kimi-k2.7-code', 'moonshot', 'Kimi K2.7 Code'],
      ['z-ai/glm-5.3:US', 'zhipu', 'GLM-5.3 US'],
      ['upstage/solar-mini-4-5:free', 'upstage', 'Solar Mini 4.5 Free'],
      ['nvidia/nemotron-3.5-lightning:free', 'nvidia', 'Nemotron 3.5 Lightning Free'],
      ['qwen3:30b', 'qwen', 'Qwen3 30B'],
      ['qwen3-235b-a22b-fp8', 'qwen', 'Qwen3 235B A22B FP8'],
    ]);
  });

  it('joins only short digit groups into a version', () => {
    check([
      ['claude-opus-4-1', 'anthropic', 'Opus 4.1'],
      ['gpt-4-32k', 'openai', 'GPT-4 32K'],
      ['llama-3-8b', 'meta', 'Llama 3 8B'],
      ['solar-mini-4-5', 'upstage', 'Solar Mini 4.5'],
    ]);
  });
});

describe('describeModel: unknown ids', () => {
  it('shows the neutral icon and a cleaned-up id, never a guessed logo', () => {
    const rows: Array<[string, string]> = [
      ['big-pickle', 'Big Pickle'],
      ['default', 'Default'],
      ['stealth/tinsel-alpha', 'Tinsel Alpha'],
      ['openrouter/pareto-code', 'Pareto Code'],
      ['longcat-2.5-preview-free', 'Longcat 2.5 Preview Free'],
      ['some_local_model_7b', 'Some Local Model 7B'],
      ['x-preview-f-free', 'X Preview F Free'],
    ];
    for (const [id, name] of rows) {
      const display = describeModel(id);
      expect([id, display.lab, display.labName, display.icon, display.name]).toEqual([
        id,
        null,
        null,
        'generic',
        name,
      ]);
    }
  });

  it('never returns an empty name', () => {
    // Ids with nothing to name fall back to the id itself.
    for (const id of ['', '   ', '---', '/', ':', '@']) {
      const display = describeModel(id);
      expect([id, display.lab, display.name]).toEqual([id, null, id.trim()]);
    }
  });

  it('takes the lab from a provider that only serves its own models', () => {
    expect(describeModel('text-embedding-3-small').lab).toBeNull();
    expect(describeModel('text-embedding-3-small', { provider: 'openai-api' }).lab).toBe('openai');
    // A reseller says nothing about who made an unrecognised model.
    expect(describeModel('big-pickle', { provider: 'opencode-zen' }).lab).toBeNull();
    expect(describeModel('big-pickle', { provider: 'bedrock' }).lab).toBeNull();
  });
});

describe('describeModel: a name supplied by the gateway', () => {
  it('prefers a usable supplied name and still strips the lab', () => {
    expect(describeModel('claude-opus-5-5', { displayName: 'Claude Opus 5.5' }).name).toBe('Opus 5.5');
    expect(describeModel('sample-xl-2', { displayName: 'Sample XL Two' }).name).toBe('Sample XL Two');
    expect(
      describeModel('anthropic/claude-opus-5.5', { displayName: 'Anthropic: Claude Opus 5.5' }).name,
    ).toBe('Opus 5.5');
  });

  it('derives the name when the supplied one is the id again or not presentable', () => {
    expect(describeModel('gpt-6.2-sol', { displayName: 'gpt-6.2-sol' }).name).toBe('GPT-6.2 Sol');
    expect(describeModel('gpt-6.2-sol', { displayName: 'openai/gpt-6.2-sol' }).name).toBe('GPT-6.2 Sol');
    expect(describeModel('gpt-6.2-sol', { displayName: '   ' }).name).toBe('GPT-6.2 Sol');
    expect(describeModel('gpt-6.2-sol', { displayName: 'x'.repeat(80) }).name).toBe('GPT-6.2 Sol');
  });
});

describe('text helpers', () => {
  it('gives the name alone, the name with its lab, and the raw id for a tooltip', () => {
    expect(modelDisplayName('claude-fable-5-2')).toBe('Fable 5.2');
    expect(modelAccessibleName('claude-fable-5-2')).toBe('Anthropic Fable 5.2');
    expect(modelAccessibleName('big-pickle')).toBe('Big Pickle');
    expect(modelTooltip('claude-fable-5-2')).toBe('claude-fable-5-2');
    expect(modelTooltip('claude-fable-5-2', 'Provider Alpha')).toBe('claude-fable-5-2 · Provider Alpha');
  });
});

describe('labelModels: no two different models read the same in one list', () => {
  const labels = (ids: string[]) => labelModels(ids.map((model) => ({ model }))).map((l) => l.label);

  it('leaves names alone when nothing collides', () => {
    const out = labelModels([{ model: 'claude-opus-5-5' }, { model: 'claude-opus-5-5[1m]' }]);
    expect(out.map((l) => [l.label, l.tag])).toEqual([
      ['Opus 5.5', null],
      ['Opus 5.5 1M', null],
    ]);
  });

  it('adds the date to a dated id next to the undated one', () => {
    expect(labels(['claude-haiku-4-5', 'claude-haiku-4-5-20251001'])).toEqual([
      'Haiku 4.5',
      'Haiku 4.5 (2025-10-01)',
    ]);
    expect(labels(['deepseek/deepseek-v4-pro', 'deepseek/deepseek-v4-pro-0813'])).toEqual([
      'DeepSeek-V4 Pro',
      'DeepSeek-V4 Pro (08-13)',
    ]);
    expect(labels(['gemini-flash', 'gemini-flash-latest'])).toEqual([
      'Gemini Flash',
      'Gemini Flash (latest)',
    ]);
  });

  it('tells two dated builds apart by their dates', () => {
    expect(labels(['claude-opus-4-20250514', 'claude-opus-4-20250901'])).toEqual([
      'Opus 4 (2025-05-14)',
      'Opus 4 (2025-09-01)',
    ]);
  });

  it('adds a provider tag when the same model is listed through two providers', () => {
    const out = labelModels([
      { model: 'claude-opus-5-5', provider: 'provider-alpha', providerName: 'Provider Alpha' },
      { model: 'claude-opus-5-5', provider: 'provider-beta', providerName: 'Provider Beta' },
      { model: 'gpt-6.2-sol', provider: 'provider-beta', providerName: 'Provider Beta' },
    ]);
    expect(out.map((l) => l.label)).toEqual([
      'Opus 5.5 (Provider Alpha)',
      'Opus 5.5 (Provider Beta)',
      'GPT-6.2 Sol',
    ]);
    expect(out.map((l) => l.name)).toEqual(['Opus 5.5', 'Opus 5.5', 'GPT-6.2 Sol']);
  });

  it('falls back to the provider slug, the routing prefix, then the raw id', () => {
    expect(
      labelModels([
        { model: 'claude-opus-5-5', provider: 'provider-alpha' },
        { model: 'anthropic/claude-opus-5.5', provider: 'provider-beta' },
      ]).map((l) => l.label),
    ).toEqual(['Opus 5.5 (provider-alpha)', 'Opus 5.5 (provider-beta)']);

    expect(labels(['claude-opus-5-5', 'anthropic/claude-opus-5.5'])).toEqual([
      'Opus 5.5',
      'Opus 5.5 (anthropic)',
    ]);
    expect(labels(['minimax-m3', 'MiniMax-M3'])).toEqual([
      'MiniMax M3 (minimax-m3)',
      'MiniMax M3 (MiniMax-M3)',
    ]);
  });

  it('gives the same entry the same label when it is listed twice', () => {
    expect(labels(['gpt-6.2-sol', 'gpt-6.2-sol'])).toEqual(['GPT-6.2 Sol', 'GPT-6.2 Sol']);
  });

  it('never produces two equal labels for different entries', () => {
    const ids = [
      'claude-opus-5-5',
      'claude-opus-5-5[1m]',
      'anthropic/claude-opus-5.5',
      'openrouter/anthropic/claude-opus-5.5',
      'claude-haiku-4-5',
      'claude-haiku-4-5-20251001',
      'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      'eu.anthropic.claude-haiku-4-5-20251001-v1:0',
      'glm-5.3',
      'z-ai/glm-5.3',
      'z-ai/glm-5.3:US',
      'minimax-m3',
      'MiniMax-M3',
      'minimaxai/minimax-m3',
      'gemini-flash',
      'gemini-flash-latest',
      'big-pickle',
      'big_pickle',
    ];
    const out = labels(ids);
    expect(new Set(out).size).toBe(ids.length);
  });

  it('keys labels of one provider by raw id', () => {
    const map = labelModelIds(['claude-haiku-4-5', 'claude-haiku-4-5-20251001'], 'provider-alpha');
    expect(map.get('claude-haiku-4-5')?.tag).toBeNull();
    expect(map.get('claude-haiku-4-5-20251001')?.tag).toBe('2025-10-01');
  });
});

describe('modelMatchesSearch', () => {
  it('matches the readable name, the raw id and the lab', () => {
    const id = 'claude-fable-5-2';
    for (const query of ['fable 5.2', 'Fable', 'claude-fable-5-2', 'fable-5', 'anthropic', 'claude 5.2', '']) {
      expect([query, modelMatchesSearch(id, query)]).toEqual([query, true]);
    }
    for (const query of ['opus', 'gpt', 'fable 6']) {
      expect([query, modelMatchesSearch(id, query)]).toEqual([query, false]);
    }
  });

  it('finds a model by its lab even when the id carries no lab word', () => {
    expect(modelMatchesSearch('o4-mini', 'openai')).toBe(true);
    expect(modelMatchesSearch('nova-pro', 'amazon')).toBe(true);
    expect(modelMatchesSearch('big-pickle', 'openai')).toBe(false);
  });
});

describe('describeProvider', () => {
  it('maps provider slugs to the logo of the lab or service behind them', () => {
    const rows: Array<[string, string, string | null]> = [
      ['anthropic', 'claude', 'Anthropic'],
      ['claude-subscription', 'claude', 'Anthropic'],
      ['openai-api', 'openai', 'OpenAI'],
      ['openai-codex', 'openai', 'OpenAI'],
      ['gemini', 'gemini', 'Google'],
      ['google-ai-studio', 'gemini', 'Google'],
      ['antigravity', 'antigravity', 'Google Antigravity'],
      ['vertex', 'vertexai', 'Google Vertex AI'],
      ['xai-oauth', 'grok', 'xAI'],
      ['meta-ai', 'meta', 'Meta'],
      ['mistral', 'mistral', 'Mistral AI'],
      ['deepseek', 'deepseek', 'DeepSeek'],
      ['alibaba-coding-plan', 'qwen', 'Alibaba Qwen'],
      ['kimi-coding', 'kimi', 'Moonshot AI'],
      ['zai', 'zai', 'Z.ai'],
      ['cohere', 'cohere', 'Cohere'],
      ['bedrock', 'bedrock', 'Amazon Bedrock'],
      ['aws', 'aws', 'Amazon'],
      ['azure-foundry', 'azure', 'Microsoft Azure'],
      ['microsoft', 'microsoft', 'Microsoft'],
      ['nvidia', 'nvidia', 'NVIDIA'],
      ['perplexity', 'perplexity', 'Perplexity'],
      ['minimax-oauth', 'minimax', 'MiniMax'],
      ['xiaomi', 'xiaomimimo', 'Xiaomi'],
      ['tencent-tokenhub', 'tencent', 'Tencent'],
      ['stepfun', 'stepfun', 'StepFun'],
      ['upstage', 'upstage', 'Upstage'],
      ['openrouter', 'openrouter', 'OpenRouter'],
      ['opencode-zen', 'opencode', 'OpenCode'],
      ['huggingface', 'huggingface', 'Hugging Face'],
      ['ollama-cloud', 'ollama', 'Ollama'],
      ['lmstudio', 'lmstudio', 'LM Studio'],
      ['fireworks', 'fireworks', 'Fireworks AI'],
      ['novita', 'novita', 'Novita AI'],
      ['ai-gateway', 'vercel', 'Vercel'],
      ['kilocode', 'kilocode', 'Kilo Code'],
      ['deepinfra', 'deepinfra', 'DeepInfra'],
      ['nebius-token-factory', 'nebius', 'Nebius'],
      ['gmi', 'gmicloud', 'GMI Cloud'],
      ['arcee', 'arcee', 'Arcee AI'],
      ['nous', 'nousresearch', 'Nous Research'],
      ['groq', 'groq', 'Groq'],
      ['together', 'together', 'Together AI'],
      ['cerebras', 'cerebras', 'Cerebras'],
      ['copilot', 'githubcopilot', 'GitHub Copilot'],
      ['github-copilot', 'githubcopilot', 'GitHub Copilot'],
      ['commandcode', 'commandcode', 'Command Code'],
      ['commandcode-anthropic', 'commandcode', 'Command Code'],
    ];
    for (const [slug, icon, label] of rows) {
      const brand = describeProvider(slug);
      expect([slug, brand.icon, brand.iconLabel]).toEqual([slug, icon, label]);
    }
  });

  it('does not mistake a longer slug for a known one', () => {
    expect(describeProvider('openairlines').icon).toBe('generic');
    expect(describeProvider('metallic').icon).toBe('generic');
  });

  it('gives a provider without a rule the logo its models share, else the neutral icon', () => {
    expect(describeProvider('custom:local-endpoint', ['qwen3.8-27b'])).toEqual({
      icon: 'qwen',
      iconLabel: 'Alibaba Qwen',
    });
    expect(describeProvider('provider-alpha', ['claude-opus-5-5', 'claude-sonnet-5-5']).icon).toBe(
      'claude',
    );
    // One lab, two product logos: the group takes the lab's.
    expect(describeProvider('provider-alpha', ['gemini-4-neon', 'gemma-4-27b-it'])).toEqual({
      icon: 'google',
      iconLabel: 'Google',
    });
    expect(describeProvider('provider-alpha', ['gemini-4-neon', 'gemini-3.5-flash-lite']).icon).toBe(
      'gemini',
    );
    expect(describeProvider('provider-alpha', ['claude-opus-5-5', 'gpt-6.2-sol'])).toEqual({
      icon: 'generic',
      iconLabel: null,
    });
    expect(describeProvider('provider-alpha', ['claude-opus-5-5', 'big-pickle']).icon).toBe('generic');
    expect(describeProvider('provider-alpha').icon).toBe('generic');
  });
});

describe('a model id of any length', () => {
  it('is named without stalling', () => {
    for (const unit of ['[', '-', 'a:', '1', 'a1']) {
      const started = performance.now();
      describeModel(unit.repeat(200_000 / unit.length));
      expect(performance.now() - started, unit).toBeLessThan(500);
    }
  });
});
