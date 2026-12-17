import { describe, expect, it } from 'vitest';
import { formatCommandArgs, LOCAL_RUNTIME_PRESETS, parseCommandArgs } from './localEndpointHelpers';

describe('localEndpointHelpers', () => {
  it('defines loopback presets for common local runtimes', () => {
    expect(LOCAL_RUNTIME_PRESETS.map((p) => p.id)).toEqual(['ollama', 'lm-studio', 'llama-cpp', 'vllm']);
    for (const preset of LOCAL_RUNTIME_PRESETS) {
      expect(preset.apiUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    }
  });

  it('parses plain command-line arguments including quoted spaces and Windows paths', () => {
    expect(parseCommandArgs('')).toEqual([]);
    expect(parseCommandArgs('   ')).toEqual([]);
    expect(parseCommandArgs('--model "C:\\models\\my model.gguf" --port 8080')).toEqual([
      '--model',
      'C:\\models\\my model.gguf',
      '--port',
      '8080',
    ]);
    expect(parseCommandArgs("--flag 'single quoted value' literal;arg")).toEqual([
      '--flag',
      'single quoted value',
      'literal;arg',
    ]);
  });

  it('still accepts JSON arrays of strings for backward compatibility', () => {
    expect(parseCommandArgs('["model with spaces", "literal;argument"]')).toEqual([
      'model with spaces',
      'literal;argument',
    ]);
    expect(parseCommandArgs('[]')).toEqual([]);
  });

  it('rejects malformed JSON arrays and unclosed quotes', () => {
    expect(() => parseCommandArgs('[not json')).toThrow(/JSON array/);
    expect(() => parseCommandArgs('[1, 2]')).toThrow(/JSON array/);
    expect(() => parseCommandArgs('--model "unterminated')).toThrow(/Unclosed quote/);
    expect(() => parseCommandArgs("--model 'unterminated")).toThrow(/Unclosed quote/);
  });

  it('formats arguments cleanly and round-trips edge cases', () => {
    expect(formatCommandArgs([])).toBe('');
    expect(formatCommandArgs(['--port', '8080', 'C:\\models\\demo.gguf'])).toBe('--port 8080 C:\\models\\demo.gguf');
    expect(formatCommandArgs(['model with spaces', 'literal;argument'])).toBe('"model with spaces" literal;argument');

    const edgeCases = [
      [''],
      ['[bracketed]', 'plain'],
      ['has "quotes" inside', 'trailing slash \\'],
      ['C:\\Program Files\\Llama\\', 'a\\"b', "it's fine"],
    ];
    for (const args of edgeCases) {
      expect(parseCommandArgs(formatCommandArgs(args))).toEqual(args);
    }
  });
});
