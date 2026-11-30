# Synology QuickSync (synology-quicksync) 项目开发与更新日志

- **项目名称**：Synology QuickSync (`synology-quicksync`)
- **作者**：`fang`
- **当前版本**：`1.3.9`
- **群晖同步目标路径**：`/homes/username/ObsidianVault`

---

## 一、项目架构与核心特性

1. **群晖服务端零改动**：
   - 100% 基于群晖 DSM 原生内置的 **File Station Web API**（`SYNO.API.Auth`、`SYNO.FileStation.List`、`Upload`、`Download`、`Delete`、`CreateFolder`、`CopyMove`），无需在 NAS 上部署 Docker、WebDAV 或第三方服务。
2. **全平台原生支持（Mac / Windows / iOS / Android）**：
   - 网络层统一采用 Obsidian 原生 `requestUrl` 接口，完全规避 CORS 跨域限制与移动端兼容性问题。
3. **局域网与外网 QuickConnect 双模自适应穿透**：
   - **回家局域网直连**：自动探测局域网 IP（如 `192.168.1.100:5000`），享受千兆内网同步速度；
   - **外网 QuickConnect 官方中继穿透**：不在局域网时自动静默跳过内网地址，通过 `global.quickconnect.cn/Serv.php` 跟随 `sites` 区域重定向至 `cnc.quickconnect.cn`，自动识别或通过 `request_tunnel` 唤醒群晖官方 HTTPS 中继隧道（如 `https://my-nas.cn4.quickconnect.cn`）。
4. **安全 3-Way 双向增量同步、删除同步与冲突保护**：
   - 引入持久化状态快照基准（`lastSyncIndex`），实现真正的三方增量对比；
   - 支持文件双端删除同步（本地删除移入系统回收站），彻底杜绝已删文件复活；
   - 多端同时修改同一笔记时自动生成带时间戳的冲突副本（`*.conflict-syno-<timestamp>.md`），绝不静默覆盖丢失数据，并支持一键双端去重归档恢复。

---

## 二、版本更新日志 (Changelog)

### [1.3.9] - 2026-11-30
- **Obsidian 官方商店自动化审核规范修复（`obsidianmd/no-static-styles-assignment`）**：
  - 将 `RecoveryModal` 与状态栏点击手势提示中的所有直接 DOM `.style.*` 属性赋值统一迁移为 Obsidian 官方推荐的 `setCssStyles(...)` API（零新增样式文件，保持 `main.js` + `manifest.json` 极简发布产物并完全兼容 `minAppVersion: 1.6.6`）。
  - 完整保留 `1.3.8` 的所有「一键安全恢复」、双端冲突去重归档、防冲突回弹与嵌套屏蔽能力。

### [1.3.8] - 2026-11-30
- **真正「一键安全恢复」闭环（无需手动换远端目录，`recovery-manager.ts` / `conflict-cleaner.ts` / `settings-tab.ts` / `main.ts`）**：
  - 将设置页按钮升级为 **One-click safe recovery（一键安全恢复）** 全自动闭环，并加入命令面板（`Repair and recover sync`）、报错/防误删拦截可点击通知按钮与桌面端异常状态栏点击直达入口：
    - **先连后清幂等保护**：恢复前强制重置连接缓存并探测 NAS 可达性；若当前断网或鉴权失败直接中止，绝不清空原有同步索引。
    - **双端冲突智能去重清理（零丢失、零远端下载流量）**：本地侧剥离多层嵌套 `(conflict-syno-...)` 后缀并通过 WebCrypto `SHA-256` 分组去重，将冗余副本安全移入 `.trash` 回收站（双端均无主文件的孤立副本自动就地保留最新 1 份，绝不丢失）；群晖侧通过原生 `SYNO.FileStation.CreateFolder` 与 `POST` 批量 `SYNO.FileStation.CopyMove`（`remove_src=true`）按相对目录零流量归档进内置忽略目录 `.syno-recovery-backups/<timestamp>/conflicts/`。
    - **无基线内容校验安全对齐（含 `1970` 无基线修复 & 10MB 熔断）**：重整对账时对 `<= 10MB` 大小一致文件比对真实字节，内容相同零覆盖直接重建基线（若 NAS 仍为 `1970` 异常时间戳则自动重传修复）；内容真有差异时保存冲突备份，绝不静默覆盖；`> 10MB` 同大小文件安全跳过防移动端 OOM。
    - **折叠高阶「原地归档并按本机重建云端」选项**：弹窗默认收起高级开关（开启时切换 `mod-warning` 警示确认按钮），可将远端顶层目录内容秒级归档留底至 `.syno-recovery-backups/<timestamp>/snapshot/`，按本机纯净重建原远端目录。
- **根治多端冲突回弹与嵌套炸库（`sync-manager.ts` / `diff-engine.ts`）**：
  - **字节短路去重**：生成冲突前优先核对内存已有双端字节，内容一致直接收敛对齐，不再产生无效冲突副本。
  - **单层冲突闭环与永不嵌套**：新产生的冲突快照立即上传 NAS 并记录至 `syncIndex`，防止其他设备不可见或误判远端删除；路径已有 `(conflict-syno-...)` 标记时严禁再次嵌套叠加。
  - **`.syno-sync-meta.json` 恢复纪元协同**：跨设备检测到 `recoveryEpoch` 变更时自动随同步去重清理本地旧冲突；遇到 `rebuild` 模式自动利用本机旧 `syncIndex` 区分离线新改（安全保留上传）与重建剔除旧笔记（安全移入 `.trash` 防复活）；配合 `cleanedConflictsAt` 水位线自动拦截未升级老版本客户端重新上传的历史旧冲突副本。
- **测试套件**：新增 `conflict-cleaner.test.ts` 与 `recovery-manager.test.ts`，共 **7 个测试文件、112 / 112 全部通过**。

### [1.3.7] - 2026-11-29
- **升级自愈与极简恢复体验（面向普通用户零门槛修复）**：
  - **一键重置同步记录（`settings-tab.ts` / `main.ts`）**：设置页新增带 Obsidian 原生确认弹窗的 **Reset sync baseline（重置同步记录）** 按钮，仅清空本地 `syncIndex` 同步对照缓存，绝不删除任何笔记、NAS 文件或账号配置；点一下确认即可从异常索引状态恢复，无需卸载重装或手动更改远端目录。
  - **自动迁移清理 `<= 1.3.4` 旧索引**：从 `<= 1.3.4` 升级加载配置时，自动安全清空无 `syncIndexScope` 的遗留损坏同步索引（保留全部账号与路径配置）。
  - **自动修复存量 `1970` 异常时间戳（`diff-engine.ts`）**：三方比对遇到群晖端未修改的 `1970` 异常时间戳（`< 1e10`）时，自动安全重传本地版本恢复真实修改日期，不再反向覆盖或触发伪冲突。
  - **空 NAS 目录防全盘误删兜底**：当群晖目标目录为空且本地存在多篇已跟踪笔记时，自动暂停同步并给出引导提示（前往设置点击 **重置同步记录** 后即可安全重传），防止用户清空 NAS 后误将本地库全量移入回收站。
- **群晖 API 兼容性修复（`api-client.ts`）**：
  - `getRemoteFileInfo` (`method=getinfo`) 改用群晖官方规范的 JSON 数组参数 `path=["..."]` 与 `additional=["time","size"]`，并在返回 `101` 时自动兼容回退，确保各版本 DSM 上传后都能准确回读真实 `mtime`。
- **测试套件**：扩展至 **95 / 95 全部通过**。

### [1.3.6] - 2026-11-29
- **基准与跳过同步边界优化（`sync-manager.ts`）**：
  - 修复双端独立收敛为相同 MD5 或相同大小/时间戳后命中 `skips` 时、未同步刷新已有 `updatedIndex` 基准条目导致下次单端修改误报冲突的问题。
  - 在冲突收敛分支中改为先读取本地文件再保存远端冲突副本，并对第二步远端覆盖上传失败提供明确的保留副本上下文错误提示（同时保持 `syncIndex` 不推进以确保零数据丢失）。
- **忽略规则对称性与死代码清理（`diff-engine.ts` / `main.ts` / `settings-tab.ts`）**：
  - 清理 `isIgnored` 中因前导 `/` 已归一化而不可达的冗余 `/**` 死分支。
  - `shouldIgnoreRemote` 对群晖远端目录条目统一按 `${relPath}/` 匹配忽略规则，防止无斜杠文件名规则（如误填裸名 `archive`）在远端剪枝整个文件夹而本地不忽略，进而引发双端不对称或误删本地文件的隐患。
  - 设置页「忽略规则列表」明确提示：忽略整个目录请以 `/` 或 `/**` 结尾（例如 `archive/**`）。
- **测试与存量升级安全提示**：
  - 测试套件扩展至 **91 / 91 通过**；详细补充从 `1.3.4` 升级后的 NAS `1970-01-21` 存量时间戳安全修复步骤与旧冲突副本清理说明（严禁在保持原 `Remote Path` 与旧同步索引时直接清空 NAS 或本地目录，防止触发删除同步）。

### [1.3.5] - 2026-11-29
- **严重问题修复：修复文件修改时间在群晖端变成 1970-01-21（GitHub Issue #1）**：
  - 修复 `uploadFile` 向群晖 `SYNO.FileStation.Upload` (v2) 传入秒级 `mtime`、被 DSM 按毫秒解析导致时间回退到 `1970-01-21` 的核心缺陷，统一规范为毫秒级时间戳传递；
  - 将内部时间契约统一为严格毫秒级，消除 `1970` 时间戳在 `diff-engine` 阈值判断中导致的量级混淆。
- **严重问题修复：彻底解决跨设备首次全量拉取后二次同步全员触发冲突副本（GitHub Issue #2）**：
  - 下载写盘时通过 `DataWriteOptions` 传递远端 `mtime` 并在落盘后通过 `adapter.stat()` 回读真实磁盘 `mtime` 存入 `syncIndex.localMtime`，杜绝移动端或文件系统忽略 `mtime` 引发的假性“双端修改”；
  - 上传及冲突收敛后调用 `SYNO.FileStation.List (method=getinfo)` 回读远端真实 `mtime` 并更新基准索引，消除 NAS 时钟偏差引发的“乒乓”同步与反复生成冲突副本问题；
  - 冲突生成安全副本后以本地版本覆盖远端收敛并防嵌套后缀，保证每次真实冲突仅生成唯一 1 次安全副本。
- **数据安全与同步性能加固（P0-3 / P1-5 / P2）**：
  - 引入 `syncIndexScope` 绑定 `remotePath`：修改远端同步路径时自动安全清空基准索引，防止因切至空目录而误删整个本地 Vault；
  - `listFiles` 增加前置过滤回调，递归前直接跳过 `.git/**`、`#recycle/**`、`@eaDir/**` 与 Obsidian 配置目录；并在每次同步后自动清理双端均已删除的 `syncIndex` 僵尸条目；
  - `pingFn` 透传 `timeoutMs` 参数（保留 QuickConnect 中继的 `4000ms` 探测窗口）；
  - 引入强类型 `SynologyApiError` 与并发互斥自动重登机制，全面覆盖列目录/上传/下载/删除全阶段的会话失效（105/106/107/119）无缝重连；
  - 远端删除遇到 DSM 错误码 `408`（文件已被他端删除）时幂等返回成功并清理索引；
  - 全部 URL 中的 `_sid` 统一执行 `encodeURIComponent` 编码；升级高熵 `crypto.randomUUID()` multipart boundary；超过 `10MB` 的大文件传输降级为串行以降低移动端内存峰值；
  - `isIgnored` 升级完整的 glob 通配支持（`*`、`**`、`?`）并修复无斜杠字面量误匹配目录边界。
- **工程规范与体验优化（P3）**：
  - 设置页连接输入框与忽略规则框增加 `500ms` 防抖，并在失焦关闭或点击测试连接时立即刷盘；
  - 定时同步改用 `this.registerInterval` 管理；消除 `DEFAULT_SETTINGS.ignorePatterns` 浅拷贝；
  - 全量移除源码中 `any` 类型，统一 `catch (e: unknown)`，并随 Obsidian 语言环境自动切换中/英文提示；
  - 恢复公开提交完整 Vitest 测试套件（88/88 通过，含 Issue #1/#2 全部回归用例），优化 `.gitignore` 规范。

### [1.3.4] - 2026-11-07
- **修复设置面板标题合规错误 (Settings Headings Compliance)**：
  - **消除标题中冗余词汇**：遵从 Obsidian 官方 UI 审查准则，设置面板各分区标题命名由 `Synology QuickSync Settings`、`Sync Options` 简化规范为语义精炼的 `Connection` 与 `Synchronization`，彻底修复 `Avoid using "settings" in settings headings` 及 `Avoid including the plugin name in settings headings` 审查错误；
  - **异常捕获类型安全提升**：网络连接测试与同步调度过程中的错误捕获由 `catch (e: any)` 提升为 `catch (e: unknown)`，强化代码类型严谨度。

### [1.3.3] - 2026-11-07
- **官方社区插件市场自动化审查全量合规适配 (Obsidian Community Directory Linter Full Compliance)**：
  - **API 版本声明修复**：更新 `manifest.json` 中 `minAppVersion` 为 `1.6.6`，满足 `createFolder`、`ButtonComponent.setDisabled` 及 `FileManager.trashFile` 的最低 Obsidian API 版本要求，修复 `obsidianmd/no-unsupported-api` 阻塞级错误；
  - **UI 规范化修复**：将设置页中原生 HTML 标题元素（`containerEl.createEl('h2/h3')`）全面改造为官方推荐的 `new Setting(containerEl).setName(...).setHeading()`，修复界面一致性审查错误；
  - **Node 原生内置模块替换**：构建配置移除过时的 `builtin-modules` 第三方 npm 包，采用 Node 官方原生 `node:module` 的 `builtinModules`；
  - **命令 ID 规范化**：去掉命令 ID 中的冗余插件 ID 前缀（`synology-quicksync-now` -> `sync-now`, `synology-quicksync-test-connection` -> `test-connection`），遵从官方命令调色板注册命名规范；
  - **弹窗窗口计时器兼容性**：网络连接探测及超时逻辑由 `setTimeout` / `clearTimeout` 改为 `window.setTimeout` / `window.clearTimeout`，保障多窗口/Popout 拆分窗口运行稳定性；
  - **用户删除偏好尊重**：文件删除逻辑由底层的 `Vault.trash` 升级为官方高阶 API `FileManager.trashFile`，完美尊重用户在 Obsidian 全局设置中的删除偏好；
  - **动态配置目录安全防护**：全面消除 AST 中对 `.obsidian` 的硬编码字面量，改用官方动态属性 `Vault#configDir`，并在同步比对引擎中动态挂载配置目录忽略规则，完美兼容用户自定义配置目录名称；
  - **多语言双语 README 支持**：新增系统、详尽的英文文档与中英双语指引，全面满足 Obsidian 官方社区英文首选审查准则。

### [1.3.2] - 2026-11-06
- **修复官方社区审查错误 (Remove redundant 'Obsidian' from description)**：
  - 修复 `manifest.json` 描述中包含 "Obsidian" 违规词导致的 `Plugin description must not include the word "Obsidian"` 自动化审查报错；
  - 描述规范优化为简洁明了的 `"Seamlessly sync your vault and notes with Synology NAS via QuickConnect and File Station API."`；
  - 维持 73 项全套自动化测试 100% 通过。

### [1.3.1] - 2026-11-05
- **合规与自动化扫描发布 (Obsidian Community Directory Compliance)**：
  - 清理 GitHub 上历史冲突的 `v` 前缀 Release，确保仅保留纯数字语义化版本 Tag；
  - 严格匹配官方插件目录审核扫描器规则，构建全新产物并发布 Release `1.3.1`；
  - 维持 73 项全套自动化测试 100% 通过。

### [1.3.0] - 2026-10-29
- **品牌与官方市场合规升级 (Community Plugin Store Submission)**：
  - 插件更名为 **Synology QuickSync** (`synology-quicksync`)，突出群晖 QuickConnect 原生穿透与极速增量同步特性；
  - 避免与社区已有第三方插件同名冲突；
  - 补齐官方 MIT 开源许可文件 `LICENSE` 与 `authorUrl`；
  - 敏感信息全面脱敏与本地路径清理，完全遵循 Obsidian 社区插件上架规范与安全准则。

### [v1.2.2] - 2026-10-21
- **关键修复：解决下载 Markdown/文本文件时触发 `Unexpected token` 语法解析异常**：
  - 修复因 `parseJsonResponse` 回退至 `res.json` getter、导致普通文本（如 Markdown 标题行 `# ...`）被错误作为 JSON 解析而抛出 `Unexpected token '#', ... is not valid JSON` 异常的缺陷；
  - 改造响应解析逻辑：当文本无法作为 JSON 解析时安全返回 `undefined`，杜绝调用抛出异常的内部 getter；
  - 确保二进制文件流正常写入 Obsidian 库文件。

### [v1.2.1] - 2026-10-21
- **关键修复：支持群晖 FileStation 下载 HTTP 302 重定向**：
  - 修复通过 QuickConnect / 外网下载文件时，群晖底层生成的 302 临时文件流下载跳转未被自动跟随、导致全部文件下载报错（Status: 302 / ❌44 failed）的重大缺陷；
  - `downloadFile` 自动跟随 301/302/307/308 重定向并解析 `Location` 头，彻底解决移动端首次同步批量拉取失败问题；
  - 网络层 `HttpResponse` 增加 `headers` 支持，打通底层响应头获取；
  - 优化同步弹窗通知（Notice），出现失败项时自动在弹窗展示首个错误详情，提升故障透明度；
  - 单元测试扩充至 73 项（新增 302 重定向跟随及防死循环测试）全部通过。

### [v1.2.0] - 2026-10-19
- **核心架构升级：3-Way 差异比对引擎与状态快照 (`lastSyncIndex`)**：
  - **引入持久化同步状态快照基准 (`lastSyncIndex`)**：精准追踪双端文件的基准修改时间与大小，告别粗暴的无状态比对；
  - **彻底杜绝双端离线并发修改静默覆盖**：当多设备离线修改同一文件时，精准识别并自动推入 `conflicts` 生成安全副本（`* (conflict-syno-<timestamp>).md`）；
  - **实现完整的文件双向删除同步**：本地删除时生成 `delete_remote` 并在群晖端同步删除；群晖端删除时生成 `delete_local` 并调用 `app.vault.trash(file, true)` 移入本地回收站，彻底根除了已删文件“无限复活”的顽疾。
- **关键防线与数据一致性加固**：
  - **上传文件补充 `mtime` 参数**：在 `uploadFile` multipart 表单中增加 `mtime` 时间戳字段，消除了群晖将上传文件标为服务器当前时间导致的“乒乓”反向重复同步；
  - **登录鉴权升级为 `POST`**：登录时账号密码移至 `POST` 请求体（`application/x-www-form-urlencoded`），彻底杜绝密码出现在 URL Query、网络日志或反代日志中的安全隐患；
  - **群晖路径前缀映射增强**：`listFiles` 采用相对目录层次化拼接，彻底杜绝 `/home` 与 `/homes` 或共享文件夹大小写不一致引发的本地目录嵌套重复；
  - **`.obsidian/**` 与 `.git/**` 默认安全隔离**：默认忽略全部内部配置目录，规避 Obsidian 原生 API 对隐藏目录的索引盲区，彻底解决 `.obsidian/app.json` 触发的 `File already exists` 报错。
- **性能与生命周期优化**：
  - **群晖会话缓存与复用**：在插件实例中缓存已验证的 `baseUrl` 与 `sid`，避免每 5 分钟定时同步时重复执行耗时的全量探活与高频登录/登出；会话失效自动重连；
  - **受控并发传输池 (`CONCURRENCY = 3`)**：在 `SyncManager` 中引入受控并发队列，支持多文件并发上传与下载，大幅降低外网中继高延迟下的批量同步耗时；
  - **启动同步适配 `onLayoutReady`**：启动同步改用官方推荐生命周期钩子，确保 Vault 文件索引构建完毕后再触发；
  - **设置面板扩充**：新增 `Ignore Patterns` 多行配置项；连接信息变更时自动清除旧会话。
- **全套单测扩充**：新增 11 个 3-Way diff、删除同步、受控并发与 POST 鉴权单测用例，测试用例扩充至 71 项且全部 PASS。

### [v1.1.1] - 2026-10-15
- **稳定性与安全性修复（深度代码审查评估落地）**：
  - **大目录官方分页支持 (`SYNO.FileStation.List`)**：支持 `offset`、`limit` 与 `total` 自动循环拉取，彻底解决单目录条目超过 1000 时远端文件被截断导致的同步遗漏隐患。
  - **目录递归保护**：为远端目录遍历增加最大深度保护（30 层）与访问路径防环检测（Set），规避极端情况下因符号链接成环造成的死循环与调用栈溢出。
  - **文件名注入防护**：在 `uploadFile` 中对文件名进行换行符过滤及双引号转义，避免特殊字符破坏 `multipart/form-data` 请求边界。
  - **同步删除机制优化**：`deleteFile` 切换为群晖官方推荐的同步方法（`method=delete`），确保文件即时完成删除操作。
  - **前置配置校验**：在执行同步或连接测试前验证 QuickConnect/局域网地址及账号密码完整性，缺失时提供友好中文提示。
  - **设置项文案真实透明化**：修正密码存储说明，明确指出密码保存在本地设备的 `data.json` 中，消除“加密”误导。
  - **单元测试补充**：新增分页、深度防环、文件名转义等单测用例，测试用例增加至 60 项且全部通过。

### [v1.1.0] - 2026-10-13
- **作者信息更新**：将插件作者统一更新为 **`fang`**（`manifest.json` & `package.json`）。
- **新增：完整支持群晖 QuickConnect 外网中继隧道 (`request_tunnel` & `sites` 重定向)**：
  - 修复在外网环境下无法通过 QuickConnect 穿透访问群晖 DSM API 的问题；
  - 支持自动跟随 `errno: 4` 的区域控制节点重定向（`global.quickconnect.cn` -> `cnc.quickconnect.cn`）；
  - 严格控制 `Serv.php` 请求体大小（仅发送 `mainapp_https` 与 `mainapp_http` 2 项），规避群晖 Nginx 网关的 `HTTP 413 Payload Too Large` 限制；
  - 精确绑定活动隧道项对应的 `relay_region`（如 `cn4`），避免被无隧道项的泛区域标识（`cn`）覆盖。
- **修复：探活校验与 `text/plain` JSON 解析**：
  - 使用 `/webman/pingpong.cgi?action=cors&quickconnect=true` 并严格校验返回 JSON 中的 `success: true` / `ezid`，防止将静态 HTML 引导页误判为可用节点；
  - 优先使用 `JSON.parse(res.text)` 解析响应，兼容群晖返回 `content-type: text/plain` 的 JSON 数据。
- **修复：DSM 7 `SYNO.API.Auth` 与 `SYNO.FileStation.Upload` 接口规范适配**：
  - 修复 `auth.cgi` 在参数位于 URL Query 时使用 `POST` 空请求体导致群晖返回 `Error code: 101` 的问题，统一改为 `GET` 请求；
  - 为 `uploadFile` 补齐 URL 路由参数（`?api=SYNO.FileStation.Upload&version=2&method=upload&_sid=...`），确保 DSM 7 `entry.cgi` 正常路由上传请求。
- **修复：移除误导性的局域网报错提示**：
  - 当处于外网环境时，不再弹出要求检查 `192.168.1.100` 局域网地址的误导提示。

### [v1.0.0] - 2026-10-12
- **初始版本发布**：
  - 完成插件工程脚手架与 TypeScript + esbuild 单文件打包配置；
  - 实现核心数据类型定义 (`src/types.ts`)；
  - 实现双向增量差异比对引擎与 `.obsidian` 敏感配置忽略规则 (`src/sync/diff-engine.ts`)；
  - 实现群晖 File Station Web API 客户端 (`src/syno/api-client.ts`)；
  - 实现同步事务管理器与安全冲突副本保留策略 (`src/sync/sync-manager.ts`)；
  - 实现 Obsidian 设置面板、侧边栏同步按钮、状态栏实时状态展示与定时自动同步 (`src/settings/settings-tab.ts`, `src/main.ts`)。
