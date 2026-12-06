# 错题本原生鸿蒙（HarmonyOS NEXT API 14+）构建与安装指南（v0.3.0）

本指南说明如何在本地 DevEco Studio 或 GitHub Actions 中构建并安装 `mistake-book` v0.3.0 的原生鸿蒙（HarmonyOS NEXT）HAP 安装包。

## 1. 环境要求

- **Node.js**：v20 或 v22+
- **DevEco Studio**：5.0.2 Release 及以上（内置 HarmonyOS NEXT API 14+ SDK 与 `hvigorw` / `ohpm`）
- **真机系统**：HarmonyOS 5.0.2（API 14）及以上，开启「开发者选项」与「USB 调试」

## 2. 本地构建与真机运行（推荐）

1. 在仓库根目录构建前端并同步离线包及 `package.json` 版本号到鸿蒙工程：

   ```bash
   npm ci
   npm run harmony:build
   ```

2. 打开 **DevEco Studio**，选择 `File -> Open`，打开仓库下的 `harmony/` 目录。
3. 使用数据线连接鸿蒙真机，打开 `File -> Project Structure -> Signing Configs`，勾选 **Automatically generate signature** 并登录华为开发者账号完成自动签名。
4. 点击右上角 **Run (`entry`)** 即可编译并安装到真机。

> 证书有效期说明（参考 [华为开发者中心 FAQ](https://developer.huawei.com/consumer/cn/doc/app/agc-help-releasefaq-0000001110342644)）：实名认证开发者的调试证书有效期为 **1 年**，未实名开发者为 **14 天**。

## 3. GitHub Actions 自动构建与 Release 附带发布

- `.github/workflows/build-harmony-hap.yml`（基于 [`ErBWs/setup-ohos@v2`](https://github.com/marketplace/actions/setup-harmonyos-next-cli-tools)）：未配置签名 Secrets 时自动产出未签名 HAP；配置 `OHOS_KEYSTORE_BASE64`、`OHOS_CERT_BASE64`、`OHOS_PROFILE_BASE64`、`OHOS_KEYSTORE_PASSWORD`、`OHOS_KEY_ALIAS`、`OHOS_KEY_PASSWORD` 后自动产出已签名 `MistakeBook-harmony-signed.hap`。
- `.github/workflows/attach-release-assets.yml`：已新增可选参数 `harmony_run_id`，发版时填入鸿蒙构建的 Run ID 即可自动将 `.hap` 一并附加到 GitHub Release 并写入 `SHA256SUMS.txt`。

拿到已签名 HAP 后，可通过 `hdc` 安装到真机：

```bash
hdc install -r MistakeBook-harmony-signed.hap
```

## 4. v0.3.0 已适配的鸿蒙原生能力

- **版本号自动联动**：`npm run harmony:sync` 自动将 `package.json` 版本号同步到 `harmony/AppScope/app.json5` 与 `harmony/entry/oh-package.json5`。
- **矢量 PDF 导出**：调用 API 14+ ArkWeb [`createPdf()`](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/web-createpdf) 支持 `a4` / `b5` / `thermal80` / `thermal58` 纸张规格，导出后唤起 [Share Kit](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/share-interface-description) 系统分享面板。
- **拍照 / 相册 / ZIP 备份导入**：通过 [`onShowFileSelector`](https://developer.huawei.com/consumer/cn/doc/harmonyos-references/arkts-basic-components-web-events) 分流到系统相机、图库与文档选择器，无需敏感存储权限。
- **WebDAV 同步与 v0.3.0 更新检查**：统一通过 [`@kit.NetworkKit`](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/http-request) 绕过 WebView CORS（`webdavAdapter.ts` 与 `selfSigningService.ts` 均已接入），API 14–22 自动启用 WebDAV 扩展方法安全降级。
- **线性马达触感、状态栏明暗与四层返回手势**：对接 `@kit.SensorServiceKit`、`@kit.ArkUI` `window` 与 `onBackPress()`。
