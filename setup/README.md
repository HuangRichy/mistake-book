# MistakeBook Setup（错题本安装助手 · MIT 版）

专为 [HuangRichy/mistake-book](https://github.com/HuangRichy/mistake-book) 打造的 **Windows & macOS** 跨平台 iPhone 自签名安装助手，采用 **MIT 协议**，可直接放进 `HuangRichy/mistake-book` 主仓库的 `setup/` 目录，无需新建独立仓库、无 AGPL/GPL 协议冲突。

底层自签名引擎基于 MIT 协议的 [`isideload`](https://github.com/nab138/isideload)（也是 iLoader 的核心 Rust 库）与 [`idevice`](https://github.com/jkcoxson/idevice)，搭配 Tauri 2 + React 19。

## 如何放进你的 `mistake-book` 仓库

直接将压缩包解压到 `mistake-book` 仓库根目录即可，会自动落位到以下 3 处（不覆盖你现有任何文件）：

```text
mistake-book/
├── .github/workflows/build-setup-desktop.yml  # 双端自动构建 Windows .exe & macOS Universal .dmg
├── docs/iphone-setup-guide.zh-CN.md           # 面向数码小白的 iPhone 自签名安装指南
└── setup/                                     # Tauri 2 + Rust + React 桌面安装助手源码（MIT）
```

提交推送后，在 GitHub 仓库的 **Actions** 中手动运行 **Build MistakeBook Setup (Windows & macOS)**，或推送 `setup-v0.1.0` 标签，即可自动打包出：
- Windows x64 安装包（`*-setup.exe`）
- macOS 通用版镜像（`*_universal.dmg`，同时兼容 Apple Silicon 与 Intel）

## 本地开发调试

```bash
cd setup
npm install
npm run tauri dev
```
