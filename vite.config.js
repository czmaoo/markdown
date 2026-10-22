import { defineConfig } from "vite"

// Tauri 开发时会固定访问 devUrl，端口不能漂移，所以锁死 5199。
export default defineConfig({
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 5199,
    strictPort: true
  },
  build: {
    // Tauri 的 WebView 都是新的（WKWebView / WebView2），不需要降级语法
    target: "esnext",
    sourcemap: false
  }
})
