/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** 관제 서버 호스트 (기본: 대시보드를 연 호스트) */
  readonly VITE_SERVER_HOST?: string;
  readonly VITE_WS_PORT?: string;
  readonly VITE_API_PORT?: string;
}
