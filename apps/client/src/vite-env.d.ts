/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** The API's origin, e.g. `https://api.example.com`. Empty: same origin (the Vite dev proxy). */
  readonly VITE_API_URL?: string;
  /** Overrides the MCP endpoint shown in the agent snippets. */
  readonly VITE_MCP_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
