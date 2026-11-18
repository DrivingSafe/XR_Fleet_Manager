import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { defineConfig } from 'vite';

// 프로토콜 타입은 control-server 의 단일 정의를 그대로 사용한다 (복제 금지).
const protocol = path.resolve(__dirname, '../control-server/src/types/protocol.ts');

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@protocol': protocol } },
  server: { port: 5173, fs: { allow: ['..'] } },
});
