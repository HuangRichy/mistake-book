# 错题本 · Mistake Book

拍一整页试卷或练习册，自动提取圈出来的错题、擦掉手写笔迹，排版成双栏 A4 / B5 练习卷或热敏错题贴。

支持 **iOS / Android / Web / HarmonyOS NEXT**。题库数据默认保存在本机，无需自建业务后端；启用云端模型识别时，待识别图片会直接发往你配置的模型服务商；云同步默认关闭且完全可选。

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![GitHub Releases](https://img.shields.io/github/v/release/HuangRichy/mistake-book?label=Release)](https://github.com/HuangRichy/mistake-book/releases)
[![CI Web Build](https://github.com/HuangRichy/mistake-book/actions/workflows/ci-web.yml/badge.svg)](https://github.com/HuangRichy/mistake-book/actions/workflows/ci-web.yml)

---

## 下载与安装

### iPhone（推荐：用电脑安装助手一键装）

免费 Apple ID 就能装，不需要付费开发者账号：

1. 前往 [Releases](https://github.com/HuangRichy/mistake-book/releases) 下载对应电脑的 **错题本安装助手（MistakeBook Setup）**：
   - **macOS**：`MistakeBook-Setup-*-macOS-universal.dmg`（Apple Silicon / Intel 通用）
   - **Windows**：`MistakeBook-Setup-*-Windows-x64-setup.exe`（Windows 需先在微软商店装好苹果官方的「Apple 设备」或 iTunes）
2. 数据线连接 iPhone，打开安装助手：点 **配对并信任此电脑** → 登录免费 Apple ID → 点 **一键签名并安装**（安装完成后会自动向手机沙盒写入本机续签凭证 Pairing File）。
3. 首次打开 App 前，在 iPhone 上依次进入 **设置 → 通用 → VPN 与设备管理**，信任你的 Apple ID 开发者证书即可。

> **免连线端内续签与更新（纯 MIT 栈）**：首次安装完成后，后续无需再插电脑——在 iPhone 端开启 `10.7.0.1` 本机回环通道（如 LocalDevVPN / Karing）并在 App 内 **设置 → 安装签名与更新** 登录 Apple ID，即可享受 **到期前 3 天自动准备续签**、**一键校验官方 SHA-256 更新**，以及从 iPhone「文件」选择本地 `.ipa` 离线更新或安装其他应用（本地错题数据完整保留）。  
> 详细图文避坑步骤看这里：[iPhone 自签名安装与端内续签指南（小白版）](./docs/iphone-setup-guide.zh-CN.md)

如果你已经在用 AltStore / SideStore / Sideloadly / iLoader，也可以直接下载 Release 里的 `MistakeBook-unsigned.ipa` 自己签。

### Android

前往 [Releases](https://github.com/HuangRichy/mistake-book/releases) 下载最新的 `.apk` 直接安装。

### Web 端本地运行

需要 Node.js 22+：

```bash
git clone https://github.com/HuangRichy/mistake-book.git
cd mistake-book
npm install
npm run dev
```

---

## 首次使用配置

打开 App 后进入 **「设置」**，只配第 1 项就能开始拍题：

1. **视觉模型（必填）**：填你的模型 API 地址、Key 和模型名，支持 OpenAI 兼容接口（阿里云百炼 Qwen-VL等）和 Gemini，点「测试连接」通过即可。
2. **AI 错题详解（可选）**：默认复用上面的视觉模型，也可以单独配推理模型（如 ChatGPT 6.3 Astra，DeepSeek-v4.1 Flash 1214），打印时可选择隐藏、紧跟题后或汇总在卷尾。
3. **云同步与备份（可选）**：支持 WebDAV（坚果云等）和 Supabase 跨设备同步，也支持随时导出/导入完整 `.zip` 离线备份。

---

## 能做什么

- **拍题与去笔迹**：整页拍照或多图批量导入（兼容 iPhone HEIC），自动框选画了标记的题目；支持红蓝笔迹过滤、黑白去阴影、手动微调选框和手指涂抹擦除。
- **整理与筛选**：按学科、自定义来源文件夹、标签和关键词检索，勾选题目直接组卷。
- **打印排版**：内置 A4 / B5（单双栏）、80mm / 58mm 热敏纸，5 档字号、可调作答留白与点状书写线、KaTeX 公式渲染；iOS 端支持原生矢量 PDF 导出。
- **iPhone 端内自签续签与本地 IPA 安装**：基于 MIT Rust 签名核心（`isideload` + `idevice`），支持到期前 3 天自动准备续签、官方 SHA-256 强校验一键更新，以及从系统「文件」选择本地 `.ipa` 更新本应用或签名安装其他应用（支持移除扩展省 App ID、缓存原包一键续签）。
- **本地优先**：所有题目与图片存在本机 IndexedDB，支持高级设置里的识图思考控制与脱敏诊断日志导出。

---

## 仓库目录

```text
mistake-book/
├── src/                        # 主应用前端（React + TypeScript + Vite + Dexie，Apple HIG 风格）
├── rust/ios-signer/            # 纯 MIT iOS 端内自签与 10.7.0.1 回环安装核心（编译为 XCFramework）
├── plugins/native-ios-kit/     # iOS 原生插件（液态玻璃导航/弹窗、矢量 PDF 导出与 SelfSigner 桥接）
├── setup/                      # 错题本桌面安装助手（Tauri 2 + Rust + isideload）
├── docs/                       # 安装与端内续签指南文档
└── .github/workflows/          # Web 校验 / iOS IPA / Android APK / 桌面安装助手自动构建
```

---

## 自行打包与发版

- **本地构建主应用**：`npm run build`
- **云端构建移动端**：在仓库 Actions 手动运行 `Build iOS Unsigned IPA` / `Build Android APK`，或推送 `v*` 标签自动触发（自动同步 `package.json` 版本号与构建号）。
- **云端构建桌面安装助手**：在 Actions 手动运行 `Build MistakeBook Setup (Windows & macOS)`，或推送 `setup-v*.*.*` 标签自动打包 `.dmg` 与 `.exe` 并发布到 Release。

---

## 开源协议

基于 [MIT License](./LICENSE) 开源（桌面安装助手 `setup/` 与端侧签名库 `rust/ios-signer/` 均采用纯 MIT 协议）。
