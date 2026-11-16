export function validateDocumentId(id: string): string {
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(id)) {
    throw new Error('文档 ID 无效')
  }

  return id
}
