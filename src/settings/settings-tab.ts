import { App, Modal, PluginSettingTab, Setting, Notice, Debouncer, debounce } from 'obsidian';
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
      .setName(msg('Reset sync baseline', '重置同步记录'))
      .setDesc(
        msg(
          'Clear only the local sync index cache without deleting any local notes, NAS files, or login settings.',
          '仅清空本设备的本地同步记录缓存，不会删除任何本地笔记、群晖文件或账号配置，可用于异常状态后重新对齐。'
        )
      )
      .addButton((btn) =>
        btn.setButtonText(msg('Reset sync baseline', '重置同步记录')).onClick(() => {
          if (this.plugin.isSyncRunning()) {
            new Notice(
              msg(
                'Sync is currently running. Please wait until it finishes before resetting.',
                '当前正在同步中，请等待本次同步结束后再点击重置。'
              )
            );
            return;
          }
          new ResetSyncBaselineModal(this.app, async () => {
            const ok = await this.plugin.resetSyncBaseline();
            if (ok) {
              new Notice(
                msg(
                  '✓ Sync baseline reset. Tap Sync to re-compare files cleanly.',
                  '✓ 已重置同步记录，下次同步将重新安全比对两端文件。'
                )
              );
            } else {
              new Notice(
                msg(
                  'Sync is currently running. Please wait until it finishes before resetting.',
                  '当前正在同步中，请等待本次同步结束后再点击重置。'
                )
              );
            }
          }).open();
        })
      );
  }
}

class ResetSyncBaselineModal extends Modal {
  private onConfirm: () => Promise<void> | void;

  constructor(app: App, onConfirm: () => Promise<void> | void) {
    super(app);
    this.onConfirm = onConfirm;
  }

  onOpen(): void {
    this.setTitle(msg('Reset sync baseline?', '确认重置同步记录？'));
    this.contentEl.createEl('p', {
      text: msg(
        'This clears only the local sync comparison cache. Your local notes, Synology NAS files, and login settings will NOT be deleted. On the next sync, files will be compared cleanly by modification time (if the same file differs on both sides, the newer version is kept).',
        '此操作仅清空本机插件记录的同步对照缓存，不会删除任何本地笔记、群晖端文件，也不会清除账号密码与路径设置。下次同步时将重新按修改时间比对两端文件（若同一文件两端内容不同，将保留修改时间较新的一端）。'
      ),
    });

    new Setting(this.contentEl)
      .addButton((btn) =>
        btn.setButtonText(msg('Cancel', '取消')).onClick(() => {
          this.close();
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText(msg('Reset', '确认重置'))
          .setCta()
          .onClick(async () => {
            this.close();
            await this.onConfirm();
          })
      );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
