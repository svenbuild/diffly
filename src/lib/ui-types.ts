import type {
  DirectoryListing,
  ExplorerEntry,
} from './types'

export interface ExplorerPaneState {
  title: string
  roots: ExplorerEntry[]
  currentPath: string
  pathInput: string
  currentListing: DirectoryListing | null
  listings: Record<string, DirectoryListing>
  history: string[]
  historyIndex: number
  selectedTargetPath: string
  selectedTargetKind: 'file' | 'directory' | null
  selectedTargetPaths: string[]
  loading: boolean
  error: string
}

export type Side = 'left' | 'right'
export type SettingsSection =
  | 'appearance'
  | 'compare'
  | 'updates'
  | 'reset'
