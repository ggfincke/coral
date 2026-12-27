// scripts/check-architecture.mjs
// validate local source resolution, runtime cycles, & dependency direction

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, extname, relative, resolve, sep } from 'node:path'
import ts from 'typescript'

const SOURCE_ROOT = resolve('src')
const LOCAL_PREFIXES = ['./', '../']
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts']
const AMBIENT_CWD_ALLOWLIST = new Set([
  'src/agent/agent.ts',
  'src/shared/workspace-path.ts',
  'src/tools/bash.ts',
  'src/tools/code-intel.ts',
  'src/tools/edit.ts',
  'src/tools/git.ts',
  'src/tools/list-files.ts',
  'src/tools/preview.ts',
  'src/tools/read.ts',
  'src/tools/ripgrep-utils.ts',
  'src/tools/search-code.ts',
  'src/tools/write.ts',
  'src/tui/App.tsx',
  'src/utils/file-read.ts',
])
const INTERACTIVE_SESSION_CONSUMERS = new Set([
  'src/tui/App.tsx',
  'src/tui/model/use-model-picker.ts',
  'src/tui/run/use-agent-turn.ts',
])
const AGENT_STATE_RUNTIME_UTILS = new Set(['src/utils/ellipsize.ts'])
const SESSION_CODEC_RUNTIME_DEPS = new Set([
  'src/session/types.ts',
  'src/session/undo-state.ts',
  'src/types/attachments.ts',
  'src/types/inference.ts',
  'src/types/todo.ts',
  'src/utils/guards.ts',
])
const HOSTED_SDK_BOUNDARIES = [
  ['@anthropic-ai/sdk', 'src/providers/anthropic/'],
  ['openai', 'src/providers/openai/'],
]
const HOSTED_CLIENTS = [
  'src/providers/anthropic/client.ts',
  'src/providers/google/client.ts',
  'src/providers/openai/client.ts',
]
const KNOWN_HOSTED_PROVIDERS = new Set(
  HOSTED_CLIENTS.map((client) => client.split('/')[2])
)
const KNOWN_SOURCE_LAYERS = new Set([
  'acp',
  'agent',
  'calibration',
  'cli',
  'config',
  'inventory',
  'jobs',
  'lsp',
  'mcp',
  'ollama',
  'providers',
  'retrieval',
  'runtime',
  'session',
  'shared',
  'skills',
  'telemetry',
  'tools',
  'tui',
  'types',
  'utils',
])
// calibration measures a server directly, so it takes only sizing policy from
// the Agent & no runtime
const CALIBRATION_DEPS = ['calibration', 'config', 'ollama', 'types', 'utils']
const CALIBRATION_AGENT_DEP = 'src/agent/request/budget.ts'
const SESSION_LAYER_RANKS = new Map([
  ['src/session/types.ts', 0],
  ['src/session/undo-state.ts', 1],
  ['src/session/codec.ts', 2],
  ['src/session/lease.ts', 3],
  ['src/session/store.ts', 4],
  ['src/session/resume.ts', 5],
])

function toRepoPath(path)
{
  return relative(process.cwd(), path).split(sep).join('/')
}

function collectSourceFiles(path)
{
  const files = []
  for (const entry of readdirSync(path, { withFileTypes: true }))
  {
    const child = resolve(path, entry.name)
    if (entry.isDirectory())
    {
      files.push(...collectSourceFiles(child))
      continue
    }

    if (SOURCE_EXTENSIONS.includes(extname(entry.name))) files.push(child)
  }
  return files.sort()
}

function isLocalSpecifier(specifier)
{
  return LOCAL_PREFIXES.some((prefix) => specifier.startsWith(prefix))
}

function sourceCandidates(path)
{
  const extension = extname(path)
  if (extension === '.js')
  {
    const stem = path.slice(0, -extension.length)
    return [stem + '.ts', stem + '.tsx']
  }
  if (extension === '.jsx') return [path.slice(0, -4) + '.tsx']
  if (extension === '.mjs') return [path.slice(0, -4) + '.mts']
  if (extension === '.cjs') return [path.slice(0, -4) + '.cts']
  if (SOURCE_EXTENSIONS.includes(extension)) return [path]
  return [
    ...SOURCE_EXTENSIONS.map((sourceExtension) => path + sourceExtension),
    ...SOURCE_EXTENSIONS.map((sourceExtension) =>
      resolve(path, `index${sourceExtension}`)
    ),
  ]
}

function resolveLocalSpecifier(source, specifier, sourcePaths)
{
  const base = resolve(dirname(source), specifier)
  return sourceCandidates(base).find((candidate) => sourcePaths.has(candidate))
}

function importIsTypeOnly(node)
{
  const clause = node.importClause
  if (!clause) return false
  if (clause.isTypeOnly) return true
  if (clause.name || !clause.namedBindings) return false
  if (!ts.isNamedImports(clause.namedBindings)) return false
  return (
    clause.namedBindings.elements.length > 0 &&
    clause.namedBindings.elements.every((element) => element.isTypeOnly)
  )
}

function exportIsTypeOnly(node)
{
  if (node.isTypeOnly) return true
  if (!node.exportClause || !ts.isNamedExports(node.exportClause)) return false
  return (
    node.exportClause.elements.length > 0 &&
    node.exportClause.elements.every((element) => element.isTypeOnly)
  )
}

// template literals w/o substitutions are as static as quoted strings
function literalText(node)
{
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
    ? node.text
    : undefined
}

// local names for node:module's createRequire, including renamed imports
function createRequireNames(sourceFile)
{
  const names = new Set(['createRequire'])
  for (const statement of sourceFile.statements)
  {
    if (
      !ts.isImportDeclaration(statement) ||
      !['module', 'node:module'].includes(
        literalText(statement.moduleSpecifier)
      )
    )
    {
      continue
    }
    const bindings = statement.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    for (const element of bindings.elements)
    {
      const imported = element.propertyName?.text ?? element.name.text
      if (imported === 'createRequire') names.add(element.name.text)
    }
  }
  return names
}

function isCreateRequireCall(node, factoryNames)
{
  if (!ts.isCallExpression(node)) return false
  const callee = node.expression
  return ts.isIdentifier(callee)
    ? factoryNames.has(callee.text)
    : ts.isPropertyAccessExpression(callee) &&
        callee.name.text === 'createRequire'
}

// const names bound to `createRequire(...)`, so their calls count as module loads
function requireBindings(sourceFile, factoryNames)
{
  const names = new Set()
  function visit(node)
  {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isCreateRequireCall(node.initializer, factoryNames) &&
      ts.isVariableDeclarationList(node.parent) &&
      (node.parent.flags & ts.NodeFlags.Const) !== 0
    )
    {
      names.add(node.name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return names
}

// a require function is readable only when bound to a const or called in place;
// any other use (reassignment, aliasing, passing it on) hides its loads
function isTrackedRequireUse(node, factoryNames, requireNames)
{
  const parent = node.parent
  if (isCreateRequireCall(node, factoryNames))
  {
    return (
      (ts.isCallExpression(parent) && parent.expression === node) ||
      (ts.isVariableDeclaration(parent) &&
        ts.isIdentifier(parent.name) &&
        requireNames.has(parent.name.text))
    )
  }
  if (ts.isIdentifier(node) && factoryNames.has(node.text))
  {
    return (
      ts.isImportSpecifier(parent) ||
      (ts.isCallExpression(parent) && parent.expression === node)
    )
  }
  if (!ts.isIdentifier(node) || !requireNames.has(node.text)) return true
  return (
    (ts.isVariableDeclaration(parent) && parent.name === node) ||
    (ts.isCallExpression(parent) && parent.expression === node) ||
    (ts.isPropertyAccessExpression(parent) &&
      parent.expression === node &&
      parent.name.text === 'resolve')
  )
}

function collectEdges(files)
{
  const edges = []
  const external = []
  const unresolved = []
  const opaque = []
  const sourcePaths = new Set(files)

  function addEdge(source, specifier, runtime, kind)
  {
    if (!isLocalSpecifier(specifier))
    {
      external.push({
        source: toRepoPath(source),
        specifier,
        runtime,
        kind,
      })
      return
    }
    const target = resolveLocalSpecifier(source, specifier, sourcePaths)
    if (!target)
    {
      unresolved.push({ source: toRepoPath(source), specifier })
      return
    }
    edges.push({
      source: toRepoPath(source),
      target: toRepoPath(target),
      specifier,
      runtime,
      kind,
    })
  }

  for (const file of files)
  {
    const sourceFile = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    )

    for (const statement of sourceFile.statements)
    {
      if (
        ts.isImportDeclaration(statement) &&
        ts.isStringLiteral(statement.moduleSpecifier)
      )
      {
        addEdge(
          file,
          statement.moduleSpecifier.text,
          !importIsTypeOnly(statement),
          'import'
        )
      }
      else if (
        ts.isExportDeclaration(statement) &&
        statement.moduleSpecifier &&
        ts.isStringLiteral(statement.moduleSpecifier)
      )
      {
        addEdge(
          file,
          statement.moduleSpecifier.text,
          !exportIsTypeOnly(statement),
          'export'
        )
      }
      else if (
        ts.isImportEqualsDeclaration(statement) &&
        ts.isExternalModuleReference(statement.moduleReference)
      )
      {
        const specifier = literalText(statement.moduleReference.expression)
        if (specifier === undefined)
        {
          opaque.push({
            source: toRepoPath(file),
            text: statement.getText(sourceFile),
          })
        }
        else
        {
          addEdge(file, specifier, !statement.isTypeOnly, 'import-equals')
        }
      }
    }

    const factoryNames = createRequireNames(sourceFile)
    const requireNames = requireBindings(sourceFile, factoryNames)

    // a load whose target the checker cannot read would bypass every rule
    function addLoad(node, kind)
    {
      const specifier =
        node.arguments.length > 0 ? literalText(node.arguments[0]) : undefined
      if (specifier === undefined)
      {
        opaque.push({
          source: toRepoPath(file),
          text: node.getText(sourceFile),
        })
        return
      }
      if (kind === 'require' && specifier.endsWith('package.json')) return
      addEdge(file, specifier, true, kind)
    }

    function visit(node)
    {
      if (!isTrackedRequireUse(node, factoryNames, requireNames))
      {
        opaque.push({
          source: toRepoPath(file),
          text: node.getText(sourceFile),
        })
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword
      )
      {
        addLoad(node, 'dynamic')
      }
      else if (
        ts.isCallExpression(node) &&
        (isCreateRequireCall(node.expression, factoryNames) ||
          (ts.isIdentifier(node.expression) &&
            requireNames.has(node.expression.text)))
      )
      {
        addLoad(node, 'require')
      }
      else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal)
      )
      {
        addEdge(file, node.argument.literal.text, false, 'type-import')
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sourceFile, visit)
  }

  return { edges, external, unresolved, opaque }
}

function runtimeCycles(files, edges)
{
  const paths = files.map(toRepoPath)
  const adjacency = new Map(paths.map((path) => [path, new Set()]))
  for (const edge of edges)
  {
    if (edge.runtime) adjacency.get(edge.source)?.add(edge.target)
  }

  const cycles = []
  const indexes = new Map()
  const lowLinks = new Map()
  const stack = []
  const stacked = new Set()
  let nextIndex = 0

  function connect(path)
  {
    indexes.set(path, nextIndex)
    lowLinks.set(path, nextIndex)
    nextIndex += 1
    stack.push(path)
    stacked.add(path)

    for (const target of adjacency.get(path) ?? [])
    {
      if (!indexes.has(target))
      {
        connect(target)
        lowLinks.set(path, Math.min(lowLinks.get(path), lowLinks.get(target)))
      }
      else if (stacked.has(target))
      {
        lowLinks.set(path, Math.min(lowLinks.get(path), indexes.get(target)))
      }
    }

    if (lowLinks.get(path) !== indexes.get(path)) return

    const component = []
    while (stack.length > 0)
    {
      const member = stack.pop()
      stacked.delete(member)
      component.push(member)
      if (member === path) break
    }

    const selfCycle =
      component.length === 1 && adjacency.get(path)?.has(path) === true
    if (component.length > 1 || selfCycle) cycles.push(component.sort())
  }

  for (const path of paths)
  {
    if (!indexes.has(path)) connect(path)
  }
  return cycles
}

function topLevel(path)
{
  return path.split('/')[1]
}

function dependencyErrors(edges)
{
  const errors = []

  function forbid(edge, targets, label)
  {
    if (targets.includes(topLevel(edge.target)))
    {
      errors.push(`${label}: ${edge.source} -> ${edge.target}`)
    }
  }

  for (const edge of edges)
  {
    const source = topLevel(edge.source)
    const target = topLevel(edge.target)

    if (target === 'jobs' && !['jobs', 'tui', 'cli'].includes(source))
    {
      errors.push(
        `only application composition may enter durable tasks: ${edge.source} -> ${edge.target}`
      )
    }

    if (target === 'cli' && source !== 'cli')
    {
      errors.push(
        `only CLI files may depend on CLI composition: ${edge.source} -> ${edge.target}`
      )
    }
    if (target === 'tui' && source !== 'tui' && source !== 'cli')
    {
      errors.push(
        `only CLI composition may enter TUI: ${edge.source} -> ${edge.target}`
      )
    }
    if (source === 'agent')
    {
      forbid(
        edge,
        ['tui', 'session', 'telemetry', 'runtime', 'acp'],
        'Agent boundary'
      )
      if (
        edge.source.startsWith('src/agent/state/') &&
        (edge.target.startsWith('src/agent/effects/') ||
          edge.target.startsWith('src/agent/loop/'))
      )
      {
        errors.push(
          `Agent state cannot depend on effects or loop coordination: ${edge.source} -> ${edge.target}`
        )
      }
      if (edge.source.startsWith('src/agent/state/') && edge.runtime)
      {
        if (!['agent', 'types', 'utils'].includes(target))
        {
          errors.push(
            `Agent state must remain I/O-free and policy-local: ${edge.source} -> ${edge.target}`
          )
        }
        if (target === 'utils' && !AGENT_STATE_RUNTIME_UTILS.has(edge.target))
        {
          errors.push(
            `Agent state runtime utility is not allowlisted: ${edge.source} -> ${edge.target}`
          )
        }
      }
    }
    if (
      ['tui', 'cli', 'session', 'jobs', 'acp', 'runtime'].includes(source) &&
      (edge.target.startsWith('src/agent/effects/') ||
        edge.target.startsWith('src/agent/loop/'))
    )
    {
      errors.push(
        `application boundaries must use the Agent façade: ${edge.source} -> ${edge.target}`
      )
    }
    if (
      edge.target === 'src/agent/mcp-scope.ts' &&
      edge.source !== 'src/agent/agent.ts'
    )
    {
      errors.push(
        `only the Agent façade may own the MCP scope: ${edge.source} -> ${edge.target}`
      )
    }
    if (source === 'tools')
    {
      forbid(
        edge,
        ['agent', 'tui', 'session', 'mcp', 'runtime', 'acp', 'providers'],
        'tool boundary'
      )
      if (target === 'lsp' && edge.target !== 'src/lsp/contracts.ts')
      {
        errors.push(
          `tools may depend only on the neutral LSP contract: ${edge.source} -> ${edge.target}`
        )
      }
    }
    if (source === 'session')
    {
      forbid(
        edge,
        ['agent', 'tui', 'runtime', 'acp', 'providers'],
        'session boundary'
      )
      if (target === 'tools' && edge.target !== 'src/tools/tool.ts')
      {
        errors.push(
          `session may depend only on the neutral tool contract: ${edge.source} -> ${edge.target}`
        )
      }
      const sourceRank = SESSION_LAYER_RANKS.get(edge.source)
      const targetRank = SESSION_LAYER_RANKS.get(edge.target)
      if (
        sourceRank !== undefined &&
        targetRank !== undefined &&
        sourceRank < targetRank
      )
      {
        errors.push(
          `session layers may depend only inward: ${edge.source} -> ${edge.target}`
        )
      }
      if (
        edge.source === 'src/session/codec.ts' &&
        edge.runtime &&
        !SESSION_CODEC_RUNTIME_DEPS.has(edge.target)
      )
      {
        errors.push(
          `session codec runtime dependency is not pure-data allowlisted: ${edge.source} -> ${edge.target}`
        )
      }
    }
    if (source === 'types' && target !== 'types')
    {
      errors.push(
        `types must remain a neutral source leaf: ${edge.source} -> ${edge.target}`
      )
    }
    // the ambient cwd allowlist below owns utility edges into src/cwd.ts
    if (
      source === 'utils' &&
      !['utils', 'types'].includes(target) &&
      edge.target !== 'src/cwd.ts'
    )
    {
      errors.push(
        `utilities may depend only on utils and types: ${edge.source} -> ${edge.target}`
      )
    }
    if (target === 'calibration' && !['calibration', 'cli'].includes(source))
    {
      errors.push(
        `only CLI composition may enter calibration: ${edge.source} -> ${edge.target}`
      )
    }
    if (
      source === 'calibration' &&
      !CALIBRATION_DEPS.includes(target) &&
      edge.target !== CALIBRATION_AGENT_DEP
    )
    {
      errors.push(
        `calibration may depend only on config, Ollama, & request budgets: ${edge.source} -> ${edge.target}`
      )
    }
    if (source === 'config' && target === 'retrieval')
    {
      errors.push(
        `config must not depend on retrieval: ${edge.source} -> ${edge.target}`
      )
    }
    if (
      source === 'mcp' &&
      target === 'tools' &&
      edge.target !== 'src/tools/tool.ts'
    )
    {
      errors.push(
        `MCP may depend only on the neutral tool contract: ${edge.source} -> ${edge.target}`
      )
    }
    if (
      edge.target.startsWith('src/mcp/') &&
      source !== 'mcp' &&
      edge.target !== 'src/mcp/types.ts' &&
      edge.target !== 'src/mcp/manager.ts'
    )
    {
      errors.push(
        `external MCP consumers may use only contracts or the lazy manager entry: ${edge.source} -> ${edge.target}`
      )
    }
    if (
      edge.source === 'src/mcp/types.ts' &&
      edge.target.startsWith('src/mcp/') &&
      edge.runtime
    )
    {
      errors.push(
        `MCP status contracts cannot load MCP runtime modules: ${edge.source} -> ${edge.target}`
      )
    }
    if (target === 'tools' && edge.target === 'src/tools/index.ts')
    {
      errors.push(
        `source modules cannot restore the retired tool façade: ${edge.source} -> ${edge.target}`
      )
    }
    if (
      source === 'tui' &&
      (edge.target === 'src/tools/registry.ts' ||
        edge.target === 'src/tools/index.ts')
    )
    {
      errors.push(
        `TUI must consume event presentation, not the executable registry: ${edge.source} -> ${edge.target}`
      )
    }
    if (source === 'tui' && edge.target === 'src/tui/App.tsx')
    {
      errors.push(
        `TUI features cannot depend on the App composition root: ${edge.source} -> ${edge.target}`
      )
    }
    if (
      (edge.target === 'src/tui/model/use-model-picker.ts' ||
        edge.target === 'src/tui/run/use-agent-turn.ts') &&
      edge.source !== 'src/tui/App.tsx'
    )
    {
      errors.push(
        `only App may compose TUI presentation adapters: ${edge.source} -> ${edge.target}`
      )
    }
    if (
      edge.target === 'src/tui/session/use-interactive-session.ts' &&
      !INTERACTIVE_SESSION_CONSUMERS.has(edge.source)
    )
    {
      errors.push(
        `interactive session consumers are not allowlisted: ${edge.source} -> ${edge.target}`
      )
    }
    if (
      edge.target === 'src/tui/session/use-interactive-session.ts' &&
      edge.runtime &&
      edge.source !== 'src/tui/App.tsx'
    )
    {
      errors.push(
        `only App may runtime-compose the interactive session hook: ${edge.source} -> ${edge.target}`
      )
    }
    if (
      edge.source === 'src/tui/transcript/types.ts' &&
      edge.target.startsWith('src/tui/')
    )
    {
      errors.push(
        `transcript value types cannot depend on TUI implementations: ${edge.source} -> ${edge.target}`
      )
    }
    if (
      edge.target === 'src/cwd.ts' &&
      !AMBIENT_CWD_ALLOWLIST.has(edge.source)
    )
    {
      errors.push(`ambient cwd consumer is not allowlisted: ${edge.source}`)
    }
  }

  const managerEdges = edges.filter(
    (edge) => edge.target === 'src/mcp/manager.ts'
  )
  if (
    managerEdges.length !== 1 ||
    managerEdges[0].kind !== 'dynamic' ||
    managerEdges[0].source !== 'src/agent/mcp-scope.ts' ||
    managerEdges[0].specifier !== '../mcp/manager.js'
  )
  {
    const rendered =
      managerEdges.length === 0
        ? 'none'
        : managerEdges
            .map((edge) => `${edge.kind} ${edge.source} via ${edge.specifier}`)
            .join(', ')
    errors.push(
      `mcp/manager.ts must have one MCP-scope-owned literal dynamic import; found ${rendered}`
    )
  }

  // hosted SDK graphs load only when the router first needs that provider,
  // so no outside module may runtime-load anything in a provider directory
  for (const client of HOSTED_CLIENTS)
  {
    const providerDir = client.slice(0, client.lastIndexOf('/') + 1)
    for (const edge of edges)
    {
      if (!edge.target.startsWith(providerDir) || !edge.runtime) continue
      if (edge.source.startsWith(providerDir)) continue
      if (
        edge.target !== client ||
        edge.kind !== 'dynamic' ||
        edge.source !== 'src/providers/router.ts'
      )
      {
        errors.push(
          `hosted provider modules load only through the router's dynamic client import: ${edge.kind} ${edge.source} -> ${edge.target}`
        )
      }
    }
  }

  return errors
}

function externalDependencyErrors(external)
{
  const errors = []
  for (const edge of external)
  {
    if (edge.source.startsWith('src/agent/state/') && edge.runtime)
    {
      errors.push(
        `Agent state cannot load external runtime dependencies: ${edge.source} -> ${edge.specifier}`
      )
    }
    if (edge.source === 'src/session/codec.ts' && edge.runtime)
    {
      errors.push(
        `session codec cannot load external runtime dependencies: ${edge.source} -> ${edge.specifier}`
      )
    }
    const isMcpSdk =
      edge.specifier === '@modelcontextprotocol/sdk' ||
      edge.specifier.startsWith('@modelcontextprotocol/sdk/')
    const isAjv =
      edge.specifier === 'ajv' ||
      edge.specifier.startsWith('ajv/') ||
      edge.specifier === 'ajv-formats' ||
      edge.specifier.startsWith('ajv-formats/')
    for (const [sdk, boundary] of HOSTED_SDK_BOUNDARIES)
    {
      const isSdk =
        edge.specifier === sdk || edge.specifier.startsWith(`${sdk}/`)
      if (isSdk && !edge.source.startsWith(boundary))
      {
        errors.push(
          `hosted SDKs must stay inside their provider directory: ${edge.source} -> ${edge.specifier}`
        )
      }
    }
    if (!isMcpSdk && !isAjv) continue
    if (!edge.source.startsWith('src/mcp/'))
    {
      errors.push(
        `MCP SDK and schema runtimes must stay inside the lazy MCP boundary: ${edge.source} -> ${edge.specifier}`
      )
    }
    if (edge.source === 'src/mcp/types.ts')
    {
      errors.push(
        `MCP status contracts must remain SDK-free: ${edge.source} -> ${edge.specifier}`
      )
    }
  }
  return errors
}

// runtime-loaded modules reachable from a starting module, with shortest trails
function runtimeClosure(root, runtimeEdges)
{
  const trails = new Map([[root, [root]]])
  const queue = [root]
  while (queue.length > 0)
  {
    const current = queue.shift()
    const trail = trails.get(current)
    for (const next of runtimeEdges.get(current) ?? [])
    {
      if (trails.has(next)) continue
      trails.set(next, [...trail, next])
      queue.push(next)
    }
  }
  return trails
}

// I/O-free Agent state must not reach builtins, packages, effects, or loop
// modules through helper imports (direct edges are reported above)
function agentStateTransitiveErrors(files, edges, external)
{
  const runtimeEdges = new Map()
  for (const edge of edges)
  {
    if (!edge.runtime) continue
    let targets = runtimeEdges.get(edge.source)
    if (!targets)
    {
      targets = new Set()
      runtimeEdges.set(edge.source, targets)
    }
    targets.add(edge.target)
  }

  const externalRuntime = new Map()
  for (const edge of external)
  {
    if (!edge.runtime) continue
    let specs = externalRuntime.get(edge.source)
    if (!specs)
    {
      specs = new Set()
      externalRuntime.set(edge.source, specs)
    }
    specs.add(edge.specifier)
  }

  const errors = []
  for (const file of files)
  {
    const root = toRepoPath(file)
    if (!root.startsWith('src/agent/state/')) continue
    for (const [node, trail] of runtimeClosure(root, runtimeEdges))
    {
      if (node === root) continue
      if (
        trail.length > 2 &&
        (node.startsWith('src/agent/effects/') ||
          node.startsWith('src/agent/loop/'))
      )
      {
        errors.push(
          `Agent state cannot transitively depend on effects or loop coordination: ${trail.join(' -> ')}`
        )
      }
      for (const specifier of externalRuntime.get(node) ?? [])
      {
        errors.push(
          `Agent state cannot transitively load external runtime dependencies: ${trail.join(' -> ')} -> ${specifier}`
        )
      }
    }
  }
  return errors
}

function directoryErrors(sourceRoot)
{
  const errors = []
  for (const entry of readdirSync(sourceRoot, { withFileTypes: true }))
  {
    if (entry.isDirectory() && !KNOWN_SOURCE_LAYERS.has(entry.name))
    {
      errors.push(
        `unknown top-level source directory (register its boundary rules in check-architecture.mjs): src/${entry.name}`
      )
    }
  }
  const providersRoot = resolve(sourceRoot, 'providers')
  if (existsSync(providersRoot))
  {
    for (const entry of readdirSync(providersRoot, { withFileTypes: true }))
    {
      if (entry.isDirectory() && !KNOWN_HOSTED_PROVIDERS.has(entry.name))
      {
        errors.push(
          `unknown hosted provider directory (register its SDK and lazy-load boundary in check-architecture.mjs): src/providers/${entry.name}`
        )
      }
    }
  }
  return errors
}

const files = collectSourceFiles(SOURCE_ROOT)
const { edges, external, unresolved, opaque } = collectEdges(files)
const cycles = runtimeCycles(files, edges)
const errors = [
  ...directoryErrors(SOURCE_ROOT),
  ...dependencyErrors(edges),
  ...externalDependencyErrors(external),
  ...agentStateTransitiveErrors(files, edges, external),
]

for (const item of unresolved)
{
  errors.push(`unresolved local import: ${item.source} -> ${item.specifier}`)
}
for (const item of opaque)
{
  errors.push(
    `module load the checker cannot trace: ${item.source}: ${item.text}`
  )
}
for (const cycle of cycles)
{
  errors.push(`runtime import cycle: ${cycle.join(' -> ')}`)
}

if (errors.length > 0)
{
  console.error('\nArchitecture check failed:\n')
  for (const error of errors.sort()) console.error(`- ${error}`)
  console.error('')
  process.exit(1)
}

const runtimeEdgeCount = edges.filter((edge) => edge.runtime).length
console.log(
  `Architecture check passed: ${files.length} source modules, ${edges.length} local edges, ${runtimeEdgeCount} runtime edges, 0 unresolved imports, 0 runtime cycles, 0 forbidden edges`
)
