/**
 * Bocal hosts: Linux x86_64 is the verified reference, macOS arm64 is
 * supported with degraded isolation (M6). Windows and every other platform
 * are refused before any side effect.
 */
export function isSupportedHost(platform: NodeJS.Platform): boolean {
  return platform === "linux" || platform === "darwin";
}
