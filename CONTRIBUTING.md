# Contributing to Jhola

Thank you for your interest in contributing to **Jhola**!

## Development Setup

1. Clone the repository:
   ```bash
   git clone https://github.com/abhme9-cmyii44/jhola-obsidian-plugin.git
   cd jhola-obsidian-plugin
   ```
2. Install dependencies:
   ```bash
   npm ci
   ```
3. Build the plugin:
   ```bash
   npm run build
   ```
4. For live rebuilds during development:
   ```bash
   npm run dev
   ```

## Guidelines

- Keep all transfers strictly local over LAN/Wi-Fi with no external servers or telemetry.
- Use Obsidian's built-in DOM helpers (`createEl`, `createDiv`) and utility APIs (`arrayBufferToBase64`, `base64ToArrayBuffer`).
- Run `npx tsc --noEmit` and `npm run build` before opening a pull request.
- Test changes on both Desktop Obsidian and Mobile Obsidian (Android/iOS) when modifying sync or QR pairing code.

## Reporting Issues

Please open a GitHub issue with:
- Your Obsidian version and platform (Desktop OS / Android / iOS)
- Steps to reproduce the issue
- Any relevant console errors (without sharing private tokens or keys)
