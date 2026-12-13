# Product, lab and provider logos

The SVG files in this folder are unmodified copies from
[Lobe Icons](https://github.com/lobehub/lobe-icons), npm package
`@lobehub/icons-static-svg` version 1.107.0, published under the MIT licence
(see `LICENSE` in this folder, copyright LobeHub). Each file was checked to exist in that
package under the same name.

The logos are trademarks of their respective owners. Iris uses them only to identify which
product or lab a model belongs to, or which provider serves it.

## Colour

Every logo is drawn in its official colours on a 24 by 24 view box, in the same square box
and with no backing shape, so the set reads as one family.

A mark whose official form is black, with a white variant for dark backgrounds, is bundled as
the package's plain file. It draws with `currentColor`, so Iris shows the black mark on a
light theme and the white one on a dark theme. These are marked *ink* below. The same holds
for the dark lettering inside a few colour logos. No logo paints a fixed black or white.

For the *ink* files the package has no colour variant. When one appears there, replace the
file and remove the logo from `INK_ICONS` in `src/lib/labIcons.test.ts`.

## Files

| File | Logo | Used for | Drawn in |
|---|---|---|---|
| `claude-color.svg` | Claude | Claude models and Anthropic providers | colour |
| `openai.svg` | OpenAI | GPT, ChatGPT, Codex and o-series models; OpenAI providers | ink |
| `gemini-color.svg` | Gemini | Gemini models; Gemini and Google providers | colour |
| `antigravity-color.svg` | Google Antigravity | Antigravity providers | colour |
| `gemma-color.svg` | Gemma | Gemma models | colour |
| `google-color.svg` | Google | other Google models | colour |
| `grok.svg` | Grok | Grok models and xAI providers | ink |
| `meta-color.svg` | Meta | Llama and other Meta models | colour |
| `mistral-color.svg` | Mistral AI | Mistral models | colour |
| `deepseek-color.svg` | DeepSeek | DeepSeek models | colour |
| `qwen-color.svg` | Qwen | Qwen and QwQ models; Alibaba providers | colour |
| `kimi-color.svg` | Kimi | Kimi models; Kimi and Moonshot providers | colour, letter in ink |
| `moonshot.svg` | Moonshot AI | other Moonshot models | ink |
| `zai.svg` | Z.ai | GLM models; Z.ai and Zhipu providers | ink |
| `cohere-color.svg` | Cohere | Command and Aya models | colour |
| `nova-color.svg` | Amazon Nova | Nova models | colour |
| `aws-color.svg` | AWS | other Amazon models; AWS providers | colour, lettering in ink |
| `microsoft-color.svg` | Microsoft | Phi models; Microsoft providers | colour |
| `nvidia-color.svg` | NVIDIA | Nemotron models; NVIDIA providers | colour |
| `perplexity-color.svg` | Perplexity | Sonar models | colour |
| `minimax-color.svg` | MiniMax | MiniMax models | colour |
| `xiaomimimo.svg` | Xiaomi MiMo | MiMo models | ink |
| `hunyuan-color.svg` | Tencent Hunyuan | Hunyuan models | colour |
| `tencent-color.svg` | Tencent | other Tencent models; Tencent providers | colour |
| `stepfun-color.svg` | StepFun | Step models | colour |
| `upstage-color.svg` | Upstage | Solar models | colour |
| `sakana-color.svg` | Sakana AI | Fugu models | colour |
| `nousresearch.svg` | Nous Research | Hermes models; Nous providers | ink |
| `bedrock-color.svg` | Amazon Bedrock | provider | colour |
| `azure-color.svg` | Microsoft Azure | provider | colour |
| `vertexai-color.svg` | Google Vertex AI | provider | colour |
| `openrouter.svg` | OpenRouter | provider | ink |
| `opencode.svg` | OpenCode | provider | ink |
| `huggingface-color.svg` | Hugging Face | provider | colour |
| `ollama.svg` | Ollama | provider | ink |
| `lmstudio.svg` | LM Studio | provider | ink |
| `fireworks-color.svg` | Fireworks AI | provider | colour |
| `novita-color.svg` | Novita AI | provider | colour |
| `vercel.svg` | Vercel | provider | ink |
| `kilocode.svg` | Kilo Code | provider | ink |
| `deepinfra-color.svg` | DeepInfra | provider | colour |
| `nebius.svg` | Nebius | provider | ink |
| `gmicloud.svg` | GMI Cloud | provider | ink |
| `arcee-color.svg` | Arcee AI | provider | colour |
| `groq.svg` | Groq | provider | ink |
| `together-color.svg` | Together AI | provider | colour |
| `cerebras-color.svg` | Cerebras | provider | colour, lettering in ink |
| `githubcopilot.svg` | GitHub Copilot | provider | ink |
| `commandcode.svg` | Command Code | provider | ink |

Which model or provider gets which logo is decided in `src/lib/modelDisplay.ts`
(`MODEL_ICONS` for models, `PROVIDERS` for provider groups), not here.

## Adding a logo

1. Copy `<name>-color.svg` from the same package into this folder, unchanged. Take the
   plain `<name>.svg` only when the brand's official mark is black or white and the package
   has no colour file; then also add it to `INK_ICONS` in `src/lib/labIcons.test.ts`.
2. Import it in `src/lib/labIcons.ts` and add it to `ICON_SOURCES`.
3. Point a family or lab at it in `MODEL_ICONS`, or a provider in `PROVIDERS`, in
   `src/lib/modelDisplay.ts`, and add a row to the tables in `modelDisplay.test.ts`.
4. Add a row to the table above.
5. Look at it on both themes: `pnpm run dev`, then open `/dev-checks/model-logos.html`.

`src/lib/labIcons.test.ts` fails when a file here is not imported, is not listed above, has
another view box, references anything outside itself, or paints a fixed black or white.
