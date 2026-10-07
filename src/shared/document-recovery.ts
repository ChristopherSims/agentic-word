export interface RecoveryDocument {
  documentId: string
  title: string
  content: string
}
export interface RecoverySnapshot {
  sequence: number
  documents: RecoveryDocument[]
  warning?: string
}
