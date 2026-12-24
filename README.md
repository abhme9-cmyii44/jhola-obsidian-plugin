# JHOLA — Instant QR-Code LAN Vault Sync for Obsidian

**JHOLA** is a mobile-compatible (`isDesktopOnly: false`) Obsidian Community Plugin for instant, zero-cloud, end-to-end encrypted (**AES-256-GCM**) vault synchronization between **Desktop/Laptop** and **Mobile Obsidian** (Android & iOS) over your local Wi-Fi/LAN via a single QR code scan.

## Features

- **Instant QR Pairing (Milliseconds):** Display a compact QR code (`obsidian://jhola?h=<lan-ip>:<port>&t=<token>`) on your laptop and scan it directly inside Mobile Obsidian using the built-in pure-JS camera QR scanner (`jsQR`) or your phone's camera.
- **End-to-End Encrypted (AES-256-GCM + SHA-256):** Uses the standard Web Crypto API on both Desktop and Mobile — zero cloud servers, zero third-party storage, and Bearer token authentication.
- **Complete Vault Sync:** Syncs Markdown notes, binary attachments (images, PDFs, audio), and optional `.obsidian` settings/plugins (automatically excluding `workspace.json`, `workspace-mobile.json`, `.obsidian/plugins/jhola/data.json`, `.trash`, and `.git`).
- **Zero-Data-Loss 3-Way Conflict Resolution:** Detects concurrent offline edits via SHA-256 content hashing and preserves conflicting versions as `.conflict-YYYYMMDD-HHmmss` files instead of overwriting.
- **Echo-Loop Suppression & First-Sync Safety:** Prevents infinite sync loops on pull and uses merge-only sync on first pairing so existing notes are never accidentally deleted.

## How to Use

1. Install and enable **JHOLA** on both Desktop Obsidian and Mobile Obsidian.
2. Connect both devices to the same Wi-Fi network or mobile hotspot.
3. On Desktop Obsidian, click the **JHOLA QR** ribbon icon (or run `JHOLA: Show QR Code / Pair Mobile Device`).
4. On Mobile Obsidian, open **JHOLA** → **Mobile Scan QR** → tap **Scan Laptop QR (In-App Camera)** and scan the laptop's QR code.
5. JHOLA connects over LAN in milliseconds and starts bidirectional encrypted delta sync automatically.

## Network & Privacy Disclosure

- **Local Network Only:** JHOLA does not connect to any external cloud servers or telemetry endpoints. All traffic stays strictly on your local LAN (`http://<local-ip>:<port>`) between your paired Desktop and Mobile devices.
- **Encryption:** All vault manifests and file transfers are encrypted with AES-256-GCM using a locally generated 256-bit key exchanged only during QR pairing.

## License

MIT License — see [LICENSE](LICENSE).
