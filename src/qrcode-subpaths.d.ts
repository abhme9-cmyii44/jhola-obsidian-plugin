declare module "qrcode/lib/core/qrcode" {
  const QRCodeCore: {
    create(text: string, options?: Record<string, unknown>): unknown;
  };
  export default QRCodeCore;
}

declare module "qrcode/lib/renderer/svg-tag" {
  const SvgTagRenderer: {
    render(qrData: unknown, options?: { margin?: number; width?: number; color?: { dark?: string; light?: string } }): string;
  };
  export default SvgTagRenderer;
}
