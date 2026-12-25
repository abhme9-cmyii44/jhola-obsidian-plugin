import { App, normalizePath } from "obsidian";
import { ALWAYS_EXCLUDED_PATTERNS, CONFIG_DIR_EXCLUDED_SUBPATHS, FileEntry, JholaSettings } from "./types";
import { sha256Hex } from "./crypto";

interface HashCacheItem {
  mtime: number;
  size: number;
  hash: string;
}

export class VaultScanner {
  private hashCache = new Map<string, HashCacheItem>();

  constructor(private app: App) {}

  public isExcluded(rawPath: string, settings: JholaSettings): boolean {
    const p = normalizePath(rawPath);
    const configDir = normalizePath(this.app.vault.configDir);
    if (!settings.syncDotObsidian && (p === configDir || p.startsWith(configDir + "/"))) {
      return true;
    }
    for (const sub of CONFIG_DIR_EXCLUDED_SUBPATHS) {
      const pat = normalizePath(`${configDir}/${sub}`);
      if (p === pat || p.startsWith(pat + "/")) {
        return true;
      }
    }
    for (const pat of ALWAYS_EXCLUDED_PATTERNS) {
      if (p === pat || p.startsWith(pat + "/") || p.endsWith("/" + pat)) {
        return true;
      }
    }
    for (const custom of settings.excludedPaths) {
      const c = normalizePath(custom.trim());
      if (!c) continue;
      if (p === c || p.startsWith(c + "/")) {
        return true;
      }
    }
    return false;
  }

  public async scanAllFiles(settings: JholaSettings): Promise<Record<string, FileEntry>> {
    const adapter = this.app.vault.adapter;
    const result: Record<string, FileEntry> = {};
    const queue: string[] = [""];

    while (queue.length > 0) {
      const dir = queue.shift()!;
      let listing;
      try {
        listing = await adapter.list(dir);
      } catch {
        continue;
      }

      for (const folder of listing.folders) {
        const norm = normalizePath(folder);
        if (!this.isExcluded(norm, settings)) {
          queue.push(norm);
        }
      }

      for (const file of listing.files) {
        const norm = normalizePath(file);
        if (this.isExcluded(norm, settings)) continue;

        try {
          const stat = await adapter.stat(norm);
          if (!stat) continue;

          const cached = this.hashCache.get(norm);
          let hash: string;
          if (cached && cached.mtime === stat.mtime && cached.size === stat.size) {
            hash = cached.hash;
          } else {
            const bin = await adapter.readBinary(norm);
            hash = await sha256Hex(bin);
            this.hashCache.set(norm, { mtime: stat.mtime, size: stat.size, hash });
          }

          result[norm] = {
            path: norm,
            hash,
            mtime: stat.mtime,
            size: stat.size,
          };
        } catch {
          // Skip unreadable transient files
        }
      }
    }

    return result;
  }

  public invalidate(path: string): void {
    this.hashCache.delete(normalizePath(path));
  }
}
