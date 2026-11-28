<div align="center">

# 错题本 · Mistake Book

**本地优先的跨平台智能错题本 — 整页拍题识别 · 笔迹净化 · 教辅级双栏排版 · 多端云同步**

[![CI Web Build](https://github.com/HuangRichy/mistake-book/actions/workflows/ci-web.yml/badge.svg)](https://github.com/HuangRichy/mistake-book/actions/workflows/ci-web.yml)
[![Build iOS IPA](https://github.com/HuangRichy/mistake-book/actions/workflows/build-ios-ipa.yml/badge.svg)](https://github.com/HuangRichy/mistake-book/actions/workflows/build-ios-ipa.yml)
[![Build Android APK](https://github.com/HuangRichy/mistake-book/actions/workflows/build-android-apk.yml/badge.svg)](https://github.com/HuangRichy/mistake-book/actions/workflows/build-android-apk.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-18.3-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Capacitor](https://img.shields.io/badge/Capacitor-8-119EFF?logo=capacitor&logoColor=white)](https://capacitorjs.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

支持 **Web / iOS / Android** · 数据默认留存本地（IndexedDB），自带 **BYOK（自带 API Key）** 与 **WebDAV / Supabase** 同步能力

</div>

---

## 项目简介

**错题本（Mistake Book）** 是一款面向理科与全科学习场景的本地优先（Local-First）错题整理与打印工具。只需拍摄一整页试卷或练习册，即可通过视觉大模型（VLM）自动定位被标记的错题、剥离手写笔迹、识别公式与配图，并一键排版为类似印刷教辅的 **A4 / B5 双栏练习卷** 或 **热敏错题贴**。

应用基于 **React + TypeScript + Vite + Capacitor 8** 构建，数据完全归用户所有，不依赖任何专有后端服务；同时针对 iOS（原生液态玻璃底栏、无损矢量 PDF 导出）与 Android（Edge-to-Edge 安全区、系统返回键与原生打印）做了深度原生适配。

---

## 核心特性

### 1. 整页拍题与智能录错
- **精准定位标记错题**：支持整页试卷/作业拍照或多图并行上传（自动兼容 iPhone `HEIC` 格式），调用 VLM 仅提取被人工标记的印刷体原题，自动输出题干 Markdown + LaTeX 公式、学科、标签与配图归一化坐标（`BBox`）。
- **双渲染模式**：支持 `图文混排（Hybrid）`（文字公式可编辑 + 配图独立裁切）与 `纯切图（Crop Only）` 两种保存与打印形态。
- **图像净化与手动擦除**：内置 3 种像素净化模式（**原样** / **滤除红蓝批改笔迹** / **黑白去阴影增强**），并提供 **BBox 框选微调** 与 **手写涂抹擦除器**（细/中/粗三档画笔、矢量笔画逐笔撤销、一键重置原图）。

### 2. 错题库与来源文件夹
- **多维检索与归类**：支持按学科、自定义彩色**来源文件夹**（如某本教辅或某次月考）、标签与全文关键词快速筛选。
- **高效组卷工作流**：支持错题二次编辑、批量移动文件夹、一键勾选多题进入排版打印台。

### 3. 教辅级排版与多端矢量打印
- **多规格纸张适配**：内置 **A4（210mm）**、**B5（176mm）**、**80mm 热敏纸**、**58mm 热敏纸** 四种物理规格。
- **精细排版控制**：支持单栏/双栏显式分页排版、5 档字号（`Mini 7.5pt` 至 `Max 12.5pt`）、逐题或全局作答留白高度，以及**空白 / 点状书写线**样式。
- **数学公式高保真渲染**：基于 `KaTeX` 渲染公式，配合 DOMPurify 净化与导出前字体/图片解码校验，避免长公式溢出与字体回退。
- **原生 PDF 与打印**：
  - **iOS**：通过自研 Capacitor 8 Swift 插件 `native-ios-kit` 导出**无损多页矢量 PDF** 并调起系统分享/打印。
  - **Android**：对接 `@capgo/capacitor-printer` 调起系统打印服务。
  - **Web**：直接调用浏览器打印排版视图。

### 4. AI 错题详解
- **灵活的模型路由**：支持直接复用录错 VLM，或独立配置专用大语言模型（如 DeepSeek-R1 等推理模型，纯文本模型可关闭附带原图以节省 Token）。
- **三种解析排版位置**：打印时可自由选择 **隐藏解析**、**紧跟题后（行内）** 或 **统一汇总至卷尾**。

### 5. 本地优先、云端同步与离线备份
- **本地持久化**：基于 `Dexie 4`（IndexedDB）存储题目、文件夹与图片二进制大对象，支持浏览器持久化存储申请与孤儿图片垃圾回收（GC）。
- **跨端双向同步**：支持 **WebDAV** 与 **Supabase** 两种同步后端，基于单调递增时间戳的 **LWW（Last-Write-Wins）** 合并与软删除墓碑机制，安全合并多端改动。
- **完整 ZIP 备份**：一键导出/导入包含题库清单与全部原图/插图的 `.zip` 离线备份包（移动端自动通过系统分享菜单导出）。

### 6. 原生质感与多端适配
- **Liquid Glass 视觉系统**：支持浅色 / 深色 / 跟随系统主题，以及 `Clear` / `Regular` 两种液态玻璃质感，自动响应系统的“降低透明度”与“增强对比度”无障碍设置。
- **深度原生体验**：iOS 端提供自研原生 Liquid Glass 底部标签栏与触觉反馈（Haptics）；Android 端完整支持 Edge-to-Edge 安全区避让与多层弹窗返回键拦截。

<!-- 后续上传截图到 docs/screenshots/ 后取消下方注释即可展示界面预览
---

## 界面预览

| 拍题录错 & 擦笔迹 | 错题本 & 文件夹 | 双栏排版 & 打印预览 | 设置与云同步 |
| :---: | :---: | :---: | :---: |
| ![拍题录错](docs/screenshots/capture.png) | ![错题本](docs/screenshots/library.png) | ![打印预览](docs/screenshots/print.png) | ![设置](docs/screenshots/settings.png) |
-->

---

## 技术栈与目录结构

| 层次 | 关键技术 |
| :--- | :--- |
| **前端框架** | React 18 · TypeScript 5.7 · Vite 6 · Tailwind CSS 3 |
| **公式与富文本** | KaTeX · Marked · DOMPurify |
| **本地存储与打包** | Dexie 4 (IndexedDB) · JSZip · heic-to |
| **跨平台原生容器** | Capacitor 8 (`@capacitor/ios`, `@capacitor/android`, `filesystem`, `share`, `haptics`, `@capgo/capacitor-printer`) |
| **自研 iOS 插件** | `plugins/native-ios-kit`（Swift Package Manager，原生 Liquid Glass Tab Bar 与矢量 PDF 导出） |
| **云同步** | WebDAV（原生请求绕过 CORS）· Supabase (`@supabase/supabase-js`) |
| **CI/CD** | GitHub Actions（Web 校验 / iOS 未签名 `.ipa` / Android `.apk` 自动构建） |

```text
mistake-book/
├── .github/workflows/
│   ├── ci-web.yml                  # Push / PR 自动类型检查与 Web 构建验证
│   ├── build-ios-ipa.yml           # macOS 云端编译未签名 iOS .ipa
│   └── build-android-apk.yml       # Ubuntu 云端编译 Android .apk
├── plugins/
│   └── native-ios-kit/             # Capacitor 8 本地 Swift 插件（原生底栏 & 矢量 PDF）
├── src/
│   ├── components/                 # 通用液态玻璃组件（LiquidSegmented 等）
│   ├── db/                         # Dexie v2 数据库模型、文件夹 CRUD 与存储 GC
│   ├── features/
│   │   ├── capture/                # 拍题、VLM 识别、BBox 微调与涂抹擦除器
│   │   ├── library/                # 错题列表、筛选检索、编辑与文件夹管理
│   │   ├── print/                  # 纸张规格、双栏分页排版、AI 详解与多端打印适配
│   │   └── settings/               # 主题质感、模型配置、云同步与离线备份
│   ├── services/sync/              # LWW 同步引擎、WebDAV / Supabase 适配器与 ZIP 备份
│   ├── styles/                     # Liquid Glass 样式系统
│   ├── types/                      # 全局 TypeScript 数据结构定义
│   └── utils/                      # 图像净化、Markdown/KaTeX 渲染、Blob 池与原生桥接
├── capacitor.config.ts
└── package.json
```

---

## 快速开始

### 环境要求
- Node.js `>= 22`
- npm `>= 10`

### 1. Web 端本地运行

```bash
git clone https://github.com/HuangRichy/mistake-book.git
cd mistake-book
npm install
npm run dev
```

生产构建与类型检查：

```bash
npm run build
npm run preview
```

### 2. 获取 iOS / Android 安装包（GitHub Actions 云端构建）

本仓库内置了完整的自动化构建工作流，无需本地配置 Xcode 或 Android Studio 即可在 GitHub 云端产出安装包：

- **直接下载**：前往 [Releases](https://github.com/HuangRichy/mistake-book/releases) 下载最新预编译的 `.ipa` 或 `.apk`。
- **手动触发**：进入仓库的 **Actions** 页面，分别选择 **Build iOS Unsigned IPA** 或 **Build Android APK**，点击 **Run workflow**，构建完成后在产物（Artifacts）中下载。
- **发版触发**：推送 `v*` 格式的 Git Tag（如 `v0.1.1`）时会自动触发双端构建。
- **局域网热调试（可选）**：手动触发工作流时可填入 `server_url`（或本地构建时设置环境变量 `CAP_SERVER_URL`），让移动端容器挂载局域网开发服务；留空则打包内置本地静态资源。

> **iOS 安装说明**：工作流产出的是未签名 `.ipa`，可通过 AltStore、SideStore、Sideloadly 或 iLoader 等工具自签安装到 iPhone。

---

## 应用内配置说明

首次打开应用后，前往 **「设置」** 页面按需完成以下配置（所有密钥仅保存在本机 `IndexedDB`，不会上传至任何第三方中转服务器）：

1. **视觉识别模型（VLM）**：支持 **OpenAI 兼容接口**（如阿里云百炼 Qwen-VL、OpenAI GPT-4o 等）与 **Google Gemini** 接口，支持一键连通性测试。
2. **AI 错题详解模型（可选）**：默认复用 VLM，也可切换为自定义模型（如 DeepSeek-R1 等推理模型，并按需关闭「附带原图」）。
3. **云端同步（可选）**：
   - **WebDAV**：填写服务器地址、账号、应用密码与远端目录即可（原生端通过 `CapacitorHttp` 绕过浏览器 CORS 限制）。
   - **Supabase**：填写项目 `URL`、`Anon Key` 与目标 Storage `Bucket`。
4. **离线备份**：无需任何云服务也可随时导出/导入完整 `.zip` 备份包。

---

## Roadmap

- [x] 整页拍题 VLM 识别、BBox 微调与多图并行录错
- [x] 红蓝笔迹滤除、黑白增强与矢量撤销手动擦除器
- [x] 来源文件夹、学科筛选与批量管理
- [x] A4 / B5 / 80mm / 58mm 教辅级排版与 iOS 原生矢量 PDF 导出
- [x] WebDAV / Supabase LWW 双向同步与 ZIP 离线备份
- [x] Android 原生容器与 APK 自动构建支持
- [x] 发布首个带预编译 `.ipa` / `.apk` 附件的 GitHub Release（`v0.1.0`）
- [ ] 补充真机暗色/浅色界面截图与打印成品实拍图
- [ ] 探索更多移动端平台与复习遗忘曲线提醒

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
