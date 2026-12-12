/// <reference types="vite/client" />

// katex mhchem 扩展无内置类型声明，补充模块声明以通过严格 TypeScript 检查
declare module 'katex/contrib/mhchem';

declare const __APP_VERSION__: string;
