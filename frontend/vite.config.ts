// 职责: 配置 Vite 8 开发服务器（127.0.0.1:5174）、Tailwind CSS 4 插件及 /admin、/v1、/health 同源代理。
// 关联文件:
//   frontend/package.json
//   frontend/tsconfig.json
//   frontend/index.html
// 注意事项:
//   proxy 必须保持 changeOrigin: false，以确保 Rust 后端校验浏览器 Origin 与 Host 一致。

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const BACKEND_TARGET = 'http://127.0.0.1:8091';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': decodeURIComponent(new URL('./src', import.meta.url).pathname),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
    proxy: {
      '/admin': {
        target: BACKEND_TARGET,
        changeOrigin: false,
      },
      '/v1': {
        target: BACKEND_TARGET,
        changeOrigin: false,
      },
      '/health': {
        target: BACKEND_TARGET,
        changeOrigin: false,
      },
    },
  },
});
