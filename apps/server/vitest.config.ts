import { defineConfig } from 'vitest/config';

// PDF 相关用例会启动 Chromium，并行运行测试文件时给足超时避免偶发误报。
export default defineConfig({
  test: {
    testTimeout: 20000,
    hookTimeout: 20000,
    // 本地单测通过 X-Forwarded-For 区分不同客户端 IP，显式声明信任代理；生产默认不信任。
    env: { QW_TRUST_PROXY: '1' },
  },
});
