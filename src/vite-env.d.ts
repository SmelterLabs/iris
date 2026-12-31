/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_IRIS_FORCE_PREVIEW?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

