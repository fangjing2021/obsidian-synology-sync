<div align="center">

# Synology QuickSync for Obsidian

**Zero-deployment, two-way Obsidian vault synchronization with your Synology NAS — powered by native DSM File Station API & QuickConnect.**

*No Docker, no WebDAV server, no public IP or port forwarding required. Works seamlessly on macOS, Windows, Linux, iOS, and Android.*

[![Obsidian Downloads](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2Fmaster%2Fcommunity-plugin-stats.json&query=%24%5B%22synology-quicksync%22%5D.downloads&label=Obsidian%20Downloads&color=7c3aed)](https://community.obsidian.md/plugins/synology-quicksync)
[![GitHub Stars](https://img.shields.io/github/stars/fangjing2021/obsidian-synology-sync?style=flat&color=f59e0b)](https://github.com/fangjing2021/obsidian-synology-sync/stargazers)
[![Version](https://img.shields.io/badge/version-1.3.9-blue.svg)](https://github.com/fangjing2021/obsidian-synology-sync/releases/latest)
[![Tests](https://img.shields.io/badge/tests-112%2F112%20passing-brightgreen.svg)](tests/)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

[**English Guide**](#-why-synology-quicksync) · [**Screenshots**](#-screenshots) · [**Quick Start**](#-quick-start) · [**中文说明**](#-中文说明)

> ⭐ **If Synology QuickSync saves you from configuring WebDAV, Docker, or reverse proxies, please consider starring this repository!** Stars help more Obsidian & Synology users discover it in search.

</div>

---

## ✨ Why Synology QuickSync?

Most NAS sync solutions force you to either expose NAS ports, deploy Docker/WebDAV packages, or fight third-party mobile sync quirks. **Synology QuickSync** talks directly to the **built-in File Station Web API** already running on every Synology DSM system:

| Feature | **Synology QuickSync** | WebDAV / Remotely Save | Synology Drive | Obsidian Sync |
| :--- | :---: | :---: | :---: | :---: |
| **NAS Server Setup** | **None (built-in DSM API)** | Install & maintain WebDAV package | Install Drive Server & mobile app | N/A |
| **Remote Access Without Public IP / DDNS** | **Yes (QuickConnect relay)** | Requires DDNS / VPN / FRP | Yes (QuickConnect) | Cloud hosted |
| **Auto LAN Gigabit Switch at Home** | **Yes (LAN-first fallback)** | Manual URL switch or hairpin NAT | Automatic | Cloud only |
| **iOS & Android Support** | **Yes (native `requestUrl`)** | Yes | Mobile folder sync limitations | Yes |
| **3-Way Diff & Trash-Safe Deletions** | **Yes (`.trash`)** | Depends on setup | Sync-client based | Yes |
| **1-Click Conflict Deduplication Recovery** | **Yes (local + NAS archive)** | Manual cleanup | Manual cleanup | Version history |
| **Cost & Data Ownership** | **Free · MIT · 100% Private** | Free | Free (proprietary server) | Paid subscription |

### Core Capabilities

1. **Zero Server Deployment**: Strictly relies on native DSM endpoints (`SYNO.API.Auth`, `SYNO.FileStation.List`, `Upload`, `Download`, `Delete`, `CreateFolder`, `CopyMove`). Zero extra load on your NAS.
2. **Smart Dual-Mode Routing (LAN + QuickConnect WAN)**:
   - Probes your optional local NAS URL first for direct gigabit transfers when you are home.
   - Outside your home network, silently falls back to Synology's official QuickConnect control service (`Serv.php` + regional redirects + HTTPS relay tunnel).
3. **True 3-Way Incremental Sync & Timestamp Preservation**:
   - Tracks a scoped baseline (`syncIndex` + `syncIndexScope`) and reads back real OS & NAS `stat.mtime` timestamps so switching between desktop and mobile won't trigger false conflict storms.
   - Bidirectional deletions safely move files into Obsidian's `.trash` instead of hard-deleting them.
4. **One-Click Safe Recovery (`v1.3.8+`)**:
   - Cleans up historical `(conflict-syno-...)` duplicates on **both** your device (deduplicated via SHA-256 into `.trash`) and your Synology NAS (server-side `CopyMove` with zero download traffic into `.syno-recovery-backups/`), verifies content byte-for-byte, and blocks legacy clients from bouncing old conflicts back — all **without changing your remote NAS folder**.
5. **Cross-Platform & Private by Design**:
   - Built exclusively on Obsidian's `requestUrl` API (no Node/Electron CORS blockers on iOS/Android).
   - Credentials stay strictly inside local `data.json` and are sent only via HTTPS `POST` request bodies to your own NAS.

---

## 📸 Screenshots

| Settings & Dual-Mode Connection | One-Click Safe Recovery Modal |
| :---: | :---: |
| ![Synology QuickSync Settings](assets/settings-preview.png) | ![One-Click Safe Recovery Modal](assets/recovery-modal.png) |

---

## 🔀 How Smart Network Routing Works

```mermaid
flowchart LR
    A[Trigger Sync] --> B{Home LAN Address Reachable?}
    B -- Yes (1500ms probe) --> C[Direct LAN HTTP/HTTPS Sync]
    B -- No / Outside Home --> D[Query QuickConnect Serv.php]
    D --> E[Follow Regional Redirect & Establish HTTPS Tunnel]
    E --> F[Native File Station Web API 3-Way Sync]
    C --> F
```

---

## 🚀 Quick Start

### 1. Install from Obsidian Community Plugins (Recommended)

1. Open **Obsidian Settings → Community plugins**.
2. Click **Browse** and search for **`Synology QuickSync`**.
3. Click **Install**, then **Enable**.

<details>
<summary>Manual installation (from GitHub Releases)</summary>

1. Download `main.js` and `manifest.json` from the [Latest Release](https://github.com/fangjing2021/obsidian-synology-sync/releases/latest).
2. Copy both files into `<YourVault>/.obsidian/plugins/synology-quicksync/`.
3. Restart/reload Obsidian and enable **Synology QuickSync** under Community plugins.

</details>

### 2. Configure Your Synology NAS

Open **Settings → Synology QuickSync**:

- **QuickConnect ID**: Your Synology QuickConnect ID (e.g., `my-nas`). Make sure QuickConnect relay is enabled in **DSM Control Panel → External Access → QuickConnect**.
- **LAN address *(Optional)***: Your local NAS URL (e.g., `http://192.168.1.100:5000`) for fast transfers when on home Wi-Fi.
- **DSM account / DSM password**: A DSM user with Read/Write access to **File Station** and the target shared folder.
- **Remote vault path**: Absolute File Station path on your NAS, e.g. `/homes/alice/ObsidianVault` or `/Drive/Notes`.
- Click **Test connection** — once it shows `✓ Successfully connected to Synology NAS!`, run your first sync from the ribbon icon or Command Palette (**`Sync now`**).

### 3. One-Click Safe Recovery (If Upgrading from Older Versions or Cleaning Up Conflicts)

If you ever encounter stale sync state or leftover `(conflict-syno-...)` files:

1. Update all devices to **`v1.3.9`** (**Settings → Community plugins → Check for updates**).
2. Click **Settings → Synology QuickSync → One-click safe recovery → `Safe recovery`** (or run **Repair and recover sync** from the Command Palette).
3. Tap **`Start safe recovery`** — local duplicates are deduplicated cleanly into `.trash`, NAS conflict copies are archived server-side into `.syno-recovery-backups/`, and a clean baseline is rebuilt automatically.

---

## ❓ FAQ

- **Does this support DSM 2FA (Two-Factor Authentication)?**
  File Station API calls made by background plugins do not support interactive OTP prompts directly. The safest practice is to create a dedicated, non-admin DSM service user scoped strictly to your Obsidian shared folder with strong password authentication.
- **Why is remote sync slower away from home?**
  Away from home, traffic flows through Synology's official QuickConnect relay servers (`CONCURRENCY = 3`). Adding your local **LAN address** ensures full-speed local transfers whenever you are on home Wi-Fi.
- **Can I ignore specific folders like templates or attachments?**
  Yes! Add rules in **Ignore patterns** (one per line). To ignore an entire directory cleanly on both sides, always end directory rules with `/` or `/**` (e.g. `archive/**`).

---

## 🛠️ Development & Building

```bash
git clone https://github.com/fangjing2021/obsidian-synology-sync.git
cd obsidian-synology-sync
npm install
npx tsc --noEmit
npm test
npm run build
```

---

## 🇨🇳 中文说明

**Synology QuickSync** 是一款专为 Obsidian 用户打造的**私有化、全平台兼容、群晖服务端 0 部署**的双向同步插件。无需在 NAS 上折腾 Docker、WebDAV 或公网端口映射，直接调用 DSM 原生内置的 **File Station Web API** 与 **QuickConnect 官方中继穿透**，即可实现「**回家局域网极速直连 + 出门自动外网穿透**」的无缝体验（支持 macOS / Windows / Linux / iOS / Android）。

### 📊 与常见同步方案对比

| 对比维度 | **Synology QuickSync** | WebDAV / Remotely Save | 群晖 Synology Drive | Obsidian 官方 Sync |
| :--- | :---: | :---: | :---: | :---: |
| **NAS 服务端改动** | **0 部署（原生 File Station）** | 需安装并配置 WebDAV 套件 | 需部署 Drive Server 套件 | 无需 NAS |
| **外网无公网 IP / DDNS** | **原生支持 QuickConnect 中继** | 需自备公网 IP / DDNS / 组网 | 支持 QuickConnect | 官方云端 |
| **回家自动切换内网直连** | **支持（内网优先探测器）** | 需手动改地址或依赖回环 | 自动切换 | 走云端 |
| **手机端（iOS / Android）** | **原生支持（基于 `requestUrl`）** | 支持 | 移动端目录权限受限较多 | 支持 |
| **冲突兜底与一键双端清理** | **支持（本地 `.trash` + NAS 归档）** | 需手工清理 | 手工管理冲突 | 支持版本历史 |
| **使用成本与隐私** | **完全免费 · MIT 开源 · 数据全私有** | 免费 | 免费（闭源服务端） | 付费订阅 |

### 🌟 核心亮点

1. **群晖 0 部署，开箱即用**：100% 基于 DSM 原生内置的 File Station Web API，不依赖 Docker、WebDAV 或任何第三方后台常驻进程。
2. **双模网络自适应穿透**：在家自动探测局域网地址（如 `http://192.168.1.100:5000`）高速直连；出门后自动跳过内网超时，通过 `Serv.php` 智能唤醒群晖官方 QuickConnect HTTPS 中继隧道。
3. **3-Way 增量同步与删除安全**：持久化记录基线与 `syncIndexScope` 作用域，上传/下载精准回读真实磁盘与 NAS 修改时间；删除操作统一移入 `.trash` 回收站，防止误删与“已删笔记复活”。
4. **「一键安全恢复」闭环（`v1.3.8+`）**：无需手动新建/切换远端目录——断网绝不误清现有索引，自动对本机（SHA-256 去重移 `.trash`）与群晖端（零流量 `CopyMove` 归档进 `.syno-recovery-backups/`）完成冲突清理、核对文件内容并阻止老版本设备冲突回弹。

### ⚡ 三步快速上手

1. **安装插件**：打开 Obsidian **设置 → 第三方插件 → 社区插件市场 → 浏览**，搜索 **`Synology QuickSync`** 安装并启用。
2. **填写群晖参数**（设置 → Synology QuickSync）：
   - **QuickConnect ID**：填写群晖控制面板中的 QuickConnect ID（如 `my-nas`）；
   - **局域网地址（可选）**：填写内网地址（如 `http://192.168.1.100:5000`）享受内网高速直连；
   - **群晖 DSM 账号 / 密码**：仅保存于本地 `data.json`，通过 `POST` 请求体安全提交；
   - **群晖远端目录路径**：例如 `/homes/alice/ObsidianVault` 或 `/Drive/Notes`。
3. **测试并同步**：点击 **测试连接** 通过后即可开始同步；若曾遇到历史冲突副本堆积，直接点击设置里的 **「异常一键安全恢复 → 一键安全恢复 → 开始一键安全恢复」** 即可全自动双端清理对齐。

### ❓ 常见中文 FAQ

- **开启了 DSM 两步验证（2FA）怎么办？**
  自动化插件后台同步无法每次交互输入动态验证码。最稳妥的做法是在 DSM 中**专门创建一个仅拥有 Obsidian 目标共享文件夹读写权限的普通子账号**（不授予管理员权限），专号专用。
- **如何忽略指定目录（如归档目录或附件）？**
  在 **忽略规则列表** 中每行填写一条规则，**忽略整个目录请务必以 `/` 或 `/**` 结尾**（例如 `archive/**`）。
- **使用遇到问题或有功能建议？**
  欢迎前往 [Issues](https://github.com/fangjing2021/obsidian-synology-sync/issues) 反馈，或点开讨论区交流。

---

## ⭐ Support

If you find **Synology QuickSync** useful, please give the project a **Star** on GitHub and share it with fellow Obsidian & Synology users!

[![Star History](https://img.shields.io/github/stars/fangjing2021/obsidian-synology-sync?style=social)](https://github.com/fangjing2021/obsidian-synology-sync)

## 📄 License

[MIT License](LICENSE) © 2026 [fang](https://github.com/fangjing2021)
