export function mapillaryProxyUrl(port: number | null | undefined): string | null {
  if (port == null) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Mapillary HTTP proxy port: 1–65535");
  }
  return `http://127.0.0.1:${port}`;
}
