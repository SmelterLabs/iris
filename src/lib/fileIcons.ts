/** The icon drawn in front of a file's name (`theme/file-icons.css`), picked by the name alone. */
import { artifactExtension } from './artifacts';
import { mediaBasename } from './inlineMedia';

/** Extensions and whole file names, lower case, by the icon they get. */
const NAMES_BY_ICON: Record<string, string> = {
  markdown: 'md markdown',
  html: 'html htm',
  svg: 'svg',
  image: 'png jpg jpeg webp gif bmp avif ico',
  pdf: 'pdf',
  typescript: 'ts mts cts',
  'typescript-react': 'tsx',
  javascript: 'js mjs cjs',
  'javascript-react': 'jsx',
  json: 'json jsonc jsonl',
  rust: 'rs',
  python: 'py',
  go: 'go',
  css: 'css',
  sass: 'scss',
  database: 'sql',
  bash: 'sh bash zsh',
  powershell: 'ps1 psm1',
  yaml: 'yaml yml',
  toml: 'toml',
  config: 'ini cfg conf',
  xml: 'xml',
  svelte: 'svelte',
  vue: 'vue',
  diff: 'diff patch',
  c: 'c',
  'c-header': 'h',
  cpp: 'cpp cc',
  'cpp-header': 'hpp',
  java: 'java',
  kotlin: 'kt',
  csharp: 'cs',
  ruby: 'rb',
  php: 'php',
  swift: 'swift',
  lua: 'lua',
  text: 'txt',
  log: 'log',
  csv: 'csv tsv',
  lock: 'lock',
  'ms-word': 'doc docx',
  'ms-powerpoint': 'ppt pptx',
  docker: 'dockerfile .dockerignore',
  makefile: 'makefile',
  license: 'license',
  git: '.gitignore .gitattributes',
  editorconfig: '.editorconfig',
  'ms-excel': 'xls xlsx',
};

const ICONS = new Map(
  Object.entries(NAMES_BY_ICON).flatMap(([icon, names]) => names.split(' ').map((name): [string, string] => [name, icon])),
);

export function fileIcon(path: string): string {
  return ICONS.get(mediaBasename(path).toLowerCase()) ?? ICONS.get(artifactExtension(path)) ?? 'file';
}
