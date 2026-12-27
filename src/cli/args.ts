// src/cli/args.ts
// lightweight shared argument parsing before loading an execution runtime

import {
  Command,
  CommanderError,
  InvalidArgumentError,
  Option,
} from 'commander'
import { createRequire } from 'node:module'
import { DEFAULT_OLLAMA_HOST } from '../ollama/host.js'
import {
  OLLAMA_THINKING_LEVELS,
  type OllamaThinkingLevel,
} from '../ollama/metadata.js'
import { parseModelRef } from '../providers/model-ref.js'

export type ExecPermissionProfile = 'none' | 'read-only' | 'workspace-write'
export type ExecOutputFormat = 'text' | 'json' | 'stream-json'

export const { version } = createRequire(import.meta.url)(
  '../../package.json'
) as {
  version: string
}

export interface CliOptions
{
  model?: string
  host: string
  think: boolean
  thinking?: OllamaThinkingLevel
  cwd?: string
  prompt?: string
  yolo?: boolean
  resume?: boolean
  session?: string
  sessions?: boolean
  theme?: string
  promptFile?: string
  permissionProfile: ExecPermissionProfile
  outputFormat: ExecOutputFormat
  resultFile?: string
  mcp: boolean
  json?: boolean
  details?: string[]
  dryRun?: boolean
}

export type SkillsCliAction = 'list' | 'path'

export type ParsedCli =
  | {
      kind: 'interactive' | 'exec' | 'acp' | 'models' | 'calibrate'
      options: CliOptions
    }
  | { kind: 'skills'; action: SkillsCliAction; options: CliOptions }
  | { kind: 'exit'; code: number }

// options only an interactive session can honor
const INTERACTIVE_ONLY_OPTIONS = [
  'yolo',
  'resume',
  'session',
  'sessions',
  'theme',
]

// root options parse before or after a subcommand, so one that cannot honor an
// option must refuse it instead of dropping it
function refuseRootOptions(command: Command, names: readonly string[]): void
{
  const given = names.find(
    (name) => command.parent?.getOptionValueSource(name) === 'cli'
  )
  if (given)
    command.error(
      `error: option '--${given}' does not apply to coral ${command.name()}`
    )
}

// an unset shell variable arrives as '', which must not read as "not given"
export function nonBlank(value: string): string
{
  if (!value.trim()) throw new InvalidArgumentError('It must not be empty.')
  return value
}

function modelName(value: string): string
{
  return nonBlank(value).trim()
}

export function parseCliArgs(argv: string[]): ParsedCli
{
  let parsed: ParsedCli | undefined
  const program = new Command()
    .name('coral')
    .description(
      'A local-first CLI/TUI coding agent for Ollama, with optional hosted models'
    )
    .version(version)
    .addHelpCommand('help [command]', 'display help for a command')
    .addHelpText('after', '\nDurable coding tasks: coral jobs --help')
    .option(
      '-m, --model <model>',
      'Ollama model, or anthropic/<id>, google/<id>, or openai/<id> for a hosted API',
      modelName
    )
    .option('--host <url>', 'Ollama host URL', nonBlank, DEFAULT_OLLAMA_HOST)
    .option('--no-think', 'disable streamed reasoning requests')
    .addOption(
      new Option('--thinking <level>', 'set the initial Ollama thinking level')
        .choices(OLLAMA_THINKING_LEVELS)
        .conflicts(['think', 'sessions'])
    )
    .option(
      '-C, --cwd <path>',
      'workspace directory (does not change the shell directory)',
      nonBlank
    )
    .option('--yolo', 'auto-approve gated calls; denies stay blocked')
    .option(
      '--resume',
      'resume the newest usable session; -C restricts the workspace'
    )
    .option(
      '--session <id>',
      'resume an exact ID or unique ID prefix',
      nonBlank
    )
    .option('--sessions', 'list saved sessions and exit')
    .option('--theme <name>', 'color theme (see /theme)', nonBlank)
    .argument('[prompt]', 'initial prompt, submitted once after startup')
    .exitOverride()
    .hook('preAction', (root, command) =>
    {
      const { thinking, model } = root.opts<CliOptions>()
      if (!thinking) return
      if (command !== root && command.name() !== 'exec')
        command.error(
          "error: option '--thinking' only applies to interactive Coral and coral exec"
        )
      if (model && parseModelRef(model).provider !== 'ollama')
        command.error("error: option '--thinking' requires an Ollama model")
    })
    .action((prompt: string | undefined, _opts, command: Command) =>
    {
      parsed = {
        kind: 'interactive',
        options: { ...command.optsWithGlobals<CliOptions>(), prompt },
      }
    })
  program
    .command('exec')
    .description('Run one noninteractive, ephemeral agent turn')
    .argument('[prompt]', 'prompt text; quote multiword prompts')
    .version(version)
    .option(
      '--prompt-file <path>',
      'read a UTF-8 file; - reads stdin (maximum 1 MiB)',
      nonBlank
    )
    .addOption(
      new Option('--permission-profile <profile>', 'headless tool profile')
        .choices(['none', 'read-only', 'workspace-write'])
        .default('read-only')
    )
    .addOption(
      new Option('--output-format <format>', 'stdout format')
        .choices(['text', 'json', 'stream-json'])
        .default('text')
    )
    .option(
      '--result-file <path>',
      'atomically write the structured result',
      nonBlank
    )
    .option(
      '--ephemeral',
      'compatibility marker; exec never persists a conversation'
    )
    .option('--mcp', 'enable pre-trusted, always-allowed MCP tools', false)
    .option('--no-mcp', 'disable configured MCP servers')
    .addHelpText(
      'after',
      `\nShared options: -m/--model, --host, --no-think, -C/--cwd, -V/--version.\nUse --thinking <level> for Ollama only (${OLLAMA_THINKING_LEVELS.join(', ')}). It conflicts with --no-think.\nA model is required for exec. Bare names use the Ollama host; anthropic/, google/, and openai/ refs use ANTHROPIC_API_KEY, GEMINI_API_KEY, or OPENAI_API_KEY.`
    )
    .action((prompt: string | undefined, _opts, command: Command) =>
    {
      refuseRootOptions(command, INTERACTIVE_ONLY_OPTIONS)
      parsed = {
        kind: 'exec',
        options: { ...command.optsWithGlobals<CliOptions>(), prompt },
      }
    })
  program
    .command('acp')
    .description('Serve Coral through the Agent Client Protocol')
    .version(version)
    .addHelpText(
      'after',
      '\nShared options: -m/--model, --host, --no-think, -V/--version.'
    )
    .action((_opts, command: Command) =>
    {
      // each ACP session names its own workspace
      refuseRootOptions(command, ['cwd', ...INTERACTIVE_ONLY_OPTIONS])
      parsed = { kind: 'acp', options: command.optsWithGlobals<CliOptions>() }
    })
  program
    .command('models')
    .description('List reachable Ollama and configured hosted models')
    .option('--json', 'print the model inventory as JSON', false)
    .option(
      '--details <names...>',
      'print sizing and capability details for up to 32 named models as JSON',
      (name, names: string[] = []) => [...names, nonBlank(name)]
    )
    .addHelpText('after', '\nShared options: --host, -C/--cwd.')
    .action((_opts, command: Command) =>
    {
      parsed = {
        kind: 'models',
        options: command.optsWithGlobals<CliOptions>(),
      }
    })
  program
    .command('calibrate')
    .description('Measure the context windows an Ollama model fits here')
    .argument(
      '[model]',
      'installed model, default the one Coral starts with',
      modelName
    )
    .option('--json', 'print the result as JSON', false)
    .option('--dry-run', 'check and print the plan without loading a model')
    .addHelpText(
      'after',
      '\nShared options: -m/--model, --host (loopback URL only).\nLeave Ollama alone during a run. Ctrl+C stops it and saves nothing.'
    )
    .action((model: string | undefined, _opts, command: Command) =>
    {
      const options = command.optsWithGlobals<CliOptions>()
      if (
        model !== undefined &&
        options.model !== undefined &&
        model !== options.model
      )
        command.error(
          `error: got two models, '${model}' and --model '${options.model}'; give one`
        )
      parsed = {
        kind: 'calibrate',
        options: { ...options, model: model ?? options.model },
      }
    })
  // main.tsx runs jobs when it comes first; this answers every other position
  program
    .command('jobs', { hidden: true })
    .description('Run durable coding tasks in the background')
    .argument('[args...]')
    .allowUnknownOption()
    .addHelpText('after', '\nCommands and options: coral jobs --help')
    .action((_args, _opts, command: Command) =>
      command.error(
        'error: jobs must come first and takes its own options, see coral jobs --help'
      )
    )
  const skills = program
    .command('skills')
    .description('List and locate Agent skill packages')
  skills
    .command('list', { isDefault: true })
    .description('List skills discovered for the workspace')
    .action((_opts, command: Command) =>
    {
      parsed = {
        kind: 'skills',
        action: 'list',
        options: command.optsWithGlobals<CliOptions>(),
      }
    })
  skills
    .command('path')
    .description('Print AGENTS_HOME/skills')
    .action((_opts, command: Command) =>
    {
      parsed = {
        kind: 'skills',
        action: 'path',
        options: command.optsWithGlobals<CliOptions>(),
      }
    })
  try
  {
    program.parse(argv, { from: 'user' })
    return parsed ?? { kind: 'exit', code: 0 }
  }
  catch (error)
  {
    if (error instanceof CommanderError)
      return { kind: 'exit', code: error.exitCode === 0 ? 0 : 1 }
    throw error
  }
}
