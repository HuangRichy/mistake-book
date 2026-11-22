import type { CapacitorConfig } from '@capacitor/cli';

// 开发期可选挂载线上或局域网调试地址；生产构建未设置该环境变量时，默认加载本地 dist 产物
const capServerUrl = process.env.CAP_SERVER_URL?.trim();

const config: CapacitorConfig = {
  appId: 'com.local.mistakebook',
  appName: '错题本',
  webDir: 'dist',
  plugins: {
    CapacitorHttp: {
      // 必须保持 false：禁止全局劫持 fetch，避免影响 VLM 大图请求和 Supabase 二进制上传；
      // 仅在 webdavAdapter.ts 内部显式调用 CapacitorHttp.request 绕过 WebDAV CORS 限制
      enabled: false,
    },
  },
  ...(capServerUrl
    ? {
        server: {
          url: capServerUrl,
          cleartext: capServerUrl.startsWith('http://'),
        },
      }
    : {}),
};

export default config;
