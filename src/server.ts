import { App, Platform, normalizePath } from "obsidian";
import { DEFAULT_SETTINGS, JholaSettings, PairingPayload, SyncManifest } from "./types";
import { VaultScanner } from "./scanner";
import { decryptBytes, decryptJson, encryptBytes, encryptJson, generateDeviceId, toBase64Url } from "./crypto";
import { buildZip, ZipInputFile } from "./zip";

interface HttpRequest {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  on(event: "data", listener: (chunk: Uint8Array) => void): void;
  on(event: "end", listener: () => void): void;
  on(event: "error", listener: (err: Error) => void): void;
}

interface HttpResponse {
  setHeader(name: string, value: string): void;
  writeHead(statusCode: number, headers?: Record<string, string>): void;
  end(data?: string | Uint8Array): void;
}

interface HttpServer {
  once(event: "error", listener: (err: Error) => void): void;
  removeAllListeners?(event?: string): void;
  address(): { port: number } | string | null;
  listen(port: number, hostname: string, callback: () => void): void;
  close(callback: () => void): void;
}

interface NodeOsModule {
  networkInterfaces(): Record<string, Array<{ family: string; internal: boolean; address: string }> | undefined>;
}

interface NodeHttpModule {
  createServer(handler: (req: HttpRequest, res: HttpResponse) => void): HttpServer;
}

function loadNodeModule<T>(name: string): T {
  const req = (window as unknown as { require?: (id: string) => T }).require;
  if (!req) {
    throw new Error(`Node module "${name}" is unavailable on this platform.`);
  }
  return req(name);
}

export class JholaLanServer {
  private server: HttpServer | null = null;
  private runningPort = 0;

  constructor(
    private app: App,
    private scanner: VaultScanner,
    private getSettings: () => JholaSettings,
    private markSuppressed: (path: string) => void,
    private onRemoteWrite: () => void,
    private onPortSelected?: (port: number) => Promise<void> | void
  ) {}

  public isRunning(): boolean {
    return this.server !== null && this.runningPort > 0;
  }

  public getPort(): number {
    return this.runningPort;
  }

  public async getLanUrls(): Promise<string[]> {
    if (!Platform.isDesktop) return [];
    const os = loadNodeModule<NodeOsModule>("os");
    const interfaces = os.networkInterfaces();
    const candidates: { ip: string; priority: number }[] = [];

    for (const [name, addrs] of Object.entries(interfaces)) {
      if (!addrs) continue;
      for (const addr of addrs) {
        if (addr.family !== "IPv4" || addr.internal) continue;
        const ip = addr.address;
        // Skip link-local 169.254.x.x
        if (ip.startsWith("169.254.")) continue;
        let priority = 10;
        const lower = name.toLowerCase();
        if (lower.includes("wi-fi") || lower.includes("wlan") || lower.includes("ethernet")) {
          priority = 1;
        } else if (ip.startsWith("192.168.")) {
          priority = 2;
        } else if (ip.startsWith("10.")) {
          priority = 3;
        } else if (lower.includes("vethernet") || lower.includes("wsl") || lower.includes("docker") || lower.includes("virtual")) {
          priority = 99;
        }
        candidates.push({ ip, priority });
      }
    }

    candidates.sort((a, b) => a.priority - b.priority);
    const port = this.runningPort || this.getSettings().port;
    return candidates.slice(0, 5).map((c) => `http://${c.ip}:${port}`);
  }

  public async start(): Promise<void> {
    if (!Platform.isDesktop) return;
    if (this.isRunning()) return;

    const http = loadNodeModule<NodeHttpModule>("http");
    const basePort = this.getSettings().port || DEFAULT_SETTINGS.port;

    // Try the configured port first, then auto-increment up to +50 for multi-vault support,
    // falling back to an OS-assigned ephemeral port (0) if all 51 ports are busy.
    const candidates: number[] = [];
    for (let offset = 0; offset <= 50; offset++) {
      const p = basePort + offset;
      if (p >= 1024 && p <= 65535) candidates.push(p);
    }
    candidates.push(0);

    let lastErr: Error | null = null;

    for (const candidatePort of candidates) {
      const srv = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });

      try {
        const boundPort = await new Promise<number>((resolve, reject) => {
          srv.once("error", (err) => {
            try {
              srv.close(() => {});
            } catch {
              // Ignore close error on failed bind
            }
            reject(err);
          });
          srv.listen(candidatePort, "0.0.0.0", () => {
            const addr = srv.address();
            const actualPort = typeof addr === "object" && addr && typeof addr.port === "number" ? addr.port : candidatePort;
            resolve(actualPort);
          });
        });

        this.server = srv;
        this.runningPort = boundPort;

        if (boundPort !== basePort && this.onPortSelected) {
          await this.onPortSelected(boundPort);
        }
        return;
      } catch (err) {
        const e = err as Error & { code?: string };
        lastErr = e;
        if (e.code === "EADDRINUSE") {
          continue;
        }
        this.server = null;
        this.runningPort = 0;
        throw e;
      }
    }

    this.server = null;
    this.runningPort = 0;
    throw lastErr || new Error(`Failed to bind JHOLA LAN server starting at port ${basePort}.`);
  }

  public async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.runningPort = 0;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private setCors(res: HttpResponse): void {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  }

  private sendJson(res: HttpResponse, status: number, body: unknown): void {
    this.setCors(res);
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  }

  private readBody(req: HttpRequest): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      const chunks: Uint8Array[] = [];
      let total = 0;
      req.on("data", (c: Uint8Array) => {
        chunks.push(c);
        total += c.byteLength;
      });
      req.on("end", () => {
        const out = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          out.set(chunk, offset);
          offset += chunk.byteLength;
        }
        resolve(out);
      });
      req.on("error", reject);
    });
  }

  private isSafePath(p: string): boolean {
    if (!p || p.includes("..") || p.startsWith("/") || p.startsWith("\\") || p.includes("\0")) {
      return false;
    }
    return true;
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

  private async handleRequest(req: HttpRequest, res: HttpResponse): Promise<void> {
    try {
      this.setCors(res);
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      const settings = this.getSettings();
      const rawUrl = req.url || "";
      const [urlPath, queryStr = ""] = rawUrl.split("?");
      const query = new URLSearchParams(queryStr);

      // Browser-friendly Mobile Setup & Plugin Transfer endpoints (authenticated via ?t=<token>)
      if (req.method === "GET" && urlPath === "/jhola/setup") {
        if (query.get("t") !== settings.serverToken) {
          this.sendJson(res, 401, { error: "Unauthorized — scan a fresh QR code from Laptop JHOLA." });
          return;
        }
        const urls = await this.getLanUrls();
        const payload: PairingPayload = {
          v: 1,
          urls,
          token: settings.serverToken,
          key: settings.serverKey,
          vault: this.app.vault.getName(),
          deviceId: settings.deviceId,
        };
        const pairUri = `obsidian://jhola-pair?d=${toBase64Url(JSON.stringify(payload))}`;
        const html = this.buildSetupHtml(this.app.vault.getName(), pairUri, settings.serverToken);
        this.setCors(res);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }

      if (req.method === "GET" && urlPath.startsWith("/jhola/plugin-file/")) {
        if (query.get("t") !== settings.serverToken) {
          this.sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        const fileName = urlPath.slice("/jhola/plugin-file/".length);
        if (!["main.js", "manifest.json", "styles.css"].includes(fileName)) {
          this.sendJson(res, 404, { error: "Not found" });
          return;
        }
        const pluginRelPath = normalizePath(`${this.app.vault.configDir}/plugins/jhola/${fileName}`);
        const bin = await this.app.vault.adapter.readBinary(pluginRelPath);
        this.setCors(res);
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${fileName}"`,
        });
        res.end(new Uint8Array(bin));
        return;
      }

      // 1-Tap Full Vault ZIP with JHOLA Pre-Installed & Pre-Paired for Mobile Obsidian!
      if (req.method === "GET" && urlPath === "/jhola/vault.zip") {
        if (query.get("t") !== settings.serverToken) {
          this.sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        const allFiles = await this.scanner.scanAllFiles(settings);
        const zipItems: ZipInputFile[] = [];
        const vaultRoot = this.app.vault.getName().replace(/[^a-zA-Z0-9._-]/g, "_") || "JHOLA-Vault";

        for (const entry of Object.values(allFiles)) {
          try {
            const bin = await this.app.vault.adapter.readBinary(entry.path);
            zipItems.push({ name: `${vaultRoot}/${entry.path}`, data: new Uint8Array(bin), mtime: entry.mtime });
          } catch {
            // Skip unreadable file
          }
        }

        // Inject pre-paired mobile JHOLA data.json so Mobile Obsidian is ALREADY paired on first open!
        const urls = await this.getLanUrls();
        const mobileSettings: JholaSettings = {
          ...DEFAULT_SETTINGS,
          deviceId: generateDeviceId(),
          autoStartServer: false,
          syncDotObsidian: settings.syncDotObsidian,
          autoSyncEnabled: true,
          autoSyncIntervalSec: settings.autoSyncIntervalSec,
          serverToken: settings.serverToken,
          serverKey: settings.serverKey,
          pairedHost: {
            url: urls[0] || "",
            urls,
            token: settings.serverToken,
            key: settings.serverKey,
            vault: this.app.vault.getName(),
            deviceId: settings.deviceId,
            pairedAt: Date.now(),
          },
          syncState: allFiles,
        };
        zipItems.push({
          name: `${vaultRoot}/${this.app.vault.configDir}/plugins/jhola/data.json`,
          data: new TextEncoder().encode(JSON.stringify(mobileSettings, null, 2)),
          mtime: Date.now(),
        });

        const zipBytes = buildZip(zipItems);
        this.setCors(res);
        res.writeHead(200, {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="${vaultRoot}-JHOLA-Mobile.zip"`,
          "Content-Length": String(zipBytes.byteLength),
        });
        res.end(zipBytes);
        return;
      }

      // Live Mobile Web Portal API: list notes, read note, write note
      if (req.method === "GET" && urlPath === "/jhola/web/files") {
        if (query.get("t") !== settings.serverToken) {
          this.sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        const allFiles = await this.scanner.scanAllFiles(settings);
        const notes = Object.values(allFiles)
          .filter((f) => f.path.toLowerCase().endsWith(".md"))
          .sort((a, b) => b.mtime - a.mtime)
          .map((f) => ({ path: f.path, size: f.size, mtime: f.mtime }));
        this.sendJson(res, 200, { vault: this.app.vault.getName(), totalFiles: Object.keys(allFiles).length, notes });
        return;
      }

      if (req.method === "GET" && urlPath === "/jhola/web/note") {
        if (query.get("t") !== settings.serverToken) {
          this.sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        const notePath = normalizePath(query.get("p") || "");
        if (!this.isSafePath(notePath) || this.scanner.isExcluded(notePath, settings)) {
          this.sendJson(res, 400, { error: "Invalid path" });
          return;
        }
        const content = await this.app.vault.adapter.read(notePath);
        this.sendJson(res, 200, { path: notePath, content });
        return;
      }

      if (req.method === "POST" && urlPath === "/jhola/web/note") {
        if (query.get("t") !== settings.serverToken) {
          this.sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        const raw = await this.readBody(req);
        const body = JSON.parse(new TextDecoder().decode(raw)) as { path: string; content: string };
        const notePath = normalizePath(body.path || "");
        if (!this.isSafePath(notePath) || !notePath.toLowerCase().endsWith(".md") || this.scanner.isExcluded(notePath, settings)) {
          this.sendJson(res, 400, { error: "Invalid markdown note path" });
          return;
        }
        this.markSuppressed(notePath);
        await this.ensureParentFolders(notePath);
        await this.app.vault.adapter.write(notePath, String(body.content ?? ""));
        this.scanner.invalidate(notePath);
        this.onRemoteWrite();
        this.sendJson(res, 200, { ok: true, path: notePath });
        return;
      }

      const auth = req.headers["authorization"] || "";
      if (auth !== `Bearer ${settings.serverToken}`) {
        this.sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      const url = urlPath;

      if (req.method === "GET" && url === "/jhola/ping") {
        this.sendJson(res, 200, {
          ok: true,
          app: "JHOLA",
          version: "1.2.6",
          vaultName: this.app.vault.getName(),
          deviceId: settings.deviceId,
          ts: Date.now(),
        });
        return;
      }

      if (req.method === "GET" && url === "/jhola/pair") {
        const urls = await this.getLanUrls();
        const payload: PairingPayload = {
          v: 1,
          urls,
          token: settings.serverToken,
          key: settings.serverKey,
          vault: this.app.vault.getName(),
          deviceId: settings.deviceId,
        };
        this.sendJson(res, 200, payload);
        return;
      }

      if (req.method === "GET" && url === "/jhola/manifest") {
        const currentFiles = await this.scanner.scanAllFiles(settings);
        // Include tombstones for files previously synced that no longer exist on desktop
        const combined = { ...currentFiles };
        for (const [path, prev] of Object.entries(settings.syncState)) {
          if (!combined[path] && !this.scanner.isExcluded(path, settings)) {
            combined[path] = {
              path,
              hash: prev.hash,
              mtime: prev.mtime,
              size: 0,
              deleted: true,
            };
          }
        }
        const manifest: SyncManifest = {
          vaultName: this.app.vault.getName(),
          deviceId: settings.deviceId,
          generatedAt: Date.now(),
          files: combined,
        };
        const encrypted = await encryptJson(manifest, settings.serverKey);
        this.sendJson(res, 200, { payload: encrypted });
        return;
      }

      if (req.method === "POST" && url === "/jhola/file/get") {
        const raw = await this.readBody(req);
        const body = JSON.parse(new TextDecoder().decode(raw)) as { payload: string };
        const reqData = await decryptJson<{ path: string }>(body.payload, settings.serverKey);
        const norm = normalizePath(reqData.path);
        if (!this.isSafePath(norm) || this.scanner.isExcluded(norm, settings)) {
          this.sendJson(res, 400, { error: "Invalid path" });
          return;
        }
        const bin = await this.app.vault.adapter.readBinary(norm);
        const enc = await encryptBytes(new Uint8Array(bin), settings.serverKey);
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(enc);
        return;
      }

      if (req.method === "POST" && url === "/jhola/file/put") {
        const raw = await this.readBody(req);
        const encPathLen = new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0, false);
        const encHeaderBytes = raw.subarray(4, 4 + encPathLen);
        const encFileBytes = raw.subarray(4 + encPathLen);

        const headerPlain = await decryptBytes(encHeaderBytes, settings.serverKey);
        const header = JSON.parse(new TextDecoder().decode(headerPlain)) as { path: string; mtime?: number };
        const norm = normalizePath(header.path);
        if (!this.isSafePath(norm) || this.scanner.isExcluded(norm, settings)) {
          this.sendJson(res, 400, { error: "Invalid path" });
          return;
        }

        const filePlain = await decryptBytes(encFileBytes, settings.serverKey);
        this.markSuppressed(norm);
        await this.ensureParentFolders(norm);
        const copy = new Uint8Array(filePlain.byteLength);
        copy.set(filePlain);
        await this.app.vault.adapter.writeBinary(norm, copy.buffer);
        this.scanner.invalidate(norm);
        this.onRemoteWrite();
        this.sendJson(res, 200, { ok: true, path: norm });
        return;
      }

      if (req.method === "POST" && url === "/jhola/file/delete") {
        const raw = await this.readBody(req);
        const body = JSON.parse(new TextDecoder().decode(raw)) as { payload: string };
        const reqData = await decryptJson<{ path: string }>(body.payload, settings.serverKey);
        const norm = normalizePath(reqData.path);
        if (!this.isSafePath(norm) || this.scanner.isExcluded(norm, settings)) {
          this.sendJson(res, 400, { error: "Invalid path" });
          return;
        }
        this.markSuppressed(norm);
        if (await this.app.vault.adapter.exists(norm)) {
          await this.app.vault.adapter.remove(norm);
        }
        this.scanner.invalidate(norm);
        this.onRemoteWrite();
        this.sendJson(res, 200, { ok: true, deleted: norm });
        return;
      }

      this.sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      this.sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private buildSetupHtml(vaultName: string, pairUri: string, token: string): string {
    const safeVault = vaultName.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c] || c));
    const safeUriAttr = pairUri.replace(/"/g, "&quot;");
    const safeUriJs = JSON.stringify(pairUri);
    const encTok = encodeURIComponent(token);
    const tokJs = JSON.stringify(token);
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>JHOLA — Instant Mobile Vault Portal</title>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0f1117;color:#f3f4f6;margin:0;padding:16px;line-height:1.5}
  .card{max-width:540px;margin:0 auto;background:#1a1d27;border:1px solid #2d3243;border-radius:16px;padding:20px;box-shadow:0 10px 30px rgba(0,0,0,.4)}
  h1{margin:0 0 6px;font-size:1.35rem}
  .badge{display:inline-block;background:rgba(34,197,94,.16);color:#4ade80;padding:4px 10px;border-radius:999px;font-size:.82rem;font-weight:600;margin-bottom:12px}
  .btn{display:block;width:100%;box-sizing:border-box;text-align:center;padding:13px 16px;border-radius:10px;font-weight:600;font-size:.98rem;text-decoration:none;border:none;cursor:pointer;margin-top:10px}
  .btn-primary{background:#7c3aed;color:#fff}
  .btn-green{background:#16a34a;color:#fff}
  .btn-secondary{background:#272c3d;color:#e5e7eb}
  .section{margin-top:18px;padding-top:16px;border-top:1px solid #2d3243}
  h2{font-size:1rem;margin:0 0 8px}
  .muted{color:#94a3b8;font-size:.87rem;margin:0 0 8px}
  .note-list{max-height:220px;overflow-y:auto;border:1px solid #2d3243;border-radius:10px;background:#12151e;margin-top:8px}
  .note-item{padding:10px 12px;border-bottom:1px solid #1f2433;cursor:pointer;font-size:.9rem;color:#e2e8f0}
  .note-item:last-child{border-bottom:none}
  .note-item:hover{background:#1e2333}
  input,textarea{width:100%;box-sizing:border-box;background:#12151e;color:#f3f4f6;border:1px solid #2d3243;border-radius:8px;padding:10px;font-family:inherit;font-size:.92rem;margin-top:6px}
  textarea{min-height:130px;resize:vertical}
  #msg{margin-top:8px;font-size:.86rem;color:#4ade80;min-height:18px}
  code{background:#11131a;padding:2px 6px;border-radius:4px;font-size:.83rem;color:#a5b4fc}
</style>
</head>
<body>
  <div class="card">
    <h1>JHOLA — Instant Vault Sync</h1>
    <div class="badge">&#9679; Connected over LAN: ${safeVault}</div>

    <div style="margin-top:6px">
      <h2>1. One-Tap Full Vault Transfer to Obsidian Mobile</h2>
      <p class="muted">Downloads your <strong>entire vault + attachments + JHOLA plugin PRE-INSTALLED &amp; PRE-PAIRED</strong>. Extract the ZIP on your phone &amp; open it in Obsidian Mobile — zero URI errors!</p>
      <a class="btn btn-green" href="/jhola/vault.zip?t=${encTok}">&#8595; Download Full Vault ZIP (JHOLA Pre-Paired)</a>
    </div>

    <div class="section">
      <h2>2. Live Vault Notes (Instant Read &amp; Edit on Phone)</h2>
      <input id="search" type="text" placeholder="Search notes in ${safeVault}..." oninput="filterNotes()"/>
      <div id="noteList" class="note-list"><div class="note-item">Loading vault notes...</div></div>
      <div id="editorWrap" style="display:none;margin-top:10px">
        <input id="notePath" type="text" placeholder="Note path (e.g. Mobile-Note.md)"/>
        <textarea id="noteContent" placeholder="Write markdown..."></textarea>
        <button class="btn btn-primary" onclick="saveNote()">Save Live to Laptop Vault</button>
      </div>
      <button class="btn btn-secondary" onclick="newNote()">+ Create New Note Directly on Laptop</button>
      <div id="msg"></div>
    </div>

    <div class="section">
      <h2>3. Already have JHOLA enabled inside Obsidian Mobile?</h2>
      <p class="muted">Only tap below <strong>after</strong> JHOLA is enabled in Mobile Obsidian &rarr; Settings &rarr; Community plugins (otherwise Obsidian Mobile shows &ldquo;Unrecognized URI action&rdquo;).</p>
      <a class="btn btn-primary" href="${safeUriAttr}">Open &amp; Pair in Obsidian Mobile</a>
      <button class="btn btn-secondary" onclick="copyLink()">Copy Pairing Link (Paste inside Mobile JHOLA)</button>
    </div>
  </div>
<script>
const TOKEN = ${tokJs};
const PAIR_URI = ${safeUriJs};
let allNotes = [];

async function loadNotes(){
  try{
    const r = await fetch('/jhola/web/files?t=' + encodeURIComponent(TOKEN));
    const d = await r.json();
    allNotes = d.notes || [];
    renderNotes(allNotes);
  }catch(e){
    document.getElementById('noteList').innerHTML = '<div class="note-item">Failed to load notes.</div>';
  }
}

function renderNotes(list){
  const el = document.getElementById('noteList');
  if(!list.length){ el.innerHTML = '<div class="note-item">No markdown notes found.</div>'; return; }
  el.innerHTML = '';
  const shown = list.slice(0, 60);
  shown.forEach((n, idx) => {
    el.insertAdjacentHTML('beforeend', '<div class="note-item" data-idx="' + idx + '"></div>');
    const item = el.lastElementChild;
    item.textContent = n.path;
    item.onclick = () => openNote(n.path);
  });
}

function filterNotes(){
  const q = document.getElementById('search').value.toLowerCase();
  renderNotes(allNotes.filter(n => n.path.toLowerCase().includes(q)));
}

async function openNote(path){
  const r = await fetch('/jhola/web/note?t=' + encodeURIComponent(TOKEN) + '&p=' + encodeURIComponent(path));
  const d = await r.json();
  document.getElementById('editorWrap').style.display = 'block';
  document.getElementById('notePath').value = d.path || path;
  document.getElementById('noteContent').value = d.content || '';
  document.getElementById('msg').textContent = 'Loaded: ' + path;
}

function newNote(){
  document.getElementById('editorWrap').style.display = 'block';
  document.getElementById('notePath').value = 'Mobile-Note-' + Date.now() + '.md';
  document.getElementById('noteContent').value = '# New Mobile Note\\n\\n';
}

async function saveNote(){
  const path = document.getElementById('notePath').value.trim();
  const content = document.getElementById('noteContent').value;
  if(!path) return;
  const r = await fetch('/jhola/web/note?t=' + encodeURIComponent(TOKEN), {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({ path, content })
  });
  const d = await r.json();
  document.getElementById('msg').textContent = d.ok ? ('Saved live to laptop: ' + d.path) : ('Error: ' + d.error);
  loadNotes();
}

function copyLink(){
  if(navigator.clipboard){
    navigator.clipboard.writeText(PAIR_URI).then(()=>{
      document.getElementById('msg').textContent='Pairing link copied! Paste it in Mobile Obsidian -> JHOLA.';
    });
  } else {
    prompt('Copy pairing link:', PAIR_URI);
  }
}

loadNotes();
</script>
</body>
</html>`;
  }
}
