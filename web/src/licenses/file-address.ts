/** Where a file of a pack can be saved from. The server sends texts and pages only for that. */
export function fileAddress(fileId: string): string {
  return `/api/v1/files/${fileId}/content`;
}
