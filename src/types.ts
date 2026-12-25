export interface FileEntry {
  path: string;
  hash: string;
  mtime: number;
  size: number;
  deleted?: boolean;
}

export interface SyncManifest {
  vaultName: string;
  deviceId: string;
  generatedAt: number;
  files: Record<string, FileEntry>;
}

export interface PairingPayload {
  v: 1;
  urls: string[];
  token: string;
  key: string;
  vault: string;
  deviceId: string;
}

export interface PairedHostConfig {
  url: string;
  urls: string[];
  token: string;
  key: string;
  vault: string;
  deviceId: string;
  pairedAt: number;
}

export interface JholaSettings {
  deviceId: string;
  port: number;
  autoStartServer: boolean;
  syncDotObsidian: boolean;
  autoSyncEnabled: boolean;
  autoSyncIntervalSec: number;
  excludedPaths: string[];
  serverToken: string;
  serverKey: string;
  pairedHost: PairedHostConfig | null;
  syncState: Record<string, FileEntry>;
}

export interface SyncProgress {
  phase: "connecting" | "scanning" | "syncing" | "done" | "error";
  message: string;
  pulled: number;
  pushed: number;
  deleted: number;
  conflicts: number;
  latencyMs?: number;
}

export const CONFIG_DIR_EXCLUDED_SUBPATHS: string[] = [
  "workspace.json",
  "workspace-mobile.json",
  "plugins/jhola/data.json",
  "cache",
];

export const ALWAYS_EXCLUDED_PATTERNS: string[] = [
  ".trash",
  ".git",
  ".DS_Store",
  "Thumbs.db",
];

export const DEFAULT_SETTINGS: JholaSettings = {
  deviceId: "",
  port: 27125,
  autoStartServer: true,
  syncDotObsidian: true,
  autoSyncEnabled: true,
  autoSyncIntervalSec: 15,
  excludedPaths: [],
  serverToken: "",
  serverKey: "",
  pairedHost: null,
  syncState: {},
};
