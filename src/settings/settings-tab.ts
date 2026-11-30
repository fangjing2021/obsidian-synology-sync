import {
  App,
  ButtonComponent,
  Modal,
  PluginSettingTab,
  Setting,
  Notice,
  Debouncer,
  debounce,
} from 'obsidian';
import type SynologySyncPlugin from '../main';
import { msg } from '../i18n';

export class SynologySyncSettingTab extends PluginSettingTab {
  plugin: SynologySyncPlugin;
  private debouncedSaveConnection: Debouncer<[], void>;
  private debouncedSaveSettings: Debouncer<[], void>;

  constructor(app: App, plugin: SynologySyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;

    this.debouncedSaveConnection = debounce(
      () => {
        this.plugin.resetActiveSession();
        this.plugin.saveSettings().catch(console.error);
      },
      500,
      true
    );

    this.debouncedSaveSettings = debounce(
      () => {
        this.plugin.saveSettings().catch(console.error);
      },
      500,
      true
    );
  }

  hide(): void {
    this.debouncedSaveConnection.run();
    this.debouncedSaveSettings.run();
    super.hide();
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName('Connection').setHeading();

    new Setting(containerEl)
      .setName('QuickConnect ID')
      .setDesc(
        msg(
          'Your Synology QuickConnect ID for external/WAN synchronization.',
          '用于外网远程同步的群晖 QuickConnect ID。'
        )
      )
      .addText((text) =>
        text
          .setPlaceholder('my-nas')
          .setValue(this.plugin.settings.quickConnectId)
          .onChange((value) => {
            this.plugin.settings.quickConnectId = value.trim();
            this.debouncedSaveConnection();
          })
      );

    new Setting(containerEl)
      .setName(msg('LAN address (optional)', '局域网地址（可选）'))
      .setDesc(
        msg(
          'Local network URL (e.g. http://192.168.1.100:5000) for fast direct LAN sync.',
          '群晖内网访问地址（例如 http://192.168.1.100:5000），在局域网内可享高速直连。'
        )
      )
      .addText((text) =>
        text
          .setPlaceholder('http://192.168.1.100:5000')
          .setValue(this.plugin.settings.lanAddress)
          .onChange((value) => {
            this.plugin.settings.lanAddress = value.trim();
            this.debouncedSaveConnection();
          })
      );

    new Setting(containerEl)
      .setName(msg('DSM account', '群晖 DSM 账号'))
      .setDesc(msg('Synology DSM username.', '用于登录群晖 DSM 的用户名。'))
      .addText((text) =>
        text
          .setPlaceholder('username')
          .setValue(this.plugin.settings.account)
          .onChange((value) => {
            this.plugin.settings.account = value.trim();
            this.debouncedSaveConnection();
          })
      );

    new Setting(containerEl)
      .setName(msg('DSM password', '群晖 DSM 密码'))
      .setDesc(
        msg(
          'Password is stored locally on this device in data.json (plain text).',
          '密码仅明文保存在本机插件配置文件 data.json 中，不会上传至第三方服务器。'
        )
      )
      .addText((text) => {
        text.inputEl.type = 'password';
        text
          .setPlaceholder('••••••••')
          .setValue(this.plugin.settings.password)
          .onChange((value) => {
            this.plugin.settings.password = value;
            this.debouncedSaveConnection();
          });
      });

    new Setting(containerEl)
      .setName(msg('Remote vault path', '群晖远端目录路径'))
      .setDesc(
        msg(
          'Target directory path on Synology NAS. Changing this safely resets the sync index.',
          '群晖 NAS 上的同步目标文件夹路径。变更路径时将自动安全重置同步基准索引。'
        )
      )
      .addText((text) =>
        text
          .setPlaceholder('/homes/username/ObsidianVault')
          .setValue(this.plugin.settings.remotePath)
          .onChange((value) => {
            this.plugin.settings.remotePath = value.trim();
            this.debouncedSaveConnection();
          })
      );

    new Setting(containerEl)
      .setName(msg('Test connection', '测试连接'))
      .setDesc(
        msg(
          'Test network reachability and authentication with your NAS.',
          '检测当前网络链路与群晖账号密码鉴权是否可用。'
        )
      )
      .addButton((btn) =>
        btn
          .setButtonText(msg('Test connection', '测试连接'))
          .setCta()
          .onClick(async () => {
            this.debouncedSaveConnection.run();
            btn.setDisabled(true);
            btn.setButtonText(msg('Testing...', '测试中...'));
            try {
              await this.plugin.testConnection();
              new Notice(
                msg(
                  '✓ Successfully connected to Synology NAS!',
                  '✓ 已成功连接至群晖 NAS！'
                )
              );
            } catch (e: unknown) {
              const errMsg = e instanceof Error ? e.message : String(e);
              new Notice(
                msg(`✗ Connection failed: ${errMsg}`, `✗ 连接失败：${errMsg}`)
              );
            } finally {
              btn.setDisabled(false);
              btn.setButtonText(msg('Test connection', '测试连接'));
            }
          })
      );

    new Setting(containerEl).setName('Synchronization').setHeading();

    new Setting(containerEl)
      .setName(msg('Auto-sync on startup', '启动时自动同步'))
      .setDesc(
        msg(
          'Automatically synchronize files when Obsidian opens.',
          '在 Obsidian 打开并完成工作区加载后自动执行一次双向同步。'
        )
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoSyncOnStartup)
          .onChange(async (value) => {
            this.plugin.settings.autoSyncOnStartup = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(msg('Periodic sync interval', '定时自动同步间隔'))
      .setDesc(
        msg(
          'Automatically synchronize at specified intervals.',
          '按固定时间间隔自动执行后台同步。'
        )
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOption('0', msg('Disabled', '已关闭'))
          .addOption('5', msg('Every 5 minutes', '每 5 分钟'))
          .addOption('15', msg('Every 15 minutes', '每 15 分钟'))
          .addOption('30', msg('Every 30 minutes', '每 30 分钟'))
          .setValue(String(this.plugin.settings.syncIntervalMinutes || 0))
          .onChange(async (value) => {
            this.plugin.settings.syncIntervalMinutes = parseInt(value, 10);
            await this.plugin.saveSettings();
            this.plugin.setupSyncInterval();
          })
      );

    new Setting(containerEl)
      .setName(msg('Ignore patterns', '忽略规则列表'))
      .setDesc(
        msg(
          'Paths or glob patterns to ignore during sync (one per line). Supports *, **, ?; end directory rules with / or /** (e.g. archive/**).',
          '同步时跳过的路径或通配规则（每行一条）。支持 *、**、?；忽略整个目录请以 / 或 /** 结尾（如 archive/**）。'
        )
      )
      .addTextArea((text) => {
        text.inputEl.rows = 6;
        text.inputEl.cols = 40;
        text
          .setPlaceholder(
            `${this.app.vault.configDir}/**\n.git/**\n#recycle/**\n@eaDir/**\n*.tmp\n.DS_Store`
          )
          .setValue((this.plugin.settings.ignorePatterns || []).join('\n'))
          .onChange((value) => {
            this.plugin.settings.ignorePatterns = value
              .split('\n')
              .map((line) => line.trim())
              .filter((line) => line.length > 0);
            this.debouncedSaveSettings();
          });
      });

    new Setting(containerEl)
      .setName(msg('One-click safe recovery', '异常一键安全恢复'))
      .setDesc(
        msg(
          'Reconnect to your NAS, deduplicate local and remote conflict copies, verify file contents, and rebuild the sync baseline cleanly without changing remote folders.',
          '自动重连群晖、去重清理本机与群晖端冲突副本，并在核对内容后完成安全对齐与基线重建，无需手动修改远端目录。'
        )
      )
      .addButton((btn) =>
        btn
          .setButtonText(msg('Safe recovery', '一键安全恢复'))
          .onClick(() => {
            this.plugin.openRecoveryModal();
          })
      );
  }
}

export class RecoveryModal extends Modal {
  private plugin: SynologySyncPlugin;
  private rebuildRemote: boolean = false;

  constructor(app: App, plugin: SynologySyncPlugin) {
    super(app);
    this.plugin = plugin;
  }

  onOpen(): void {
    this.setTitle(msg('One-click safe recovery', '一键安全恢复同步'));

    const localConflicts = this.plugin.countLocalConflictFiles();
    const introText =
      localConflicts > 0
        ? msg(
            `Detected ${localConflicts} conflict copies in this vault. Recovery will reconnect to your Synology NAS, deduplicate local and remote conflict copies (moving local copies to .trash and archiving remote copies to .syno-recovery-backups), verify file contents, and finish syncing without losing modified notes.`,
            `当前本机已扫描到 ${localConflicts} 个冲突副本。恢复流程会自动重连群晖、对本机与 NAS 端冲突副本智能去重（本地移入回收站 .trash，群晖端自动归档至 .syno-recovery-backups 留底），核对文件内容后完成安全对齐，绝不覆盖丢失任何修改。`
          )
        : msg(
            'Recovery will reset stale sessions, verify NAS reachability before touching local state, archive any remote conflict copies into .syno-recovery-backups, verify file contents, and rebuild a clean sync baseline.',
            '恢复流程将强制重置连接、核验群晖可达（断网绝不清空现有记录），自动扫描归档远端历史冲突副本，核对文件内容后重建同步记录并完成对齐。'
          );

    this.contentEl.createEl('p', { text: introText });

    const detailsEl = this.contentEl.createEl('details');
    detailsEl.style.marginTop = '12px';
    detailsEl.style.marginBottom = '16px';

    const summaryEl = detailsEl.createEl('summary', {
      text: msg(
        'Advanced: Rebuild NAS folder from this device (usually unnecessary)',
        '高级：以当前设备为准重整云端目录（一般无需开启）'
      ),
    });
    summaryEl.style.cursor = 'pointer';
    summaryEl.style.color = 'var(--text-muted)';

    const advancedHintEl = detailsEl.createEl('p', {
      text: msg(
        'Only enable this on your primary device with the most complete notes. Existing NAS contents are safely archived to .syno-recovery-backups/ before rebuilding cleanly from this device.',
        '仅在您确认当前这台设备上的笔记最全时开启：群晖原目录旧文件会完整移入 .syno-recovery-backups/ 留底（无需手动换远端目录），再按本机重建纯净基线。'
      ),
    });
    advancedHintEl.style.display = 'none';
    advancedHintEl.style.padding = '8px 12px';
    advancedHintEl.style.marginTop = '8px';
    advancedHintEl.style.borderRadius = '6px';
    advancedHintEl.style.border = '1px solid var(--text-warning)';
    advancedHintEl.style.color = 'var(--text-warning)';

    let confirmBtnEl!: ButtonComponent;
    const syncButtonState = () => {
      advancedHintEl.style.display = this.rebuildRemote ? 'block' : 'none';
      if (!confirmBtnEl) return;
      if (this.rebuildRemote) {
        confirmBtnEl
          .setButtonText(msg('Archive NAS & rebuild from this device', '归档云端并以本机重建'))
          .removeCta();
        confirmBtnEl.buttonEl.addClass('mod-warning');
      } else {
        confirmBtnEl.buttonEl.removeClass('mod-warning');
        confirmBtnEl
          .setButtonText(msg('Start safe recovery', '开始一键安全恢复'))
          .setCta();
      }
    };

    new Setting(detailsEl)
      .setName(msg('Rebuild remote folder from this device', '以本机为准重整云端目录'))
      .setDesc(
        msg(
          'Archives current NAS contents into .syno-recovery-backups and re-uploads cleanly from this vault.',
          '将当前 NAS 文件归档留底后，完全以本机当前笔记为准重新上传。'
        )
      )
      .addToggle((toggle) =>
        toggle.setValue(this.rebuildRemote).onChange((value) => {
          this.rebuildRemote = value;
          syncButtonState();
        })
      );

    new Setting(this.contentEl)
      .addButton((btn) =>
        btn.setButtonText(msg('Cancel', '取消')).onClick(() => {
          this.close();
        })
      )
      .addButton((btn) => {
        confirmBtnEl = btn;
        syncButtonState();
        btn.onClick(async () => {
          const mode = this.rebuildRemote ? 'rebuild' : 'align';
          this.close();
          await this.plugin.runSafeRecovery({ mode });
        });
      });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

