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
  - 纯黑透明底 + 高对比度柔白字，多档字号切换自动停留在当前句。
  - **点头 / 摇头头控翻页（眼镜 IMU）**：轻点头（90–750ms 内回正）→ 下一页，轻摇头 → 上一页；内置防误触回正校验与冷却防抖，支持轻柔/标准/干脆三档灵敏度、轴向一键校准与实时 IMU 调试读数。
  - 支持右镜腿旋钮聚焦操作、方向键翻页、4s / 6s / 10s / 15s 自动翻页与断点续读。
- **Orca 语音指挥（新增，直连 `stablyai/orca`）**：
  - 眼镜 HUD 底部点 **「Orca」** 即可一键切入 Orca 语音指挥模式，随时点 **「阅读」** 切回看书。
  - 支持雷鸟原生 `speechRecognition` 流式语音识别（可选自动/眼镜麦/手机麦、中文/English、说完直发或草稿确认），未配置语音时亦支持手机端文字发送。
  - 通过电脑端零依赖加密 WSS 桥接（`tools/orca_bridge.py`，支持局域网 & Tailscale、二维码扫码或粘贴配对码直连，免改白名单）自动发现 Orca 中的 Chat Agent、Terminal Agent、Worktree 与终端，语音下发命令并把 Agent 异步回复自动分页回显到眼镜 HUD。

---

## 快速安装到安卓手机 + 雷鸟 iO 真机

### 1. 直接下载现成安装包（无需编译）
- 下载仓库中的 [`release/TxtReader-v0.7.0.rpk`](release/TxtReader-v0.7.0.rpk) 到安卓手机的 `Download` 目录。
- 确保雷鸟 iO 眼镜固件 ≥ `1.0.7.11` 并已配对 **雷鸟 AI 眼镜 App**。
- 在雷鸟 AI 眼镜 App → 右上角个人中心 → 底部打开 **开发者模式** → 进入 **DevTool** → **导入 RPK**，选择 `TxtReader-v0.7.0.rpk`。
- 在 Park 的 **「我的」** 中点击 **打开** 即可在眼镜与手机双端同步使用。

### 2. 连接电脑 Orca 用语音下发命令（stablyai/orca）
1. 确保运行 Orca 的电脑已注册命令行工具（Orca 桌面端 `Settings → General → Command line`；Linux 为 `orca-ide`，macOS / Windows 为 `orca`），且电脑与手机在同一局域网或同一 Tailscale 网络下。
2. 在电脑终端运行零依赖 WSS 桥接脚本：
   ```bash
   python3 tools/orca_bridge.py
   # 如无 Orca 环境仅联调测试，可加 --mock：
   # python3 tools/orca_bridge.py --mock
   ```
3. 打开手机端镜阅 Reader → 切到 **「Orca」** 页签 → 点击 **「扫码配对」** 扫描终端二维码，或复制终端输出的 `wss://<IP>:8444/orca#<指纹>` 点击 **「粘贴并连接」**（首次在雷鸟弹窗点「允许」）。
4. 戴上雷鸟 iO 眼镜，在底部工具栏点 **「Orca」** 进入语音指挥 HUD：
   - **说话 / 停止**：开启或结束语音识别，默认识别完成后自动发给当前选中的 Orca Agent / Worktree / 终端；
   - **目标**：循环切换电脑端 Orca 的 Agent / Worktree / 终端；
   - **拉回复 / 翻页**：随时拉取最新对话或终端屏显，并在眼镜上分页阅读回复；
   - **阅读**：一键切回电子书阅读界面。

### 3. 配合 ReadEra 使用（免手打文件名、最高 32 MB）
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

启动后，打开镜阅 Reader 的 **「直连」** 页签 → 点击 **「扫描书库目录」** → 点击书名即可下载并投送到眼镜阅读。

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
