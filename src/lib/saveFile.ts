/**
 * Save text the interface shows as a file of the user's choosing.
 *
 * In the desktop app the system's save dialog is opened by Rust (`save_text_file`), which
 * also writes the file: the webview suggests a name and never learns the folder. In the
 * browser client the text is handed to the browser as a download.
 */
import { invokeCommand, isTauriRuntime } from './transport';

/** File extension for the language named on a code block. */
const EXTENSIONS: Record<string, string> = {
  bash: 'sh',
  c: 'c',
  'c++': 'cpp',
  cpp: 'cpp',
  cs: 'cs',
  csharp: 'cs',
  css: 'css',
  csv: 'csv',
  diff: 'diff',
  dockerfile: 'dockerfile',
  go: 'go',
  golang: 'go',
  graphql: 'graphql',
  html: 'html',
  ini: 'ini',
  java: 'java',
  javascript: 'js',
  js: 'js',
  json: 'json',
  jsx: 'jsx',
  kotlin: 'kt',
  kt: 'kt',
  less: 'less',
  lua: 'lua',
  markdown: 'md',
  md: 'md',
  patch: 'patch',
  php: 'php',
  powershell: 'ps1',
  ps1: 'ps1',
  py: 'py',
  python: 'py',
  r: 'r',
  rb: 'rb',
  rs: 'rs',
  ruby: 'rb',
  rust: 'rs',
  scss: 'scss',
  sh: 'sh',
  shell: 'sh',
  sql: 'sql',
  svelte: 'svelte',
  swift: 'swift',
  toml: 'toml',
  ts: 'ts',
  tsx: 'tsx',
  typescript: 'ts',
  vue: 'vue',
  xml: 'xml',
  yaml: 'yaml',
  yml: 'yml',
  zsh: 'sh',
};

/** The name suggested for a code block saved as a file: `snippet.ts`, or `snippet.txt`. */
export function codeFileName(language: string | null | undefined): string {
  const key = (language ?? '').trim().toLowerCase();
  return `snippet.${EXTENSIONS[key] ?? 'txt'}`;
}

/** Whether text can be saved as a file here at all. */
export function canSaveFiles(): boolean {
  return isTauriRuntime() || (typeof document !== 'undefined' && typeof URL.createObjectURL === 'function');
}

/**
 * Start a download of an address: a blob of this page, or a file the backend offers.
 *
 * In the desktop app such a file is on another origin than the interface. A link there ignores
 * `download`, and an answer that is not a download would replace the whole interface, so a
 * hidden frame takes it. `downloads.ts` then reports it like any other download.
 */
export function startDownload(url: string, name: string): void {
  if (isTauriRuntime()) {
    let frame = document.querySelector<HTMLIFrameElement>('iframe[data-iris-download]');
    if (!frame) {
      frame = document.createElement('iframe');
      frame.hidden = true;
      frame.dataset.irisDownload = '';
      frame.setAttribute('sandbox', 'allow-downloads');
      document.body.appendChild(frame);
    }
    frame.src = url;
    return;
  }
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.rel = 'noopener';
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/**
 * Save `text` under a name the user confirms. Resolves to the name it was saved under, or
 * null when the save dialog was cancelled.
 */
export async function saveTextAsFile(suggestedName: string, text: string): Promise<string | null> {
  if (isTauriRuntime()) {
    return invokeCommand<string | null>('save_text_file', { suggestedName, contents: text });
  }
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  try {
    startDownload(url, suggestedName);
  } finally {
    // The browser has taken the download by the time the next task runs.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  return suggestedName;
}
