import { Capacitor } from '@capacitor/core'
import { Database, FileRecord, Note } from './database'
import { ServerStore } from './serverStore'

/** What the app needs to keep notes and their attachments, wherever they live. */
export interface NoteStore {
  /** 'local' keeps everything in this browser or on this phone; 'server' is the sync service on the computer. */
  readonly kind: 'local' | 'server'
  saveNote(note: Note): Promise<Note>
  deleteNote(id: number): Promise<void>
  getNotes(category?: string): Promise<Note[]>
  getNote(id: number): Promise<Note | undefined>
  saveFile(noteId: number, file: File): Promise<void>
  getFiles(noteId: number): Promise<FileRecord[]>
  getFile(id: number): Promise<FileRecord | undefined>
  deleteFile(id: number): Promise<void>
  restoreBackup(notes: Note[], files: FileRecord[]): Promise<void>
}

/**
 * Opens the notes of this device, or those of the computer when the app was loaded
 * from its sync service. The packaged app never asks the network.
 */
export async function openStore(): Promise<NoteStore> {
  if (!Capacitor.isNativePlatform()) {
    const server = await ServerStore.connect().catch(() => null)
    if (server) return server
  }
  return Database.getInstance()
}
