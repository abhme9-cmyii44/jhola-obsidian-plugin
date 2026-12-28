import { App, normalizePath, requestUrl } from "obsidian";
import { JholaSettings, PairedHostConfig, PairingPayload, SyncManifest, SyncProgress } from "./types";
import { VaultScanner } from "./scanner";
import { decryptBytes, decryptJson, encryptBytes, encryptJson, fromBase64Url } from "./crypto";

export class JholaSyncEngine {
  private syncing = false;
  private suppressedPaths = new Map<string, number>();

  constructor(
    private app: App,
    private scanner: VaultScanner,
    private getSettings: () => JholaSettings,
    private saveSettings: () => Promise<void>
  ) {}

  public isSyncing(): boolean {
    return this.syncing;
  }

  public markSuppressed(path: string, ttlMs = 4000): void {
    this.suppressedPaths.set(normalizePath(path), Date.now() + ttlMs);
  }

  public isSuppressed(path: string): boolean {
    const norm = normalizePath(path);
    const exp = this.suppressedPaths.get(norm);
    if (!exp) return false;
    if (Date.now() > exp) {
      this.suppressedPaths.delete(norm);
      return false;
    }
    return true;
  }

  public async resolvePairingInput(rawInput: string): Promise<PairingPayload> {
    const trimmed = rawInput.trim();

    // New short direct Obsidian URI: obsidian://jhola?h=10.148.6.176:27125&t=<token>
    const hMatch = trimmed.match(/[?&]h=([^&]+)/);
    const tMatch = trimmed.match(/[?&]t=([^&]+)/);
    if (hMatch && tMatch) {
      const hostRaw = decodeURIComponent(hMatch[1]).replace(/\/+$/, "");
      const token = decodeURIComponent(tMatch[1]);
      const baseUrl = hostRaw.startsWith("http://") || hostRaw.startsWith("https://") ? hostRaw : `http://${hostRaw}`;
      const resp = await requestUrl({
        url: `${baseUrl}/jhola/pair`,
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        throw: false,
      });
      if (resp.status === 401) {
        throw new Error(
          `Unauthorized (401) from ${baseUrl} — token mismatch. Another Desktop vault may be using this port or keys were rotated. Re-open JHOLA QR on the target Desktop vault and try again.`
        );
      }
      if (resp.status !== 200) {
        throw new Error(`Desktop JHOLA host (${baseUrl}) returned status ${resp.status}.`);
      }
      const parsed = resp.json as PairingPayload;
      if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.urls) || !parsed.key) {
        throw new Error("Desktop JHOLA host returned an invalid pairing response.");
      }
      if (!parsed.urls.includes(baseUrl)) {
        parsed.urls.unshift(baseUrl);
      }
      return parsed;
    }

    // Legacy base64url payload: obsidian://jhola-pair?d=<base64url>
    let encoded = trimmed;
    const match = trimmed.match(/[?&]d=([A-Za-z0-9_-]+)/);
    if (match) {
      encoded = match[1];
    }
    const jsonStr = fromBase64Url(encoded);
    const parsed = JSON.parse(jsonStr) as PairingPayload;
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.urls) || parsed.urls.length === 0 || !parsed.token || !parsed.key) {
      throw new Error("Invalid JHOLA pairing QR/link payload.");
    }
    return parsed;
  }

  /**
   * Races all candidate LAN URLs in parallel and locks onto the fastest responding host in milliseconds.
   */
  public async raceFastestHost(urls: string[], token: string): Promise<{ url: string; latencyMs: number; vaultName: string }> {
    const attempts = urls.map(async (url) => {
      const start = performance.now();
      const resp = await requestUrl({
        url: `${url.replace(/\/+$/, "")}/jhola/ping`,
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        throw: false,
      });
      const pingData = resp.status === 200 ? (resp.json as { ok?: boolean; vaultName?: string } | null) : null;
      if (resp.status === 401) {
        throw new Error(`Host ${url} returned 401 Unauthorized (token mismatch — ensure the target Desktop vault is open and re-pair if needed)`);
      }
      if (resp.status !== 200 || !pingData?.ok) {
        throw new Error(`Host ${url} returned status ${resp.status}`);
      }
      return {
        url: url.replace(/\/+$/, ""),
        latencyMs: Math.max(1, Math.round(performance.now() - start)),
        vaultName: String(pingData.vaultName || "Desktop Vault"),
      };
    });

    return new Promise((resolve, reject) => {
      let failed = 0;
      const errors: string[] = [];
      let settled = false;
      for (const p of attempts) {
        p.then((res) => {
          if (!settled) {
            settled = true;
            resolve(res);
          }
        }).catch((err) => {
          failed++;
          errors.push(err instanceof Error ? err.message : String(err));
          if (failed === attempts.length && !settled) {
            reject(new Error(`Could not reach Desktop JHOLA server on LAN. Ensure both devices are on the same Wi-Fi/hotspot. (${errors.join("; ")})`));
          }
        });
      }
    });
  }

  public async pairFromPayload(payload: PairingPayload): Promise<{ host: PairedHostConfig; latencyMs: number }> {
    const fastest = await this.raceFastestHost(payload.urls, payload.token);
    const host: PairedHostConfig = {
      url: fastest.url,
      urls: payload.urls,
      token: payload.token,
      key: payload.key,
      vault: payload.vault || fastest.vaultName,
      deviceId: payload.deviceId,
      pairedAt: Date.now(),
    };
    const settings = this.getSettings();
    const prevHost = settings.pairedHost;
    if (prevHost && (prevHost.deviceId !== host.deviceId || prevHost.vault !== host.vault)) {
      settings.syncState = {};
    }
    settings.pairedHost = host;
    await this.saveSettings();
    return { host, latencyMs: fastest.latencyMs };
  }

  private async ensureParentFolders(filePath: string): Promise<void> {
    const norm = normalizePath(filePath);
    const parts = norm.split("/");
    if (parts.length <= 1) return;
    let cur = "";
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      if (!(await this.app.vault.adapter.exists(cur))) {
        await this.app.vault.adapter.mkdir(cur);
      }
    }
  }

  private buildConflictPath(originalPath: string): string {
    const d = new Date();
    const stamp =
      d.getFullYear().toString() +
      String(d.getMonth() + 1).padStart(2, "0") +
      String(d.getDate()).padStart(2, "0") +
      "-" +
      String(d.getHours()).padStart(2, "0") +
      String(d.getMinutes()).padStart(2, "0") +
      String(d.getSeconds()).padStart(2, "0");
    const dot = originalPath.lastIndexOf(".");
    if (dot > originalPath.lastIndexOf("/")) {
      return `${originalPath.slice(0, dot)}.conflict-${stamp}${originalPath.slice(dot)}`;
    }
    return `${originalPath}.conflict-${stamp}`;
  }

  private async pullFile(host: PairedHostConfig, path: string): Promise<void> {
    const encReq = await encryptJson({ path }, host.key);
    const resp = await requestUrl({
      url: `${host.url}/jhola/file/get`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${host.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ payload: encReq }),
    });
    const plain = await decryptBytes(new Uint8Array(resp.arrayBuffer), host.key);
    this.markSuppressed(path);
    await this.ensureParentFolders(path);
    const copy = new Uint8Array(plain.byteLength);
    copy.set(plain);
    await this.app.vault.adapter.writeBinary(path, copy.buffer);
    this.scanner.invalidate(path);
  }

  private async pushFile(host: PairedHostConfig, path: string, mtime: number): Promise<void> {
    const bin = await this.app.vault.adapter.readBinary(path);
    const encHeader = await encryptBytes(new TextEncoder().encode(JSON.stringify({ path, mtime })), host.key);
    const encFile = await encryptBytes(new Uint8Array(bin), host.key);

    const frame = new Uint8Array(4 + encHeader.byteLength + encFile.byteLength);
    new DataView(frame.buffer).setUint32(0, encHeader.byteLength, false);
    frame.set(encHeader, 4);
    frame.set(encFile, 4 + encHeader.byteLength);

    await requestUrl({
      url: `${host.url}/jhola/file/put`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${host.token}`,
        "Content-Type": "application/octet-stream",
      },
      body: frame.buffer,
    });
  }

  private async deleteRemoteFile(host: PairedHostConfig, path: string): Promise<void> {
    const encReq = await encryptJson({ path }, host.key);
    await requestUrl({
      url: `${host.url}/jhola/file/delete`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${host.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ payload: encReq }),
    });
  }

  public async syncNow(onProgress?: (p: SyncProgress) => void): Promise<SyncProgress> {
    if (this.syncing) {
      return { phase: "syncing", message: "Sync already in progress.", pulled: 0, pushed: 0, deleted: 0, conflicts: 0 };
    }

    const settings = this.getSettings();
    const host = settings.pairedHost;
    if (!host) {
      throw new Error("Not paired with a Desktop JHOLA host yet. Scan the QR code first.");
    }

    this.syncing = true;
    const progress: SyncProgress = {
      phase: "connecting",
      message: "Connecting to Desktop JHOLA host...",
      pulled: 0,
      pushed: 0,
      deleted: 0,
      conflicts: 0,
    };
    onProgress?.(progress);

    try {
      // 1. Re-verify fastest reachable URL (handles DHCP IP changes seamlessly)
      const candidates = Array.from(new Set([host.url, ...(host.urls || [])]));
      const active = await this.raceFastestHost(candidates, host.token);
      host.url = active.url;
      progress.latencyMs = active.latencyMs;

      // 2. Fetch encrypted remote manifest + scan local vault in parallel
      progress.phase = "scanning";
      progress.message = `Connected in ${active.latencyMs}ms — scanning vault deltas...`;
      onProgress?.(progress);

      const [manifestResp, localFiles] = await Promise.all([
        requestUrl({
          url: `${host.url}/jhola/manifest`,
          method: "GET",
          headers: { Authorization: `Bearer ${host.token}` },
        }),
        this.scanner.scanAllFiles(settings),
      ]);

      const manifestJson = manifestResp.json as { payload: string };
      const remoteManifest = await decryptJson<SyncManifest>(manifestJson.payload, host.key);
      const remoteFiles = remoteManifest.files;
      const baseState = settings.syncState || {};
      const isFirstSync = Object.keys(baseState).length === 0;

      // 3. Compute 3-way sync plan (zero data loss)
      const allPaths = new Set<string>([
        ...Object.keys(localFiles),
        ...Object.keys(remoteFiles),
        ...Object.keys(baseState),
      ]);

      type Action =
        | { type: "pull"; path: string }
        | { type: "push"; path: string; mtime: number }
        | { type: "delete_local"; path: string }
        | { type: "delete_remote"; path: string }
        | { type: "conflict"; path: string; mtime: number };

      const actions: Action[] = [];

      for (const path of allPaths) {
        if (this.scanner.isExcluded(path, settings)) continue;

        const local = localFiles[path];
        const remote = remoteFiles[path] && !remoteFiles[path].deleted ? remoteFiles[path] : undefined;
        const remoteTombstone = remoteFiles[path]?.deleted === true;
        const base = baseState[path];

        if (local && remote) {
          if (local.hash === remote.hash) continue; // Identical!
          if (!base || isFirstSync) {
            // Both exist on first sync with different content -> preserve both!
            actions.push({ type: "conflict", path, mtime: local.mtime });
          } else if (local.hash === base.hash && remote.hash !== base.hash) {
            actions.push({ type: "pull", path });
          } else if (remote.hash === base.hash && local.hash !== base.hash) {
            actions.push({ type: "push", path, mtime: local.mtime });
          } else {
            actions.push({ type: "conflict", path, mtime: local.mtime });
          }
        } else if (!local && remote) {
          if (!isFirstSync && base && base.hash === remote.hash) {
            // Deleted locally since last sync -> propagate delete to remote
            actions.push({ type: "delete_remote", path });
          } else {
            actions.push({ type: "pull", path });
          }
        } else if (local && !remote) {
          if (!isFirstSync && (remoteTombstone || (base && base.hash === local.hash))) {
            // Deleted on remote since last sync -> delete locally
            actions.push({ type: "delete_local", path });
          } else {
            // New local file (or first sync merge) -> push to remote
            actions.push({ type: "push", path, mtime: local.mtime });
          }
        }
      }

      // 4. Execute actions with bounded concurrency (4 parallel transfers)
      progress.phase = "syncing";
      progress.message = actions.length === 0 ? "Vault is already up to date!" : `Syncing ${actions.length} change(s)...`;
      onProgress?.(progress);

      const CONCURRENCY = 4;
      for (let i = 0; i < actions.length; i += CONCURRENCY) {
        const batch = actions.slice(i, i + CONCURRENCY);
        await Promise.all(
          batch.map(async (act) => {
            if (act.type === "pull") {
              await this.pullFile(host, act.path);
              progress.pulled++;
            } else if (act.type === "push") {
              await this.pushFile(host, act.path, act.mtime);
              progress.pushed++;
            } else if (act.type === "delete_local") {
              this.markSuppressed(act.path);
              if (await this.app.vault.adapter.exists(act.path)) {
                await this.app.vault.adapter.remove(act.path);
              }
              this.scanner.invalidate(act.path);
              progress.deleted++;
            } else if (act.type === "delete_remote") {
              await this.deleteRemoteFile(host, act.path);
              progress.deleted++;
            } else if (act.type === "conflict") {
              // Save local copy as .conflict-YYYYMMDD-HHmmss before pulling remote, then push conflict copy
              const conflictPath = this.buildConflictPath(act.path);
              const localBin = await this.app.vault.adapter.readBinary(act.path);
              this.markSuppressed(conflictPath);
              await this.ensureParentFolders(conflictPath);
              await this.app.vault.adapter.writeBinary(conflictPath, localBin);
              await this.pullFile(host, act.path);
              await this.pushFile(host, conflictPath, Date.now());
              progress.conflicts++;
              progress.pulled++;
            }
          })
        );
        onProgress?.({ ...progress });
      }

      // 5. Persist new sync state snapshot
      const finalLocal = await this.scanner.scanAllFiles(settings);
      settings.syncState = finalLocal;
      await this.saveSettings();

      progress.phase = "done";
      progress.message = `Synced in ${active.latencyMs}ms — ↓${progress.pulled} pulled · ↑${progress.pushed} pushed · ✕${progress.deleted} deleted${progress.conflicts ? ` · ⚠${progress.conflicts} conflicts preserved` : ""}`;
      onProgress?.(progress);
      return progress;
    } catch (err) {
      progress.phase = "error";
      progress.message = err instanceof Error ? err.message : String(err);
      onProgress?.(progress);
      throw err;
    } finally {
      this.syncing = false;
    }
  }
}
