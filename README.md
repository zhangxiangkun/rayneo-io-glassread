# 镜阅 Reader（GlassRead）— 雷鸟 iO 智能眼镜多格式电子书阅读器

基于雷鸟官方 `@rayneo/rapp-pack@1.0.0` SDK 开发的 **RayNeo iO** 双端电子书阅读器（眼镜 HUD + 安卓手机伴侣），支持 **ReadEra 本地书库一键浏览（突破 128 KB 上限，最高 32 MB）**、**开源阅读（Legado）免导入直连与双向进度同步**，以及 **7 种主流电子书格式原生解析**。

---

## 核心特性

- **原生多格式电子书解析**（无需转格式，章末自动无缝连翻下一章）：
  - `EPUB`（按章懒加载，自动读取 OPF/NCX/NAV 真实目录，跳过大图与字体，无 128 文件数上限）
  - `TXT`（大文件按章切片分页，UTF-8 / UTF-16 BOM 自动识别）
  - `DOCX`（原生解析 Word 正文与段落）
  - `Markdown (.md)`、`HTML / XHTML`、`FictionBook2 (.fb2)`、`ZIP`（文本合集）
- **三种导书/连书方式（彻底突破 128 KB 限制）**：
  1. **ReadEra / 手机书库目录直连（推荐，最高 32 MB）**：自动扫描本机 `127.0.0.1:8080` 目录页（兼容 HTML 目录与 JSON 接口），支持进入子文件夹、点书名一键下载并在眼镜打开。
  2. **开源「阅读 (Legado)」直连（免导入、无体积上限）**：连接手机本机 `127.0.0.1:1122`，直接拉取手机书架与章节，并把眼镜翻页进度自动回传手机。
  3. **本地文件导入 & 剪贴板导入**：支持系统文件选择器（≤128 KB，单次多选 8 个）与剪贴板一键建书。
- **雷鸟 iO 镜端 HUD 体验（`540×220`）**：
  - 纯黑透明底 + 高对比度柔白字，三档字号（小 18px / 中 22px / 大 26px）切换自动停留在当前句。
  - **点头 / 摇头头控翻页（眼镜 IMU）**：轻点头（90–750ms 内回正）→ 下一页，轻摇头 → 上一页；内置防误触回正校验与冷却防抖，支持轻柔/标准/干脆三档灵敏度、轴向一键校准与实时 IMU 调试读数。
  - 支持右镜腿旋钮聚焦操作、方向键翻页、4s / 6s / 10s / 15s 自动翻页与断点续读。

---

## 快速安装到安卓手机 + 雷鸟 iO 真机

### 1. 直接下载现成安装包（无需编译）
- 下载仓库中的 [`release/TxtReader-v0.6.2.rpk`](release/TxtReader-v0.6.2.rpk) 到安卓手机的 `Download` 目录。
- 确保雷鸟 iO 眼镜固件 ≥ `1.0.7.11` 并已配对 **雷鸟 AI 眼镜 App**。
- 在雷鸟 AI 眼镜 App → 右上角个人中心 → 底部打开 **开发者模式** → 进入 **DevTool** → **导入 RPK**，选择 `TxtReader-v0.6.2.rpk`。
- 在 Park 的 **「我的」** 中点击 **打开** 即可在眼镜与手机双端同步使用。

### 2. 配合 ReadEra 使用（免手打文件名、最高 32 MB）
ReadEra 读取的是手机本地文件夹（如 `ReadEra/Books`、`Books`、`Download`、`Documents`）。任选以下一种方式把该文件夹映射到本机 `127.0.0.1:8080`：

- **方式 A（Termux 运行内置桥接脚本）**：
  ```bash
  # 在安卓 Termux 中执行一次授权与依赖安装
  termux-setup-storage
  pkg install python

  # 运行本仓库附带的零依赖桥接脚本
  python3 tools/readera_bridge.py
  ```
- **方式 B（安卓本地 HTTP App）**：
  安装任意本地 HTTP 文件服务 App（如 Simple HTTP Server / HTTP File Server），根目录选择 ReadEra 放书的文件夹，端口设为 `8080`。

启动后，打开镜阅 Reader 的 **「直连App」** 页签 → 点击 **「扫描书库目录」** → 点击书名即可下载并投送到眼镜阅读。

---

## 本地二次开发与打包

需要 Node.js `22.18+` 或 `24.11+`：

```bash
npm install -g @rayneo/rapp-pack@1.0.0
npm install
npm run resources
npm run lint
npm run check
npm run build        # 生成 build/TxtReader.rpk
npm run dev          # 热更新联调（模拟器 / 真机）
```

---

## 相关独立应用

- **[Orca 语音指挥（rayneo-io-orca-voice）](https://github.com/zhangxiangkun/rayneo-io-orca-voice)**：独立打包的 RayNeo iO 应用（`com.orcavoice.rayneo` / `OrcaVoice-v0.1.0.rpk`），与镜阅 Reader 相互独立可同时安装，支持通过眼镜/手机语音连接电脑端 Orca 下发命令并回显 Agent 回复。
