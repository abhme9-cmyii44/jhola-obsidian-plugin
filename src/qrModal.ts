import { App, Modal, Notice, Platform } from "obsidian";
// Import QR core + SVG renderer directly so canvas renderer (document.createElement) is not bundled.
// eslint-disable-next-line @typescript-eslint/no-var-requires
import QRCodeCore from "qrcode/lib/core/qrcode";
// eslint-disable-next-line @typescript-eslint/no-var-requires
import SvgTagRenderer from "qrcode/lib/renderer/svg-tag";
import jsQR from "jsqr";
import type JholaPlugin from "./main";

export class JholaQrModal extends Modal {
  private activeTab: "host" | "connect";
  private videoStream: MediaStream | null = null;
  private scanRaf: number | null = null;

  constructor(app: App, private plugin: JholaPlugin, initialTab?: "host" | "connect") {
    super(app);
    this.activeTab = initialTab ?? (Platform.isDesktopApp ? "host" : "connect");
  }

  public async onOpen(): Promise<void> {
    await this.render();
  }

  public onClose(): void {
    this.stopCamera();
    this.contentEl.empty();
  }

  private stopCamera(): void {
    if (this.scanRaf !== null) {
      window.cancelAnimationFrame(this.scanRaf);
      this.scanRaf = null;
    }
    if (this.videoStream) {
      for (const t of this.videoStream.getTracks()) t.stop();
      this.videoStream = null;
    }
  }

  private async render(): Promise<void> {
    this.stopCamera();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("jhola-modal");

    const header = contentEl.createDiv({ cls: "jhola-header" });
    header.createEl("h2", { text: "Jhola: QR Phone Sync" });
    header.createEl("p", {
      cls: "jhola-subtitle",
      text: "Sync your notes directly between your computer and phone over Wi-Fi. Private, encrypted, and no cloud needed.",
    });

    const tabs = contentEl.createDiv({ cls: "jhola-tabs" });
    const hostBtn = tabs.createEl("button", {
      text: "Laptop QR (Host)",
      cls: this.activeTab === "host" ? "jhola-tab is-active" : "jhola-tab",
    });
    const connectBtn = tabs.createEl("button", {
      text: "Mobile Scan QR",
      cls: this.activeTab === "connect" ? "jhola-tab is-active" : "jhola-tab",
    });

    hostBtn.onclick = () => {
      this.activeTab = "host";
      void this.render();
    };
    connectBtn.onclick = () => {
      this.activeTab = "connect";
      void this.render();
    };

    const body = contentEl.createDiv({ cls: "jhola-body" });
    if (this.activeTab === "host") {
      await this.renderHostTab(body);
    } else {
      await this.renderConnectTab(body);
    }
  }

  private async renderHostTab(container: HTMLElement): Promise<void> {
    if (!Platform.isDesktopApp) {
      container.createEl("p", {
        cls: "jhola-note",
        text: "Host QR mode runs on Laptop/Desktop Obsidian. Switch to 'Mobile Scan QR' to scan your laptop's QR code.",
      });
      return;
    }

    if (!this.plugin.server.isRunning()) {
      try {
        await this.plugin.server.start();
      } catch (err) {
        container.createEl("p", {
          cls: "jhola-error",
          text: `Failed to start LAN server on port ${this.plugin.settings.port}: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
    }

    const urls = await this.plugin.server.getLanUrls();
    if (urls.length === 0) {
      container.createEl("p", {
        cls: "jhola-error",
        text: "No active LAN IPv4 address found. Connect your laptop to Wi-Fi or hotspot and try again.",
      });
      return;
    }

    const hostPort = urls[0].replace(/^https?:\/\//, "");
    const shortDirectUri = `obsidian://jhola?h=${encodeURIComponent(hostPort)}&t=${encodeURIComponent(this.plugin.settings.serverToken)}`;

    const badge = container.createDiv({ cls: "jhola-status-badge is-online" });
    badge.setText(`● Ready to connect: ${this.app.vault.getName()} (${hostPort})`);

    const qrWrap = container.createDiv({ cls: "jhola-qr-wrap" });
    try {
      const qrData = QRCodeCore.create(shortDirectUri, {});
      const svg = SvgTagRenderer.render(qrData, {
        margin: 2,
        width: 260,
        color: { dark: "#000000", light: "#ffffff" },
      });
      const parsedSvg = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
      qrWrap.appendChild(document.importNode(parsedSvg, true));
    } catch (err) {
      qrWrap.setText(`QR generation error: ${err instanceof Error ? err.message : String(err)}`);
    }

    container.createEl("p", {
      cls: "jhola-hint",
      text: "Scan with your phone's Camera app (once JHOLA is enabled in Mobile Obsidian), OR inside Mobile Obsidian → JHOLA → 'Scan QR (Camera Photo / Image)' or paste the Direct Pairing URI.",
    });

    const actions = container.createDiv({ cls: "jhola-actions" });
    const copyBtn = actions.createEl("button", { text: "Copy Direct Pairing URI", cls: "mod-cta" });
    copyBtn.onclick = async () => {
      await navigator.clipboard.writeText(shortDirectUri);
      new Notice("JHOLA Direct Pairing URI copied!");
    };

    const regenBtn = actions.createEl("button", { text: "Rotate Keys & QR" });
    regenBtn.onclick = async () => {
      await this.plugin.rotateKeys();
      new Notice("JHOLA encryption key & session token rotated.");
      await this.render();
    };
  }

  private async renderConnectTab(container: HTMLElement): Promise<void> {
    const paired = this.plugin.settings.pairedHost;
    if (paired) {
      const card = container.createDiv({ cls: "jhola-paired-card" });
      card.createEl("div", {
        cls: "jhola-status-badge is-online",
        text: `● Paired with ${paired.vault} (${paired.url})`,
      });

      const statusEl = card.createEl("p", { cls: "jhola-hint", text: "Ready for instant millisecond delta sync." });
      const row = card.createDiv({ cls: "jhola-actions" });
      const syncBtn = row.createEl("button", { text: "Sync Now", cls: "mod-cta" });
      syncBtn.onclick = async () => {
        syncBtn.disabled = true;
        try {
          const res = await this.plugin.syncEngine.syncNow((p) => {
            statusEl.setText(p.message);
          });
          new Notice(`JHOLA: ${res.message}`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          statusEl.setText(`Error: ${msg}`);
          new Notice(`JHOLA Sync Error: ${msg}`);
        } finally {
          syncBtn.disabled = false;
        }
      };

      const unpairBtn = row.createEl("button", { text: "Unpair" });
      unpairBtn.onclick = async () => {
        this.plugin.settings.pairedHost = null;
        await this.plugin.saveSettings();
        new Notice("Unpaired from Desktop host.");
        await this.render();
      };
    }

    const scanSec = container.createDiv({ cls: "jhola-section" });
    scanSec.createEl("h4", { text: "Direct QR Connect (Inside Obsidian)" });

    const btnRow = scanSec.createDiv({ cls: "jhola-actions" });
    const photoScanBtn = btnRow.createEl("button", {
      text: "Scan QR (Camera Photo / Image)",
      cls: "mod-cta",
    });
    const camBtn = btnRow.createEl("button", { text: "Live Camera Scan" });
    const camStatus = scanSec.createEl("p", {
      cls: "jhola-hint",
      text: "Tap 'Scan QR (Camera Photo / Image)' to use your phone's native camera (works on Android & iOS without requiring Obsidian camera permission), or paste the pairing URI below.",
    });
    const videoWrap = scanSec.createDiv({ cls: "jhola-video-wrap" });

    const fileInput = scanSec.createEl("input", {
      type: "file",
      attr: {
        accept: "image/*",
        capture: "environment",
        style: "display:none",
      },
    });

    const input = scanSec.createEl("input", {
      type: "text",
      placeholder: "Or paste obsidian://jhola?h=...&t=... here",
      cls: "jhola-input",
    });
    const pairBtn = scanSec.createEl("button", { text: "Connect & Sync" });

    const doPair = async (raw: string) => {
      try {
        camStatus.setText("Handshaking over LAN...");
        const payload = await this.plugin.syncEngine.resolvePairingInput(raw);
        const { latencyMs } = await this.plugin.syncEngine.pairFromPayload(payload);
        new Notice(`JHOLA paired with ${payload.vault} in ${latencyMs}ms! Syncing...`);
        const res = await this.plugin.syncEngine.syncNow((p) => {
          camStatus.setText(p.message);
        });
        new Notice(`JHOLA: ${res.message}`);
        await this.render();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        camStatus.setText(`Error: ${msg}`);
        new Notice(`JHOLA Pairing Failed: ${msg}`);
      }
    };

    pairBtn.onclick = () => {
      if (!input.value.trim()) {
        new Notice("Paste a JHOLA pairing URI first.");
        return;
      }
      void doPair(input.value);
    };

    photoScanBtn.onclick = () => {
      this.stopCamera();
      videoWrap.empty();
      fileInput.value = "";
      fileInput.click();
    };

    fileInput.onchange = async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      camStatus.setText("Decoding QR code from image...");
      try {
        const decodedText = await this.decodeQrFromImageFile(file);
        if (!decodedText) {
          camStatus.setText("No QR code found in that image. Try taking a closer, clearer photo or paste the Pairing URI below.");
          return;
        }
        await doPair(decodedText);
      } catch (err) {
        camStatus.setText(`Image QR scan error: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    camBtn.onclick = async () => {
      this.stopCamera();
      videoWrap.empty();

      if (!navigator.mediaDevices?.getUserMedia) {
        camStatus.setText("Live camera API unavailable here. Use 'Scan QR (Camera Photo / Image)' above or paste the pairing URI below.");
        return;
      }

      try {
        this.videoStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
        const video = videoWrap.createEl("video", { cls: "jhola-video" });
        video.srcObject = this.videoStream;
        video.setAttribute("playsinline", "true");
        video.muted = true;
        await video.play();
        camStatus.setText("Point camera at Laptop JHOLA QR code...");

        const canvas = createEl("canvas");
        const ctx = canvas.getContext("2d", { willReadFrequently: true });

        const tick = () => {
          if (!this.videoStream) return;
          if (video.readyState === video.HAVE_ENOUGH_DATA && ctx) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const decoded = jsQR(imgData.data, imgData.width, imgData.height, { inversionAttempts: "attemptBoth" });
            if (decoded && decoded.data) {
              this.stopCamera();
              videoWrap.empty();
              void doPair(decoded.data);
              return;
            }
          }
          this.scanRaf = window.requestAnimationFrame(tick);
        };
        this.scanRaf = window.requestAnimationFrame(tick);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const name = err instanceof Error ? err.name : "";
        if (name === "NotAllowedError" || /permission|denied|not allowed/i.test(msg)) {
          camStatus.setText(
            "Obsidian Mobile doesn't request OS camera permission for live video. Tap 'Scan QR (Camera Photo / Image)' above, scan with your phone's regular Camera app, or paste the Pairing URI below."
          );
        } else {
          camStatus.setText(`Camera error: ${msg}. Try 'Scan QR (Camera Photo / Image)' above or paste the Pairing URI below.`);
        }
      }
    };
  }

  private async decodeQrFromImageFile(file: File): Promise<string | null> {
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("Could not load selected image."));
        el.src = objectUrl;
      });

      const maxDim = 1600;
      let width = img.naturalWidth || img.width;
      let height = img.naturalHeight || img.height;
      if (width > maxDim || height > maxDim) {
        const scale = maxDim / Math.max(width, height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }

      const canvas = createEl("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, width, height);
      const imgData = ctx.getImageData(0, 0, width, height);
      const decoded = jsQR(imgData.data, imgData.width, imgData.height, { inversionAttempts: "attemptBoth" });
      return decoded?.data || null;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }
}
