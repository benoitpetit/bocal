export function isRootHostUser(effectiveUid: number | undefined): boolean {
  return effectiveUid === 0;
}
