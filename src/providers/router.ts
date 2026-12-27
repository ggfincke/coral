// src/providers/router.ts
// route Agent inference to Ollama or a hosted API by model ref

import type {
  AgentInferenceClient,
  ListModelsOptions,
} from '../agent/inference-client.js'
import { resolveOllamaKeepAlive } from '../config/project-config.js'
import { OllamaClient } from '../ollama/client.js'
import type {
  ChatRequest,
  ChatResponse,
  Model,
  ModelInfo,
} from '../types/inference.js'
import { raceAbort } from '../utils/abort.js'
import { toErrorMessage } from '../utils/errors.js'
import { MissingKeyError, resolveHostedSettings } from './config.js'
import { HOSTED_LOOKUP_TIMEOUT_MS, RejectedKeyError } from './hosted-wire.js'
import {
  formatModelRef,
  HOSTED_PROVIDERS,
  parseModelRef,
  type HostedProvider,
} from './model-ref.js'

// a remote or busy Ollama can be slow, & nothing replaces its models
const OLLAMA_LOOKUP_TIMEOUT_MS = 30_000

const PROVIDER_LABELS: Record<HostedProvider, string> = {
  anthropic: 'Anthropic',
  google: 'Google',
  openai: 'OpenAI',
}

// give one backend its own time limit, so a stalled one cannot hold up others
async function within<T>(
  label: string,
  ms: number,
  signal: AbortSignal | undefined,
  call: (signal: AbortSignal) => Promise<T>
): Promise<T>
{
  const timeout = AbortSignal.timeout(ms)
  const limited = signal ? AbortSignal.any([signal, timeout]) : timeout
  const pending = call(limited)
  // raceAbort never looks at the call when the signal is already aborted
  pending.catch(() => undefined)
  try
  {
    return await raceAbort(pending, limited)
  }
  catch (err)
  {
    signal?.throwIfAborted()
    if (!timeout.aborted) throw err
    throw new Error(`${label} did not answer within ${ms / 1_000} seconds`, {
      cause: err,
    })
  }
}

export type HostedClientLoader = () => Promise<AgentInferenceClient>

export interface BackendAvailability
{
  ollama: boolean
  openai: boolean
  anthropic: boolean
  google: boolean
}

export interface ListedModelsByBackend
{
  models: Model[]
  backends: BackendAvailability
  // why Ollama listed nothing when another backend answered
  ollamaError?: unknown
  // why a hosted provider with a key listed nothing
  hostedErrors?: Partial<Record<HostedProvider, unknown>>
}

// load each SDK only once a key is found so Ollama-only runs never import it
const DEFAULT_LOADERS: Record<HostedProvider, HostedClientLoader> = {
  anthropic: async () =>
  {
    const settings = await resolveHostedSettings('anthropic')
    const { AnthropicClient } = await import('./anthropic/client.js')
    return new AnthropicClient(settings)
  },
  google: async () =>
  {
    const settings = await resolveHostedSettings('google')
    const { GoogleClient } = await import('./google/client.js')
    return new GoogleClient(settings)
  },
  openai: async () =>
  {
    const settings = await resolveHostedSettings('openai')
    const { OpenAIClient } = await import('./openai/client.js')
    return new OpenAIClient(settings)
  },
}

export interface RoutingInferenceClientOptions
{
  ollama?: AgentInferenceClient
  loaders?: Partial<Record<HostedProvider, HostedClientLoader>>
  keepAlive?: string
}

/**
 * Inference client that dispatches each call by its model ref. Bare model
 * strings stay on Ollama; `anthropic/`, `google/`, and `openai/` refs go to
 * lazily constructed hosted clients that receive the unprefixed native name.
 */
export class RoutingInferenceClient implements AgentInferenceClient
{
  private readonly ollama: AgentInferenceClient
  private readonly loaders: Record<HostedProvider, HostedClientLoader>
  private readonly hosted = new Map<
    HostedProvider,
    Promise<AgentInferenceClient>
  >()

  constructor(
    ollamaHost?: string,
    options: RoutingInferenceClientOptions = {}
  )
  {
    this.ollama =
      options.ollama ??
      new OllamaClient(
        ollamaHost,
        options.keepAlive ?? resolveOllamaKeepAlive()
      )
    this.loaders = { ...DEFAULT_LOADERS, ...options.loaders }
  }

  // share one construction per provider and retry after a failed load
  private hostedClient(
    provider: HostedProvider
  ): Promise<AgentInferenceClient>
  {
    let pending = this.hosted.get(provider)
    if (!pending)
    {
      pending = this.loaders[provider]()
      pending.catch(() =>
      {
        if (this.hosted.get(provider) === pending) this.hosted.delete(provider)
      })
      this.hosted.set(provider, pending)
    }
    return pending
  }

  // a replaced key then works on the next request instead of after a restart
  private forgetRejectedKey(provider: HostedProvider, err: unknown): void
  {
    if (err instanceof RejectedKeyError) this.hosted.delete(provider)
  }

  startKeepAlive(model: string): void
  {
    const ref = parseModelRef(model)
    if (ref.provider === 'ollama') this.ollama.startKeepAlive(ref.name)
  }

  async showModel(model: string, signal?: AbortSignal): Promise<ModelInfo>
  {
    const ref = parseModelRef(model)
    if (ref.provider === 'ollama')
    {
      return within('Ollama', OLLAMA_LOOKUP_TIMEOUT_MS, signal, (limited) =>
        this.ollama.showModel(model, limited)
      )
    }
    const client = await this.hostedClient(ref.provider)
    return client.showModel(ref.name, signal)
  }

  // list every reachable backend and report per-backend reachability so a
  // hosted listing cannot mask an Ollama outage
  async listModelsByBackend(
    signal?: AbortSignal,
    options: ListModelsOptions = {}
  ): Promise<ListedModelsByBackend>
  {
    if (options.localOnly)
    {
      return {
        models: await this.listOllama(signal),
        backends: {
          ollama: true,
          openai: false,
          anthropic: false,
          google: false,
        },
      }
    }

    const names = ['ollama', ...HOSTED_PROVIDERS] as const
    const results = await Promise.allSettled([
      this.listOllama(signal),
      ...HOSTED_PROVIDERS.map((provider) => this.listHosted(provider, signal)),
    ])
    // a caller's time limit keeps the backends that answered, a cancel does not
    if (signal?.reason?.name !== 'TimeoutError') signal?.throwIfAborted()

    const backends: BackendAvailability = {
      ollama: false,
      openai: false,
      anthropic: false,
      google: false,
    }
    const models: Model[] = []
    const errors: unknown[] = []
    let ollamaError: unknown
    const hostedErrors: Partial<Record<HostedProvider, unknown>> = {}
    results.forEach((result, index) =>
    {
      const name = names[index]!
      if (result.status === 'rejected')
      {
        errors.push(result.reason)
        if (name === 'ollama') ollamaError = result.reason
        else hostedErrors[name] = result.reason
      }
      else if (result.value)
      {
        backends[name] = true
        models.push(...result.value)
      }
    })

    if (!Object.values(backends).includes(true))
    {
      signal?.throwIfAborted()
      throw errors.length === 1
        ? errors[0]
        : new Error(errors.map(toErrorMessage).join('; '), { cause: errors })
    }
    return {
      models,
      backends,
      ...(ollamaError !== undefined ? { ollamaError } : {}),
      hostedErrors,
    }
  }

  // the ref prefix decides where a prompt goes, so an Ollama model that is
  // itself named openai/... cannot be reached & must not be offered
  private async listOllama(signal?: AbortSignal): Promise<Model[]>
  {
    const models = await within(
      'Ollama',
      OLLAMA_LOOKUP_TIMEOUT_MS,
      signal,
      (limited) => this.ollama.listModels(limited)
    )
    return models.filter(
      (model) => parseModelRef(model.name).provider === 'ollama'
    )
  }

  // undefined when no key is set up; the limit also covers the keyring lookup
  private async listHosted(
    provider: HostedProvider,
    signal?: AbortSignal
  ): Promise<Model[] | undefined>
  {
    try
    {
      const models = await within(
        PROVIDER_LABELS[provider],
        HOSTED_LOOKUP_TIMEOUT_MS,
        signal,
        async (limited) =>
        {
          limited.throwIfAborted()
          const client = await this.hostedClient(provider)
          return client.listModels(limited)
        }
      )
      return models.map((model) => ({
        ...model,
        name: formatModelRef(provider, model.name),
      }))
    }
    catch (err)
    {
      if (err instanceof MissingKeyError) return undefined
      this.forgetRejectedKey(provider, err)
      throw err
    }
  }

  // list every reachable backend; one failing backend only hides its models
  async listModels(
    signal?: AbortSignal,
    options: ListModelsOptions = {}
  ): Promise<Model[]>
  {
    return (await this.listModelsByBackend(signal, options)).models
  }

  async *chatStream(
    request: ChatRequest,
    signal?: AbortSignal
  ): AsyncGenerator<ChatResponse>
  {
    const ref = parseModelRef(request.model)
    if (ref.provider === 'ollama')
    {
      yield* this.ollama.chatStream(request, signal)
      return
    }
    const client = await this.hostedClient(ref.provider)
    try
    {
      yield* client.chatStream({ ...request, model: ref.name }, signal)
    }
    catch (err)
    {
      this.forgetRejectedKey(ref.provider, err)
      throw err
    }
  }
}

// the one production factory for chat inference; embeddings stay on Ollama
export function createInferenceClient(
  ollamaHost?: string,
  options?: RoutingInferenceClientOptions
): RoutingInferenceClient
{
  return new RoutingInferenceClient(ollamaHost, options)
}
