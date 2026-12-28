import { App, Notice, Platform, Plugin, PluginSettingTab, Setting, TAbstractFile } from "obsidian";
import { DEFAULT_SETTINGS, JholaSettings } from "./types";
import { generateDeviceId, generateKeyBase64, generateToken } from "./crypto";
import { VaultScanner } from "./scanner";
import { JholaLanServer } from "./server";
import { JholaSyncEngine } from "./syncEngine";
import { JholaQrModal } from "./qrModal";

export default class JholaPlugin extends Plugin {
  public settings!: JholaSettings;
  public scanner!: VaultScanner;
  public server!: JholaLanServer;
  public syncEngine!: JholaSyncEngine;

  private statusBarEl: HTMLElement | null = null;
  private autoSyncTimer: number | null = null;
  private debounceSyncTimer: number | null = null;
  private readyResolve!: () => void;
  private readyPromise: Promise<void> = new Promise((r) => {
    this.readyResolve = r;
  });

  public async onload(): Promise<void> {
    // Register protocol handlers SYNCHRONOUSLY as the very first lines of onload()
    // to prevent Mobile Obsidian cold-start "Unrecognized URI action" race conditions!
    const handlePairUri = async (params: Record<string, string>) => {
      await this.readyPromise;
      try {
        let rawInput = "";
        if (params.h && params.t) {
          rawInput = `obsidian://jhola?h=${encodeURIComponent(params.h)}&t=${encodeURIComponent(params.t)}`;
        } else if (params.d) {
          rawInput = `obsidian://jhola-pair?d=${params.d}`;
        } else {
          new Notice("JHOLA: Invalid pairing URI.");
          return;
        }
        const payload = await this.syncEngine.resolvePairingInput(rawInput);
        const { latencyMs } = await this.syncEngine.pairFromPayload(payload);
        new Notice(`JHOLA connected to ${payload.vault} in ${latencyMs}ms! Syncing...`);
        const res = await this.syncEngine.syncNow();
        new Notice(`JHOLA: ${res.message}`);
      } catch (err) {
        new Notice(`JHOLA Pairing Failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    this.registerObsidianProtocolHandler("jhola", handlePairUri);
    this.registerObsidianProtocolHandler("jhola-pair", handlePairUri);

    await this.loadSettings();

    this.scanner = new VaultScanner(this.app);
    this.syncEngine = new JholaSyncEngine(
      this.app,
      this.scanner,
      () => this.settings,
      () => this.saveSettings()
    );
    this.server = new JholaLanServer(
      this.app,
      this.scanner,
      () => this.settings,
      (p) => this.syncEngine.markSuppressed(p),
      () => this.updateStatusBar("JHOLA: Synced"),
      async (boundPort) => {
        if (this.settings.port !== boundPort) {
          this.settings.port = boundPort;
          await this.saveSettings();
        }
      }
    );

    // Ribbon icon: Instant QR / Sync modal
    this.addRibbonIcon("qr-code", "Jhola: Sync notes with a QR code", () => {
      new JholaQrModal(this.app, this).open();
    });

    if (Platform.isDesktopApp) {
      this.statusBarEl = this.addStatusBarItem();
      this.statusBarEl.addClass("jhola-statusbar");
      this.statusBarEl.onclick = () => new JholaQrModal(this.app, this).open();
    }

    // Commands
    this.addCommand({
      id: "open-qr",
      name: "Show QR Code / Pair Mobile Device",
      callback: () => new JholaQrModal(this.app, this).open(),
    });

    this.addCommand({
      id: "sync-now",
      name: "Sync Vault Now",
      callback: () => void this.triggerManualSync(),
    });

    this.addCommand({
      id: "toggle-server",
      name: "Toggle Desktop LAN Server",
      callback: async () => {
        if (!Platform.isDesktopApp) {
          new Notice("JHOLA LAN Server runs on Desktop/Laptop only.");
          return;
        }
        if (this.server.isRunning()) {
          await this.server.stop();
          this.updateStatusBar("JHOLA: Off");
          new Notice("JHOLA LAN Server stopped.");
        } else {
          await this.server.start();
          this.updateStatusBar(`JHOLA: Ready :${this.server.getPort()}`);
          new Notice(`JHOLA LAN Server started on port ${this.server.getPort()}.`);
        }
      },
    });

    // Protocol handler already registered synchronously at the start of onload()
    this.readyResolve();

    // Vault event hooks with echo-loop suppression
    const onVaultChange = (file: TAbstractFile) => {
      if (this.syncEngine.isSuppressed(file.path)) return;
      this.scanner.invalidate(file.path);
      if (this.settings.pairedHost && this.settings.autoSyncEnabled) {
        this.scheduleDebouncedSync();
      }
    };

    this.registerEvent(this.app.vault.on("modify", onVaultChange));
    this.registerEvent(this.app.vault.on("create", onVaultChange));
    this.registerEvent(this.app.vault.on("delete", onVaultChange));
    this.registerEvent(this.app.vault.on("rename", onVaultChange));

    this.addSettingTab(new JholaSettingTab(this.app, this));

    // Auto-start Desktop LAN server
    if (Platform.isDesktopApp && this.settings.autoStartServer) {
      try {
        await this.server.start();
        this.updateStatusBar(`JHOLA: Ready :${this.server.getPort()}`);
      } catch (err) {
        this.updateStatusBar("JHOLA: Port busy");
        console.error("JHOLA failed to start LAN server:", err);
      }
    } else {
      this.updateStatusBar("JHOLA: Idle");
    }

    this.restartAutoSyncTimer();
  }

  public onunload(): void {
    if (this.autoSyncTimer !== null) window.clearInterval(this.autoSyncTimer);
    if (this.debounceSyncTimer !== null) window.clearTimeout(this.debounceSyncTimer);
    if (this.server) void this.server.stop();
  }

  public async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Partial<JholaSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved || {});
    let dirty = false;
    if (!this.settings.deviceId) {
      this.settings.deviceId = generateDeviceId();
      dirty = true;
    }
    if (!this.settings.serverToken) {
      this.settings.serverToken = generateToken();
      dirty = true;
    }
    if (!this.settings.serverKey) {
      this.settings.serverKey = generateKeyBase64();
      dirty = true;
    }
    if (dirty) {
      await this.saveSettings();
    }
  }

  public async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  public async rotateKeys(): Promise<void> {
    this.settings.serverToken = generateToken();
    this.settings.serverKey = generateKeyBase64();
    await this.saveSettings();
  }

  public updateStatusBar(text: string): void {
    if (this.statusBarEl) {
      this.statusBarEl.setText(text);
    }
  }

  public restartAutoSyncTimer(): void {
    if (this.autoSyncTimer !== null) {
      window.clearInterval(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
    if (this.settings.autoSyncEnabled && this.settings.pairedHost && this.settings.autoSyncIntervalSec >= 5) {
      this.autoSyncTimer = window.setInterval(() => {
        if (!this.syncEngine.isSyncing()) {
          void this.syncEngine.syncNow().catch(() => {
            // Silent background retry when off-LAN
          });
        }
      }, this.settings.autoSyncIntervalSec * 1000);
    }
  }

  private scheduleDebouncedSync(): void {
    if (this.debounceSyncTimer !== null) window.clearTimeout(this.debounceSyncTimer);
    this.debounceSyncTimer = window.setTimeout(() => {
      if (!this.syncEngine.isSyncing() && this.settings.pairedHost) {
        void this.syncEngine.syncNow().catch(() => {});
      }
    }, 1500);
  }

  public async triggerManualSync(): Promise<void> {
    if (!this.settings.pairedHost) {
      new JholaQrModal(this.app, this).open();
      return;
    }
    try {
      new Notice("JHOLA: Syncing...");
      const res = await this.syncEngine.syncNow();
      new Notice(`JHOLA: ${res.message}`);
    } catch (err) {
      new Notice(`JHOLA Sync Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

class JholaSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: JholaPlugin) {
    super(app, plugin);
  }

  public display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName("Instant QR mobile vault sync").setHeading();

    new Setting(containerEl)
      .setName("Open QR Pairing & Sync Center")
      .setDesc("Display the Laptop QR code or pair/sync from Mobile Obsidian.")
      .addButton((btn) =>
        btn
          .setButtonText("Open JHOLA QR")
          .setCta()
          .onClick(() => new JholaQrModal(this.app, this.plugin).open())
      );

    if (Platform.isDesktopApp) {
      new Setting(containerEl)
        .setName("Desktop LAN Server Port")
        .setDesc("Local TCP port for this vault (default: 27125). Auto-assigns a free port if another open vault is using it.")
        .addText((text) =>
          text.setValue(String(this.plugin.settings.port)).onChange(async (val) => {
            const parsed = parseInt(val, 10);
            if (!isNaN(parsed) && parsed >= 1024 && parsed <= 65535) {
              this.plugin.settings.port = parsed;
              await this.plugin.saveSettings();
            }
          })
        );

      new Setting(containerEl)
        .setName("Auto-start LAN Server on Desktop")
        .setDesc("Automatically start listening for your paired phone when Obsidian opens.")
        .addToggle((toggle) =>
          toggle.setValue(this.plugin.settings.autoStartServer).onChange(async (v) => {
            this.plugin.settings.autoStartServer = v;
            await this.plugin.saveSettings();
          })
        );
    }

    new Setting(containerEl)
      .setName("Sync configuration folder & plugins")
      .setDesc("Sync themes, snippets, and community plugins (always excludes workspace.json & device-local state).")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncDotObsidian).onChange(async (v) => {
          this.plugin.settings.syncDotObsidian = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Auto-Sync on Changes & Interval")
      .setDesc("Automatically delta-sync when notes change on a paired mobile device.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoSyncEnabled).onChange(async (v) => {
          this.plugin.settings.autoSyncEnabled = v;
          await this.plugin.saveSettings();
          this.plugin.restartAutoSyncTimer();
        })
      );

    new Setting(containerEl)
      .setName("Auto-Sync Interval (seconds)")
      .setDesc("Minimum 5 seconds.")
      .addText((text) =>
        text.setValue(String(this.plugin.settings.autoSyncIntervalSec)).onChange(async (val) => {
          const parsed = parseInt(val, 10);
          if (!isNaN(parsed) && parsed >= 5) {
            this.plugin.settings.autoSyncIntervalSec = parsed;
            await this.plugin.saveSettings();
            this.plugin.restartAutoSyncTimer();
          }
        })
      );

    new Setting(containerEl)
      .setName("Excluded Folders / Paths")
      .setDesc("One path per line to exclude from sync.")
      .addTextArea((area) =>
        area
          .setPlaceholder("private-temp\nlarge-videos")
          .setValue(this.plugin.settings.excludedPaths.join("\n"))
          .onChange(async (val) => {
            this.plugin.settings.excludedPaths = val
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
          })
      );
  }
}
