/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Optional public HTTPS backend URL embedded at build time (never put API keys in VITE_* vars). */
  readonly VITE_DEFAULT_BACKEND_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
