# 第三方许可声明（Third-Party Notices）

本文件归档 wa-pi 运行时产物（kernel / sidecar / 桌面安装包）中携带的第三方软件及其许可证。

wa-pi 遵循各依赖自身的开源许可证。所有直接运行时依赖均为宽松许可证（MIT / Apache-2.0 / ISC），无 copyleft 传染性依赖。

---

## 直接运行时依赖（kernel）

| 包 | 版本 | 许可证 | 版权 / 作者 |
| ---- | ------ | -------- | ------------- |
| @earendil-works/pi-ai | ~1.6.1 | MIT | Mario Zechner |
| @earendil-works/pi-coding-agent | ~1.6.1 | MIT | Mario Zechner |
| @earendil-works/pi-tui | 1.6.1 | MIT | Mario Zechner |
| @huggingface/transformers | 4.3.0 | Apache-2.0 | Hugging Face |
| @mozilla/readability | ^0.6.0 | Apache-2.0 | Mozilla (readability) |
| @napi-rs/keyring | ^1.3.0 | MIT | Brooooooklyn (keyring-node) |
| @noble/hashes | ^2.3.0 | MIT | Paul Miller |
| @sqliteai/sqlite-vector | ^1.1.2 | Apache-2.0 | Gioele Cantoni (SQLite Cloud) |
| @wecom/aibot-node-sdk | ^1.0.7 | MIT | 未声明 |
| cos-nodejs-sdk-v5 | ^3.0.0 | ISC | carsonxu (Tencent Cloud) |
| fflate | ^0.8.3 | MIT | Arjun Barrett (101arrowz) |
| linkedom | ^0.18.13 | ISC | Andrea Giammarchi |
| turndown | ^7.2.4 | MIT | Dom Christie |
| typebox | ^1.3.11 | MIT | Copyright (c) 2017-2026 Haydn Paterson |

## pi-knowledge

- 版本：0.13.0
- 许可：MIT
- 版权：Copyright (c) pi-knowledge contributors（上游 LICENSE 未署名，MIT）
- 用途：`packages/kernel/src/knowledge/search/` 下 contracts/query/tuning/ranking/diversity/fusion/bm25/modes/adaptive/snippet/reranker-config/reranker-logits 为逐字或近逐字移植（详见各文件头注释）
- 来源：https://www.npmjs.com/package/pi-knowledge

## 运行时传递依赖中的非 MIT 宽松许可

- **BlueOak-1.0.0**：glob、minimatch、path-scurry、yallist、lru-cache 等（经 @earendil-works/pi-coding-agent 链引入）。BlueOak 为宽松许可证，非 copyleft。
- **BSD-2-Clause**：@mixmark-io/domino 2.2.0（turndown 依赖，随 web-access 扩展 bundle 内联分发）。BSD-2-Clause 为宽松许可证，非 copyleft。

## Cua Driver 安装脚本（随「自动化控制」插件部署，运行时从 OSS 拉取驱动资产）

- **MIT**：Cua Driver 安装脚本 5 份——`install.ps1`、`_install-common.psm1`（Windows）、`install.sh`、`_install-rust.sh`、`_install-common.sh`（macOS/Linux），取自 https://cua.ai/driver/（2026-12-19 取回，脚本内嵌版本 0.77.0），源仓库 [trycua/cua](https://github.com/trycua/cua)（MIT License，Copyright 2026 Cua AI, Inc.）。存放于 `packages/kernel/src/assets/cua-driver/`，部署到 `<agentDir>/pi-extensions/cua/cua-driver/`，使用时通过 `CUA_DRIVER_RS_DOWNLOAD_BASE_URL` 把资产下载指向本项目的 OSS 镜像。驱动二进制本身（Cua Driver，MIT）**不随本产物分发**。

## 构建 / 开发工具链依赖（不进运行时产物，仅供审计参考）

- **MPL-2.0**：lightningcss（经 vite 引入，frontend 构建工具链）
- **Python-2.0**：argparse（经 js-yaml / electron-builder 引入）

---

## 完整依赖树

完整的许可证信息请查阅各包随附的 LICENSE 文件（`node_modules/<pkg>/LICENSE`）。新增或升级运行时依赖时，请同步更新本文件。
