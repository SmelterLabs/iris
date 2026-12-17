export interface LocalRuntimePreset {
  id: string;
  label: string;
  name: string;
  apiUrl: string;
}

export const LOCAL_RUNTIME_PRESETS: readonly LocalRuntimePreset[] = [
  { id: 'ollama', label: 'Ollama', name: 'Ollama', apiUrl: 'http://127.0.0.1:11434/v1' },
  { id: 'lm-studio', label: 'LM Studio', name: 'LM Studio', apiUrl: 'http://127.0.0.1:1234/v1' },
  { id: 'llama-cpp', label: 'llama.cpp', name: 'llama.cpp', apiUrl: 'http://127.0.0.1:8080/v1' },
  { id: 'vllm', label: 'vLLM', name: 'vLLM', apiUrl: 'http://127.0.0.1:8000/v1' },
];

/**
 * Parse command-line arguments from either a plain shell-style string
 * (e.g. `--model "C:\models\my model.gguf" --port 8080`) or a JSON array of strings.
 */
export function parseCommandArgs(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('Arguments starting with "[" must be a valid JSON array of strings, or wrapped in quotes.');
    }
    if (!Array.isArray(parsed) || !parsed.every((arg) => typeof arg === 'string')) {
      throw new Error('Arguments must be a JSON array of strings.');
    }
    return parsed;
  }

  const args: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote === null) {
      if (/\s/.test(ch)) {
        if (inToken) {
          args.push(current);
          current = '';
          inToken = false;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        inToken = true;
      } else {
        current += ch;
        inToken = true;
      }
    } else if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
    } else {
      if (ch === '\\') {
        let slashes = 1;
        while (i + slashes < raw.length && raw[i + slashes] === '\\') slashes += 1;
        if (raw[i + slashes] === '"') {
          current += '\\'.repeat(Math.floor(slashes / 2));
          if (slashes % 2 === 1) {
            current += '"';
            i += slashes;
          } else {
            i += slashes - 1;
          }
        } else {
          current += '\\'.repeat(slashes);
          i += slashes - 1;
        }
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
    }
  }

  if (quote !== null) {
    throw new Error('Unclosed quote in arguments.');
  }
  if (inToken) {
    args.push(current);
  }
  return args;
}

/**
 * Format an argument array into a readable command-line string that round-trips
 * cleanly through `parseCommandArgs`.
 */
export function formatCommandArgs(args: readonly string[]): string {
  return args
    .map((arg) => {
      if (arg.length === 0) return '""';
      if (!/[\s"']/.test(arg) && !arg.startsWith('[')) return arg;
      const escaped = arg
        .replace(/(\\+)(")/g, (_, slashes: string) => slashes + slashes + '\\"')
        .replace(/(^|[^\\])"/g, '$1\\"')
        .replace(/(\\+)$/g, '$1$1');
      return `"${escaped}"`;
    })
    .join(' ');
}
