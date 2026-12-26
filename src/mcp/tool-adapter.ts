// src/mcp/tool-adapter.ts
// adapt MCP schemas & protocol results into Coral tools

import type {
  JsonSchemaValidator,
  jsonSchemaValidator,
} from '@modelcontextprotocol/sdk/validation'
import { Ajv, type Options as AjvOptions } from 'ajv'
import { Ajv2019 } from 'ajv/dist/2019.js'
import { Ajv2020 } from 'ajv/dist/2020.js'
import addFormatsModule from 'ajv-formats'
import type { JsonSchema } from '../types/inference.js'
import type { Tool, ToolArgumentValidation, ToolResult } from '../tools/tool.js'
import { ellipsize } from '../utils/ellipsize.js'
import {
  formatToolResult,
  MIN_SUBSTRING_SECRET_CHARS,
  redactDiagnostic,
  type McpOutputValidator,
} from './output.js'

const MAX_TOOL_DESCRIPTION_CHARS = 2_000
const MAX_VALIDATION_ERROR_CHARS = 2_000

export type McpResultBridge = (result: unknown) => ToolResult

export interface CreateMcpToolOptions
{
  name: string
  displayLabel: string
  description?: string
  inputSchema: JsonSchema
  outputSchema?: JsonSchema
  secretValues: readonly string[]
  schemaCompilers?: McpSchemaCompilers
  unavailableReason?: () => string | undefined
  invoke: (
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    bridgeResult: McpResultBridge
  ) => Promise<ToolResult>
}

function sanitizeDescription(
  description: string | undefined,
  secretValues: readonly string[]
): string
{
  const clean = redactDiagnostic(description ?? 'MCP tool', secretValues)
  return ellipsize(clean, MAX_TOOL_DESCRIPTION_CHARS)
}

// annotation strings never affect validation, so they are redacted for the model;
// other schema text must stay verbatim so the projection matches the raw validator
const ANNOTATION_KEYS = new Set([
  'description',
  'title',
  '$comment',
  'default',
  'examples',
])

// enum & const hold instance data the validator compares verbatim, so strings
// under annotation-named keys inside them are checked, not redacted
const INSTANCE_KEYS = new Set(['enum', 'const'])

// short values are not treated as credentials in structural schema text, so
// only values at the redactor's substring threshold make a position unsafe
function assertVerbatimSchemaText(
  text: string,
  secretValues: readonly string[]
): void
{
  const longValues = secretValues.filter(
    (value) => value.length >= MIN_SUBSTRING_SECRET_CHARS
  )
  if (redactDiagnostic(text, longValues) !== text)
  {
    throw new Error(
      'schema text outside annotations contains a forwarded environment value or control characters'
    )
  }
}

function schemaForModel(
  value: unknown,
  secretValues: readonly string[],
  key?: string,
  instance = false
): unknown
{
  if (typeof value === 'string')
  {
    if (!instance && key !== undefined && ANNOTATION_KEYS.has(key))
    {
      return ellipsize(
        redactDiagnostic(value, secretValues),
        MAX_TOOL_DESCRIPTION_CHARS
      )
    }
    assertVerbatimSchemaText(value, secretValues)
    return value
  }
  if (Array.isArray(value))
  {
    // examples items inherit the annotation key; other array items are structural
    const itemKey = key === 'examples' ? key : undefined
    return value.map((item) =>
      schemaForModel(item, secretValues, itemKey, instance)
    )
  }
  if (typeof value === 'object' && value !== null)
  {
    const result: Record<string, unknown> = Object.create(null)
    for (const [childKey, childValue] of Object.entries(value))
    {
      assertVerbatimSchemaText(childKey, secretValues)
      result[childKey] = schemaForModel(
        childValue,
        secretValues,
        childKey,
        instance || INSTANCE_KEYS.has(childKey)
      )
    }
    return result
  }
  return value
}

// the validator reads the dialect from the raw schema, so the model never needs $schema
function modelParameters(
  schema: JsonSchema,
  secretValues: readonly string[]
): JsonSchema
{
  const projected = { ...(schema as Record<string, unknown>) }
  delete projected.$schema
  return schemaForModel(projected, secretValues) as JsonSchema
}

// preserve the namespace shape expected by NodeNext for this CJS export
const addFormats =
  addFormatsModule as unknown as typeof addFormatsModule.default

// logger off keeps unknown-format warnings out of the TUI and stderr
const ajvOptions: AjvOptions = {
  logger: false,
  strict: false,
  validateFormats: true,
  validateSchema: false,
  allErrors: true,
}

type SchemaDialect = 'draft-07' | '2019-09' | '2020-12'

const createAjv: Record<SchemaDialect, (options?: AjvOptions) => Ajv> = {
  'draft-07': (options) => addFormats(new Ajv({ ...ajvOptions, ...options })),
  '2019-09': (options) =>
    addFormats(new Ajv2019({ ...ajvOptions, ...options })),
  '2020-12': (options) =>
    addFormats(new Ajv2020({ ...ajvOptions, ...options })),
}

// per-manager compiler map so retiring a manager releases Ajv's ValueScope
export type McpSchemaCompilers = Partial<Record<SchemaDialect, Ajv>>

export function createMcpSchemaCompilers(): McpSchemaCompilers
{
  return {}
}

function getScopedAjv(
  compilers: McpSchemaCompilers,
  dialect: SchemaDialect
): Ajv
{
  let ajv = compilers[dialect]
  if (!ajv)
  {
    ajv = createAjv[dialect]()
    compilers[dialect] = ajv
  }
  return ajv
}

// older drafts compile w/ draft-07 rules, which accept their array-form items;
// undeclared schemas follow MCP's 2020-12 default
function schemaDialect(schema: JsonSchema): SchemaDialect
{
  const declared = (schema as { $schema?: unknown }).$schema
  if (typeof declared !== 'string') return '2020-12'
  if (/draft-0[467]\b/.test(declared)) return 'draft-07'
  if (declared.includes('2019-09')) return '2019-09'
  return '2020-12'
}

// keep schema IDs local to each contract while honoring its declared dialect.
// the model gets every argument error at once, but a server result stops at the
// first: a large array of bad items would block Coral for seconds
function schemaValidator<T>(
  schema: JsonSchema,
  source: 'arguments' | 'result',
  compilers?: McpSchemaCompilers
): JsonSchemaValidator<T>
{
  // reject async schemas before compilation so Ajv neither caches them nor
  // returns a Promise that skips validation or rejects unhandled
  if (
    typeof schema === 'object' &&
    schema !== null &&
    (schema as { $async?: unknown }).$async
  )
  {
    throw new Error('async JSON schemas are unsupported')
  }
  const dialect = schemaDialect(schema)
  // any $id gets a private registry so reused IDs never collide across tools
  const identified = JSON.stringify(schema).includes('"$id"')
  const shared =
    source === 'arguments' && !identified && compilers !== undefined
  const ajv = shared
    ? getScopedAjv(compilers, dialect)
    : createAjv[dialect]({ allErrors: source === 'arguments' })
  let validate: ReturnType<Ajv['compile']>
  try
  {
    validate = ajv.compile(schema as Record<string, unknown>)
  }
  finally
  {
    // clear anonymous cache & anchor entries between tools sharing this compiler
    if (shared) ajv.removeSchema(schema as Record<string, unknown>)
  }
  return (input) =>
    validate(input)
      ? { valid: true, data: input as T, errorMessage: undefined }
      : {
          valid: false,
          data: undefined,
          errorMessage: ajv.errorsText(validate.errors),
        }
}

function inputValidator(
  toolName: string,
  schema: JsonSchema,
  secretValues: readonly string[],
  compilers?: McpSchemaCompilers
): (args: Record<string, unknown>) => ToolArgumentValidation
{
  const validate = schemaValidator<Record<string, unknown>>(
    schema,
    'arguments',
    compilers
  )

  return (args) =>
  {
    const result = validate(args)
    if (result.valid) return { ok: true, args: result.data }
    return {
      ok: false,
      error: `Invalid arguments for ${toolName}: ${ellipsize(redactDiagnostic(result.errorMessage, secretValues), MAX_VALIDATION_ERROR_CHARS)}. Fix the arguments & call the tool again.`,
    }
  }
}

export const permissiveSdkValidator: jsonSchemaValidator = {
  getValidator<T>(): JsonSchemaValidator<T>
  {
    return (input) => ({
      valid: true,
      data: input as T,
      errorMessage: undefined,
    })
  },
}

export function createMcpTool(options: CreateMcpToolOptions): Tool
{
  const validateArgs = inputValidator(
    options.name,
    options.inputSchema,
    options.secretValues,
    options.schemaCompilers
  )
  const validateOutput: McpOutputValidator | undefined = options.outputSchema
    ? schemaValidator<Record<string, unknown>>(options.outputSchema, 'result')
    : undefined
  const bridgeResult: McpResultBridge = (result) =>
    formatToolResult(result, validateOutput, options.secretValues)

  return {
    name: options.name,
    description: sanitizeDescription(options.description, options.secretValues),
    parameters: modelParameters(options.inputSchema, options.secretValues),
    display: { label: options.displayLabel },
    validateArgs,
    ...(options.unavailableReason
      ? { unavailableReason: options.unavailableReason }
      : {}),
    execute: (args, context) =>
      options.invoke(args, context?.signal, bridgeResult),
  }
}
