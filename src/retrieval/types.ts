// src/retrieval/types.ts
// shared retrieval types and constants

export const DEFAULT_EMBEDDING_MODEL = 'nomic-embed-text'
export const CHUNKER_VERSION = 3
// text files one project's index holds, first ones in path order
export const MAX_PROJECT_FILES = 2_000

export interface EmbeddingSpace
{
  id: string
  normalizedHost: string
  artifactDigest: string
  displayModel: string
}

export interface Embedder
{
  space: EmbeddingSpace
  embed(texts: string[]): Promise<number[][]>
}

export interface SourceFile
{
  path: string
  size: number
  mtimeMs: number
  ctimeMs: number
  sha256: string
  content: string
}

export interface CodeChunk
{
  chunkIndex: number
  startLine: number
  endLine: number
  text: string
  chunkerVersion: number
}

export interface EmbeddedChunk extends CodeChunk
{
  embedding: number[]
}

export interface IndexedFile
{
  path: string
  size: number
  mtimeMs: number
  ctimeMs: number
  sha256: string
  chunks: EmbeddedChunk[]
}

export interface SearchHit
{
  path: string
  startLine: number
  endLine: number
  score: number
  text: string
}

// progress reported for each indexed file
export interface IndexProgress
{
  processed: number
  total: number
  path: string
}

// summary returned by an index build
export interface IndexStats
{
  totalFiles: number
  embeddedFiles: number
  chunks: number
  // text files left out of this round: unreadable, still changing, too large,
  // UTF-16, or refused by the embedding model
  skippedFiles: string[]
  // set when the project has more text files than the index holds
  truncated?: boolean
}

// cached file state, including whether embeddings match the active chunker
export interface IndexedFileStatus
{
  size: number
  mtimeMs: number
  ctimeMs: number
  sha256: string
  embeddingsCurrent: boolean
}

export interface UpsertFileOptions
{
  // allow a forced rebuild to clear old-dimension vectors in this project
  // and rebind the space when no other project holds embeddings
  resetDimensions?: boolean
}

export interface IndexStore
{
  space: EmbeddingSpace
  ensureProject(cwd: string): number
  listFiles(
    projectId: number,
    chunkerVersion: number
  ): Map<string, IndexedFileStatus>
  touchFile(
    projectId: number,
    path: string,
    size: number,
    mtimeMs: number,
    ctimeMs: number,
    expected: IndexedFileStatus
  ): boolean
  upsertFile(
    projectId: number,
    file: IndexedFile,
    expected: IndexedFileStatus | undefined,
    options?: UpsertFileOptions
  ): boolean
  deleteFile(
    projectId: number,
    path: string,
    expected: IndexedFileStatus | undefined
  ): boolean
  deleteMissingFiles(
    projectId: number,
    currentPaths: Set<string>,
    expectedFiles: Map<string, IndexedFileStatus>
  ): boolean
  search(projectId: number, queryVector: number[], limit: number): SearchHit[]
  close?(): void
}
