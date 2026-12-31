/// <reference types="vite/client" />
import type { LibreraApi } from '../../electron/preload';

declare global {
  interface Window {
    libreraApi: LibreraApi;
  }
}

export {};
