// src/lsp/client.ts
// lazy TypeScript language-server client owned by Agent

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  CancellationTokenSource,
  createMessageConnection,
  type MessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from 'vscode-jsonrpc/node'
import {
  readRequiredTextFile,
  type TextFileReadResult,
} from '../utils/file-read.js'
import { isPlainObject } from '../utils/guards.js'
import { isAbortError } from '../utils/abort.js'
import { childProcessEnv } from '../utils/process.js'
import { toErrorMessage } from '../utils/errors.js'
import {
  formatDiagnostics,
  formatHoverResult,
  formatLocationResult,
  withLineNote,
  type LspDiagnostic,
} from './format.js'
import {
  codeIntelLanguageId,
  type CodeIntelQuery,
  type CodeIntelService,
} from './contracts.js'

const require = createRequire(import.meta.url)
const STARTUP_TIMEOUT_MS = 30_000
const REQUEST_TIMEOUT_MS = 15_000
const DIAGNOSTICS_TIMEOUT_MS = 5_000
const SHUTDOWN_TIMEOUT_MS = 2_000
const PROCESS_EXIT_TIMEOUT_MS = 500
const MAX_STDERR_CHARS = 8_000
const MAX_START_ATTEMPTS = 2
// one timeout can be a slow project load; two in a row mean a hung server
const MAX_TIMEOUTS_IN_A_ROW = 2
// an idle tsserver holds hundreds of MiB
const IDLE_STOP_MS = 5 * 60_000
// a missing named import & a missing side-effect import
const MISSING_MODULE_CODES = [2307, 2882]

// undefined content marks an interrupted write; the next sync resends full text
interface OpenDocument
{
  version: number
  content?: string
}

interface DiagnosticsAnswer
{
  items: LspDiagnostic[]
  // true when no config file covers the queried file
  inferredProject: boolean
}

function documentReadError(file: TextFileReadResult): string | undefined
{
  if (!file.ok) return file.message
  if (file.utf16)
  {
    return `${file.path} is encoded as UTF-16; code_intel only supports UTF-8 files`
  }
  return undefined
}

class RequestTimeoutError extends Error
{}

function waitForSpawn(child: ChildProcessWithoutNullStreams): Promise<void>
{
  return new Promise((resolvePromise, reject) =>
  {
    const cleanup = () =>
    {
      child.off('spawn', onSpawn)
      child.off('error', onError)
    }
    const onSpawn = () =>
    {
      cleanup()
      resolvePromise()
    }
    const onError = (error: Error) =>
    {
      cleanup()
      reject(error)
    }
    child.once('spawn', onSpawn)
    child.once('error', onError)
  })
}

async function controlledRequest<T>(
  run: (source: CancellationTokenSource) => Promise<T>,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal
): Promise<T>
{
  if (signal?.aborted)
  {
    throw new DOMException('Aborted', 'AbortError')
  }

  const source = new CancellationTokenSource()
  let timeout: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined

  const control = new Promise<never>((_resolve, reject) =>
  {
    timeout = setTimeout(() =>
    {
      source.cancel()
      reject(new RequestTimeoutError(`${label} timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    if (signal)
    {
      onAbort = () =>
      {
        source.cancel()
        reject(new DOMException('Aborted', 'AbortError'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })

  try
  {
    return await Promise.race([run(source), control])
  }
  finally
  {
    if (timeout) clearTimeout(timeout)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    source.dispose()
  }
}

// queued callers can cancel immediately while their transaction stays joined
async function waitForQuery<T>(
  work: Promise<T>,
  signal: AbortSignal
): Promise<T>
{
  let onAbort: () => void = () => undefined
  const aborted = new Promise<never>((_resolve, reject) =>
  {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
  try
  {
    return await Promise.race([work, aborted])
  }
  finally
  {
    signal.removeEventListener('abort', onAbort)
  }
}

function diagnosticResponse(value: unknown): LspDiagnostic[]
{
  if (
    !isPlainObject(value) ||
    value.success !== true ||
    !Array.isArray(value.body)
  )
  {
    throw new Error('TypeScript diagnostics returned an invalid response')
  }
  return value.body.map((item: unknown) =>
  {
    if (
      !isPlainObject(item) ||
      !isPlainObject(item.start) ||
      typeof item.start.line !== 'number' ||
      typeof item.start.offset !== 'number' ||
      typeof item.text !== 'string'
    )
    {
      throw new Error('TypeScript diagnostics returned an invalid diagnostic')
    }
    return {
      range: {
        start: {
          line: item.start.line - 1,
          character: item.start.offset - 1,
        },
      },
      severity:
        item.category === 'warning'
          ? 2
          : item.category === 'suggestion'
            ? 4
            : 1,
      code:
        typeof item.code === 'number' || typeof item.code === 'string'
          ? item.code
          : undefined,
      source: typeof item.source === 'string' ? item.source : 'typescript',
      message: item.text,
    }
  })
}

function isInferredProject(value: unknown): boolean
{
  if (!isPlainObject(value) || !isPlainObject(value.body)) return false
  const name = value.body.configFileName
  return (
    typeof name === 'string' && name.startsWith('/dev/null/inferredProject')
  )
}

// name each unresolved import; a relative one also carries its folder's mtime,
// so the name changes once files appear or vanish there
async function missingModules(
  path: string,
  items: LspDiagnostic[]
): Promise<string[]>
{
  const messages = items
    .filter((item) => MISSING_MODULE_CODES.includes(Number(item.code)))
    .map((item) => item.message ?? '')
  return Promise.all(
    [...new Set(messages)].map(async (message) =>
    {
      const specifier = /'(\.{1,2}\/[^']*)'/.exec(message)?.[1]
      if (!specifier) return message
      const target = resolve(dirname(path), specifier)
      const folder = await stat(dirname(target)).catch(() => null)
      return `${target} ${folder?.mtimeMs ?? 'no folder'}`
    })
  )
}

// initialize params for the bundled TypeScript language server
export function initializeParams(cwd: string, tsserver: string)
{
  return {
    processId: process.pid,
    rootPath: cwd,
    rootUri: pathToFileURL(cwd).href,
    workspaceFolders: [{ name: basename(cwd), uri: pathToFileURL(cwd).href }],
    // ATA would send npm registry requests that reveal project dependency names
    initializationOptions: {
      // the partial server answers before the project loads, so a first
      // references query would silently miss every other file
      tsserver: { path: tsserver, useSyntaxServer: 'never' },
      disableAutomaticTypingAcquisition: true,
    },
    capabilities: {
      workspace: { configuration: true, workspaceFolders: true },
      textDocument: {
        synchronization: {
          dynamicRegistration: false,
          didSave: true,
        },
        definition: { dynamicRegistration: false, linkSupport: true },
        references: { dynamicRegistration: false },
        hover: {
          dynamicRegistration: false,
          contentFormat: ['markdown', 'plaintext'],
        },
      },
      general: { positionEncodings: ['utf-16'] },
    },
  }
}

// * Own one TypeScript language server for an interactive Agent and its subagents
export class TypeScriptCodeIntel implements CodeIntelService
{
  private child?: ChildProcessWithoutNullStreams
  private connection?: MessageConnection
  private startPromise?: Promise<void>
  private started = false
  private disposed = false
  private stopping = false
  private startAttempts = 0
  private lastError?: Error
  private stderrTail = ''
  private documents = new Map<string, OpenDocument>()
  private queryTail: Promise<void> = Promise.resolve()
  private lifetime = new AbortController()
  private disposePromise?: Promise<void>
  private idleTimer?: ReturnType<typeof setTimeout>
  // settles once a server whose pipe closed has exited or been stopped
  private closing?: Promise<void>
  private answered = false
  private timeoutsInARow = 0
  // imports a project reload did not find; see missingModules
  private unresolvedImports = new Set<string>()

  constructor(private cwd: string)
  {
    this.cwd = resolve(cwd)
  }

  private rememberStderr(chunk: Buffer): void
  {
    this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(
      -MAX_STDERR_CHARS
    )
  }

  private serverError(message: string): Error
  {
    const detail = this.stderrTail.trim()
    return new Error(detail ? `${message}: ${detail}` : message)
  }

  private markStopped(error?: Error): void
  {
    this.started = false
    this.answered = false
    this.timeoutsInARow = 0
    this.documents.clear()
    this.unresolvedImports.clear()
    if (error) this.lastError = error
  }

  private handleUnexpectedExit(
    child: ChildProcessWithoutNullStreams,
    code: number | null,
    signal: NodeJS.Signals | null
  ): void
  {
    if (this.child !== child) return
    this.connection?.dispose()
    this.connection = undefined
    this.child = undefined
    if (this.stopping || this.disposed)
    {
      this.markStopped()
      return
    }

    const reason =
      code === null ? `signal ${signal ?? 'unknown'}` : `code ${code}`
    this.markStopped(
      this.serverError(`TypeScript language server exited with ${reason}`)
    )
  }

  private handleUnexpectedClose(connection: MessageConnection): void
  {
    if (this.connection !== connection) return
    if (this.stopping || this.disposed) return
    const error =
      this.lastError ??
      new Error('TypeScript language server connection closed unexpectedly')
    const child = this.child
    this.connection = undefined
    this.markStopped(error)
    connection.dispose()
    if (!child) return
    // the pipe can close just before the exit that explains it, so the exit
    // handler still gets to record the reason
    this.closing = this.waitForExit(child, PROCESS_EXIT_TIMEOUT_MS)
      .then((exited) => (exited ? undefined : this.stopProcess()))
      .catch(() => undefined)
  }

  private registerServerHandlers(connection: MessageConnection): void
  {
    connection.onRequest('window/workDoneProgress/create', () => null)
    connection.onRequest('client/registerCapability', () => null)
    connection.onRequest('client/unregisterCapability', () => null)
    connection.onRequest('workspace/workspaceFolders', () => [
      { name: basename(this.cwd), uri: pathToFileURL(this.cwd).href },
    ])
    connection.onRequest('workspace/configuration', (value: unknown) =>
    {
      const items =
        isPlainObject(value) && Array.isArray(value.items) ? value.items : []
      return items.map(() => null)
    })
    connection.onRequest('workspace/applyEdit', () => ({
      applied: false,
      failureReason: 'Coral code intelligence is read-only',
    }))
    connection.onRequest('window/showDocument', () => ({ success: false }))
  }

  private async start(signal?: AbortSignal): Promise<void>
  {
    if (this.disposed) throw new Error('Code intelligence is already shut down')
    this.stderrTail = ''

    const serverPackage =
      require.resolve('typescript-language-server/package.json')
    const serverCli = join(dirname(serverPackage), 'lib', 'cli.mjs')
    const tsserver = require.resolve('typescript/lib/tsserver.js')
    const child = spawn(
      process.execPath,
      [serverCli, '--stdio', '--log-level', '1'],
      {
        cwd: this.cwd,
        // the language server runs project plugins, so it gets no API keys
        env: childProcessEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }
    )
    this.child = child
    child.stderr.on('data', (chunk: Buffer) => this.rememberStderr(chunk))
    child.stdin.on('error', () => undefined)
    child.on('error', (error) =>
    {
      if (!this.stopping) this.lastError = error
    })
    child.on('exit', (code, exitSignal) =>
      this.handleUnexpectedExit(child, code, exitSignal)
    )

    try
    {
      await controlledRequest(
        () => waitForSpawn(child),
        STARTUP_TIMEOUT_MS,
        'TypeScript language server startup',
        signal
      )

      const connection = createMessageConnection(
        new StreamMessageReader(child.stdout),
        new StreamMessageWriter(child.stdin)
      )
      this.connection = connection
      this.registerServerHandlers(connection)
      connection.onError(([error]) =>
      {
        if (this.connection === connection && !this.stopping)
          this.lastError = error
      })
      connection.onClose(() =>
      {
        this.handleUnexpectedClose(connection)
      })
      connection.listen()

      await controlledRequest(
        (source) =>
          connection.sendRequest(
            'initialize',
            initializeParams(this.cwd, tsserver),
            source.token
          ),
        STARTUP_TIMEOUT_MS,
        'TypeScript language server initialization',
        signal
      )
      await controlledRequest(
        () => connection.sendNotification('initialized', {}),
        STARTUP_TIMEOUT_MS,
        'TypeScript language server initialization',
        signal
      )
      signal?.throwIfAborted()
      if (this.disposed || this.connection !== connection)
        throw new Error('TypeScript language server is unavailable')
      this.started = true
      this.lastError = undefined
    }
    catch (error)
    {
      // cancellation is not a server failure; keep the prior diagnostic
      if (signal?.aborted && isAbortError(error))
      {
        await this.stopProcess()
        throw error
      }
      this.lastError = this.serverError(
        `Failed to start TypeScript language server: ${toErrorMessage(error)}`
      )
      await this.stopProcess()
      throw this.lastError
    }
  }

  private async ensureStarted(signal?: AbortSignal): Promise<void>
  {
    if (this.started && this.connection) return
    await this.closing
    if (!this.startPromise)
    {
      signal?.throwIfAborted()
      if (this.startAttempts >= MAX_START_ATTEMPTS)
      {
        throw (
          this.lastError ??
          new Error('TypeScript language server is unavailable')
        )
      }
      this.startAttempts++
      this.startPromise = this.start(signal)
        .then(
          () =>
          {
            // the cap bounds consecutive failed starts, not restarts after healthy sessions
            this.startAttempts = 0
          },
          (error) =>
          {
            // intentional cancellation must not consume the failure restart budget
            if (isAbortError(error)) this.startAttempts--
            throw error
          }
        )
        .finally(() =>
        {
          this.startPromise = undefined
        })
    }
    return this.startPromise
  }

  private assertConnection(
    connection: MessageConnection,
    signal: AbortSignal
  ): void
  {
    signal.throwIfAborted()
    if (this.disposed || !this.started || this.connection !== connection)
      throw new Error('TypeScript language server is unavailable')
  }

  private async notifyDocument(
    connection: MessageConnection,
    method: string,
    params: unknown,
    signal: AbortSignal,
    path: string,
    version: number | undefined,
    commit: () => void
  ): Promise<void>
  {
    this.assertConnection(connection, signal)
    try
    {
      await controlledRequest(
        () => connection.sendNotification(method, params),
        REQUEST_TIMEOUT_MS,
        `Code intelligence ${method}`,
        signal
      )
      this.assertConnection(connection, signal)
      commit()
    }
    catch (error)
    {
      if (this.connection === connection)
      {
        if (signal.aborted)
        {
          // the write may have landed; the next sync resends the full text
          if (version === undefined) this.documents.delete(path)
          else this.documents.set(path, { version })
        }
        else
        {
          // a failed write may have reached the server; never reuse that overlay
          this.markStopped(new Error(toErrorMessage(error)))
          await this.stopProcess()
        }
      }
      throw error
    }
  }

  private closeDocument(
    path: string,
    connection: MessageConnection,
    signal: AbortSignal
  ): Promise<void>
  {
    return this.notifyDocument(
      connection,
      'textDocument/didClose',
      { textDocument: { uri: pathToFileURL(path).href } },
      signal,
      path,
      undefined,
      () => this.documents.delete(path)
    )
  }

  // tsserver skips re-reading a closed file whose opened text matched disk,
  // so reload it from disk after closing an overlay that became UTF-16
  private async reloadClosedDocument(
    path: string,
    connection: MessageConnection,
    signal: AbortSignal
  ): Promise<void>
  {
    this.assertConnection(connection, signal)
    await controlledRequest(
      (source) =>
        this.tsserverCommand(connection, source, 'reload', { file: path }),
      REQUEST_TIMEOUT_MS,
      'Code intelligence reload',
      signal
    ).catch((error) =>
    {
      if (signal.aborted) throw error
    })
  }

  private async syncDocument(
    path: string,
    file: TextFileReadResult,
    connection: MessageConnection,
    signal: AbortSignal,
    required: boolean
  ): Promise<void>
  {
    this.assertConnection(connection, signal)
    const uri = pathToFileURL(path).href
    let current = this.documents.get(path)
    if (!file.ok || file.utf16)
    {
      if (current)
      {
        await this.closeDocument(path, connection, signal)
        if (file.ok) await this.reloadClosedDocument(path, connection, signal)
      }
      // the server reads closed dependencies itself; only the target can fail
      if (required) throw new Error(documentReadError(file))
      return
    }

    // ts.sys.readFile strips a leading UTF-8 BOM, so keep the LSP overlay aligned
    const text = file.content.startsWith('\uFEFF')
      ? file.content.slice(1)
      : file.content

    // the language server & tsserver disagree on these line breaks, so a change
    // would leave old text behind; unknown text may hold them too
    if (
      current &&
      current.content !== text &&
      (current.content === undefined || /[\u2028\u2029]/.test(current.content))
    )
    {
      await this.closeDocument(path, connection, signal)
      current = undefined
    }

    if (!current)
    {
      await this.notifyDocument(
        connection,
        'textDocument/didOpen',
        {
          textDocument: {
            uri,
            languageId: codeIntelLanguageId(path),
            version: 1,
            text,
          },
        },
        signal,
        path,
        1,
        () => this.documents.set(path, { version: 1, content: text })
      )
      return
    }

    if (current.content !== text)
    {
      const next = current.version + 1
      await this.notifyDocument(
        connection,
        'textDocument/didChange',
        {
          textDocument: { uri, version: next },
          contentChanges: [{ text }],
        },
        signal,
        path,
        next,
        () => this.documents.set(path, { version: next, content: text })
      )
    }
  }

  private async sendRequest<T>(
    connection: MessageConnection,
    method: string,
    params: unknown,
    signal: AbortSignal
  ): Promise<T>
  {
    this.assertConnection(connection, signal)
    const result = await controlledRequest(
      (source) => connection.sendRequest<T>(method, params, source.token),
      REQUEST_TIMEOUT_MS,
      `Code intelligence ${method}`,
      signal
    )
    this.assertConnection(connection, signal)
    return result
  }

  // send a raw tsserver command to the server that has the whole project
  private tsserverCommand(
    connection: MessageConnection,
    source: CancellationTokenSource,
    command: string,
    args: object,
    expectsResult = true
  ): Promise<unknown>
  {
    return connection.sendRequest<unknown>(
      'workspace/executeCommand',
      {
        command: 'typescript.tsserverRequest',
        arguments: [
          command,
          args,
          { executionTarget: 0, expectsResult, isAsync: false },
        ],
      },
      source.token
    )
  }

  // request complete categories after sync; push notifications can be stale or partial
  private async requestDiagnostics(
    path: string,
    connection: MessageConnection,
    signal: AbortSignal,
    reload: boolean
  ): Promise<DiagnosticsAnswer>
  {
    this.assertConnection(connection, signal)
    const commands = [
      'syntacticDiagnosticsSync',
      'semanticDiagnosticsSync',
      'suggestionDiagnosticsSync',
    ]
    const [project, ...results] = await controlledRequest(
      async (source) =>
      {
        const send = (command: string, args: object, expectsResult = true) =>
          this.tsserverCommand(connection, source, command, args, expectsResult)
        if (reload) await send('reloadProjects', {}, false)
        return Promise.all([
          // only decides about a note, so its failure must not hide diagnostics
          send('projectInfo', { file: path, needFileNameList: false }).catch(
            () => null
          ),
          ...commands.map((command) => send(command, { file: path })),
        ])
      },
      // the first answer & a reload include loading the project
      this.answered && !reload ? DIAGNOSTICS_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
      'TypeScript diagnostics',
      signal
    )
    this.assertConnection(connection, signal)
    return {
      items: results.flatMap(diagnosticResponse),
      inferredProject: isInferredProject(project),
    }
  }

  // tsserver can keep a failed import after its file came back, so reload the
  // projects once for each new set of missing modules
  private async reloadMissing(
    path: string,
    answer: DiagnosticsAnswer,
    connection: MessageConnection,
    signal: AbortSignal
  ): Promise<DiagnosticsAnswer>
  {
    const missing = await missingModules(path, answer.items)
    // a server that has not answered yet has only just read the disk
    if (
      !this.answered ||
      missing.every((name) => this.unresolvedImports.has(name))
    )
    {
      return answer
    }
    try
    {
      const reloaded = await this.requestDiagnostics(
        path,
        connection,
        signal,
        true
      )
      const still = await missingModules(path, reloaded.items)
      for (const name of missing)
      {
        if (still.includes(name)) this.unresolvedImports.add(name)
      }
      return reloaded
    }
    catch (error)
    {
      if (!(error instanceof RequestTimeoutError)) throw error
      // a reload too slow to wait for must not cost the answer already in hand
      for (const name of missing) this.unresolvedImports.add(name)
      return answer
    }
  }

  private async queryDiagnostics(
    path: string,
    connection: MessageConnection,
    signal: AbortSignal
  ): Promise<string>
  {
    const first = await this.requestDiagnostics(path, connection, signal, false)
    const answer = await this.reloadMissing(path, first, connection, signal)
    return formatDiagnostics(
      answer.items,
      this.cwd,
      path,
      answer.inferredProject
    )
  }

  private async queryTransaction(
    request: CodeIntelQuery,
    signal: AbortSignal
  ): Promise<string>
  {
    signal.throwIfAborted()
    const path = resolve(this.cwd, request.path)
    if (!codeIntelLanguageId(path))
    {
      throw new Error(
        `Unsupported code-intelligence file type: ${extname(path) || '(none)'}`
      )
    }

    const line = request.line
    const character = request.character
    if (
      request.operation !== 'diagnostics' &&
      (!Number.isInteger(line) ||
        !Number.isInteger(character) ||
        line! < 1 ||
        character! < 1)
    )
    {
      throw new Error(
        `${request.operation} requires integer line and character values`
      )
    }

    const target = await readRequiredTextFile(path, { signal })
    signal.throwIfAborted()
    const targetError = documentReadError(target)
    if (targetError && !this.started) throw new Error(targetError)
    await this.ensureStarted(signal)
    const connection = this.connection
    if (!connection)
      throw new Error('TypeScript language server is unavailable')
    this.assertConnection(connection, signal)
    try
    {
      await this.syncDocuments(path, target, connection, signal)
      const output =
        request.operation === 'diagnostics'
          ? await this.queryDiagnostics(path, connection, signal)
          : await this.queryPosition(request, path, connection, signal)
      this.answered = true
      this.timeoutsInARow = 0
      return target.ok ? withLineNote(output, target.content) : output
    }
    catch (error)
    {
      throw await this.queryFailure(error, connection, signal)
    }
  }

  // explain a failed query & retire a server that stopped answering
  private async queryFailure(
    error: unknown,
    connection: MessageConnection,
    signal: AbortSignal
  ): Promise<unknown>
  {
    if (signal.aborted) return error
    if (this.connection !== connection)
    {
      // a dropped connection only says the request was rejected, not why
      await this.closing
      return this.lastError ?? error
    }
    if (error instanceof RequestTimeoutError)
    {
      this.timeoutsInARow++
      if (this.timeoutsInARow >= MAX_TIMEOUTS_IN_A_ROW) await this.stopProcess()
    }
    return error
  }

  // refresh only overlays we retained; unopened workspace files stay server-owned
  private async syncDocuments(
    path: string,
    target: TextFileReadResult,
    connection: MessageConnection,
    signal: AbortSignal
  ): Promise<void>
  {
    const retained = [...this.documents.keys()].filter((open) => open !== path)
    const files = await Promise.all(
      retained.map((open) => readRequiredTextFile(open, { signal }))
    )
    for (const [index, open] of retained.entries())
    {
      await this.syncDocument(open, files[index]!, connection, signal, false)
    }
    await this.syncDocument(path, target, connection, signal, true)
  }

  private async queryPosition(
    request: CodeIntelQuery,
    path: string,
    connection: MessageConnection,
    signal: AbortSignal
  ): Promise<string>
  {
    const params = {
      textDocument: { uri: pathToFileURL(path).href },
      position: {
        line: request.line! - 1,
        character: request.character! - 1,
      },
    }

    if (request.operation === 'definition')
    {
      const result = await this.sendRequest<unknown>(
        connection,
        'textDocument/definition',
        params,
        signal
      )
      return formatLocationResult(result, this.cwd, 'definition')
    }
    if (request.operation === 'references')
    {
      const result = await this.sendRequest<unknown>(
        connection,
        'textDocument/references',
        { ...params, context: { includeDeclaration: true } },
        signal
      )
      return formatLocationResult(result, this.cwd, 'references')
    }

    const result = await this.sendRequest<unknown>(
      connection,
      'textDocument/hover',
      params,
      signal
    )
    return formatHoverResult(result)
  }

  query(request: CodeIntelQuery): Promise<string>
  {
    const signal = request.signal
      ? AbortSignal.any([request.signal, this.lifetime.signal])
      : this.lifetime.signal
    clearTimeout(this.idleTimer)
    const work = this.queryTail.then(() =>
      this.queryTransaction(request, signal)
    )
    const settled = () =>
    {
      if (this.queryTail === tail) this.scheduleIdleStop()
    }
    const tail: Promise<void> = work.then(settled, settled)
    this.queryTail = tail
    return waitForQuery(work, signal)
  }

  // the next query starts the server again; joining the queue keeps the stop
  // from overlapping one
  private scheduleIdleStop(): void
  {
    if (this.disposed || !this.child) return
    this.idleTimer = setTimeout(() =>
    {
      this.queryTail = this.queryTail
        .then(() => this.stopProcess())
        .catch(() => undefined)
    }, IDLE_STOP_MS)
    this.idleTimer.unref()
  }

  private waitForExit(
    child: ChildProcessWithoutNullStreams,
    timeoutMs: number
  ): Promise<boolean>
  {
    if (child.exitCode !== null || child.signalCode !== null)
    {
      return Promise.resolve(true)
    }
    return new Promise((resolveWait) =>
    {
      const timeout = setTimeout(() =>
      {
        child.off('exit', onExit)
        resolveWait(false)
      }, timeoutMs)
      const onExit = () =>
      {
        clearTimeout(timeout)
        resolveWait(true)
      }
      child.once('exit', onExit)
    })
  }

  private async stopProcess(): Promise<void>
  {
    const connection = this.connection
    const child = this.child
    this.stopping = true

    try
    {
      if (connection && this.started)
      {
        try
        {
          await controlledRequest(
            (source) => connection.sendRequest('shutdown', {}, source.token),
            SHUTDOWN_TIMEOUT_MS,
            'TypeScript language server shutdown'
          )
          await connection.sendNotification('exit', {})
        }
        catch (error)
        {
          this.lastError ??= new Error(
            `TypeScript language server shutdown failed: ${toErrorMessage(error)}`
          )
        }
      }
      connection?.dispose()

      if (child && !(await this.waitForExit(child, PROCESS_EXIT_TIMEOUT_MS)))
      {
        child.kill('SIGTERM')
        if (!(await this.waitForExit(child, PROCESS_EXIT_TIMEOUT_MS)))
        {
          child.kill('SIGKILL')
        }
      }
    }
    finally
    {
      if (this.child === child) this.child = undefined
      if (this.connection === connection) this.connection = undefined
      this.markStopped()
      this.stopping = false
    }
  }

  dispose(): Promise<void>
  {
    if (this.disposePromise) return this.disposePromise
    this.disposed = true
    clearTimeout(this.idleTimer)
    this.lifetime.abort()
    this.disposePromise = (async () =>
    {
      await this.queryTail
      await this.closing
      await this.startPromise?.catch(() => undefined)
      await this.stopProcess()
    })()
    return this.disposePromise
  }
}
