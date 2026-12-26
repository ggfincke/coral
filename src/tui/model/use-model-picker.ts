// src/tui/model/use-model-picker.ts
// own model discovery, picker selection, activation, and cancellation state

import { useCallback, useEffect, useRef, useState } from 'react'
import type { Agent } from '../../agent/agent.js'
import {
  isOllamaCloudModel,
  resolvePreferredLocalModel,
} from '../../config/model-controls.js'
import { modelLookupKey } from '../../ollama/model-name.js'
import { createInferenceClient } from '../../providers/router.js'
import type { SessionData } from '../../session/types.js'
import type { Model } from '../../types/inference.js'
import { clamp } from '../../utils/clamp.js'
import { toErrorMessage } from '../../utils/errors.js'
import { useLiveState } from '../input/use-live-state.js'
import { modelListNotice, sortModels } from './model-picker.js'
import type { InteractiveSession } from '../session/use-interactive-session.js'

export type ModelPickerState = 'hidden' | 'loading' | 'ready' | 'error'

export interface UseModelPickerOptions
{
  requestedModel?: string
  host: string
  initialSession: SessionData | null
  agent: Agent | null
  activateModel: InteractiveSession['activateModel']
  isAcceptingTransitions: () => boolean
  shutdown: () => Promise<void>
  onPersistenceError: () => void
}

export interface ModelPickerController
{
  state: ModelPickerState
  visible: boolean
  errorTitle: string
  error: string
  // why part of the list is missing, one reason per line, or an empty string
  notice: string
  models: Model[]
  selectedIndex: number
  reopen: () => void
  retry: () => void
  moveSelection: (offset: number) => void
  selectCurrent: () => void
  escape: () => void
  shutdown: () => Promise<void>
}

export function useModelPicker(
  options: UseModelPickerOptions
): ModelPickerController
{
  const {
    requestedModel,
    host,
    initialSession,
    agent,
    activateModel,
    isAcceptingTransitions,
    shutdown: shutdownSession,
    onPersistenceError,
  } = options
  // keys of one stdin read arrive before a render, so actions check the ref
  const [state, stateRef, setState] = useLiveState<ModelPickerState>(
    requestedModel ? 'hidden' : 'loading'
  )
  const [errorTitle, setErrorTitle] = useState('Failed to load models')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [models, setModels] = useState<Model[]>([])
  const [selectedIndex, selectedIndexRef, setSelectedIndex] = useLiveState(0)
  const loadAbortRef = useRef<AbortController | null>(null)
  const loadGenerationRef = useRef(0)
  const initialLoadStartedRef = useRef(false)
  const selectionPendingRef = useRef(false)
  const loadRef = useRef<(() => Promise<void>) | undefined>(undefined)

  const chooseModel = useCallback(
    (nextModel: string, restoredSession: SessionData | null) =>
    {
      if (selectionPendingRef.current) return
      selectionPendingRef.current = true
      setState('hidden')
      void activateModel(nextModel, restoredSession)
        .then((result) =>
        {
          if (result.status === 'changed')
          {
            if (result.persistence?.status === 'error')
            {
              onPersistenceError()
            }
            return
          }
          if (result.status === 'unchanged') return
          if (result.status === 'stale' || result.status === 'aborted') return

          selectionPendingRef.current = false
          setErrorTitle('Failed to activate model')
          setError('Another session update is still running.')
          setState('error')
        })
        .catch((activationError: unknown) =>
        {
          if (!isAcceptingTransitions()) return
          selectionPendingRef.current = false
          setErrorTitle('Failed to activate model')
          setError(toErrorMessage(activationError))
          setState('error')
        })
    },
    [activateModel, isAcceptingTransitions, onPersistenceError, setState]
  )

  const load = useCallback(async () =>
  {
    loadAbortRef.current?.abort()
    const controller = new AbortController()
    loadAbortRef.current = controller
    const loadGeneration = ++loadGenerationRef.current
    selectionPendingRef.current = false
    setState('loading')
    setErrorTitle('Failed to load models')
    setError('')
    setNotice('')

    try
    {
      const client = createInferenceClient(host)
      const listed = await client.listModelsByBackend(controller.signal)
      const loadedModels = sortModels(listed.models)
      if (
        controller.signal.aborted ||
        loadGeneration !== loadGenerationRef.current ||
        !isAcceptingTransitions()
      )
      {
        return
      }
      const isReopening = Boolean(agent)

      if (!isReopening)
      {
        // a resumed session never moves to another model w/o being asked, even
        // when only one is listed; a lone hosted or cloud model starts on its
        // own only when Ollama answered & cloud is the configured default
        const sessionKey =
          initialSession && modelLookupKey(initialSession.meta.model)
        const startModel = initialSession
          ? loadedModels.find(
              (loadedModel) => modelLookupKey(loadedModel.name) === sessionKey
            )
          : loadedModels.length === 1 &&
              !modelListNotice(listed, host) &&
              listed.backends.ollama &&
              (!isOllamaCloudModel(loadedModels[0]!) ||
                resolvePreferredLocalModel(loadedModels))
            ? loadedModels[0]
            : undefined
        if (startModel)
        {
          chooseModel(startModel.name, initialSession)
          return
        }
      }

      const currentModelIndex = isReopening
        ? loadedModels.findIndex(
            (loadedModel) => loadedModel.name === agent?.getModel()
          )
        : 0

      setNotice(
        modelListNotice(
          listed,
          host,
          agent?.getModel() ?? initialSession?.meta.model
        )
      )
      setModels(loadedModels)
      setSelectedIndex(currentModelIndex >= 0 ? currentModelIndex : 0)
      setState('ready')
    }
    catch (loadError)
    {
      if (
        controller.signal.aborted ||
        loadGeneration !== loadGenerationRef.current ||
        !isAcceptingTransitions()
      )
      {
        return
      }
      setError(toErrorMessage(loadError))
      setState('error')
    }
    finally
    {
      if (loadAbortRef.current === controller)
      {
        loadAbortRef.current = null
      }
    }
  }, [
    agent,
    chooseModel,
    host,
    initialSession,
    isAcceptingTransitions,
    setSelectedIndex,
    setState,
  ])

  useEffect(() =>
  {
    loadRef.current = load
  }, [load])

  useEffect(() => () => loadAbortRef.current?.abort(), [])

  useEffect(() =>
  {
    loadGenerationRef.current++
  }, [agent])

  useEffect(() =>
  {
    if (requestedModel || initialLoadStartedRef.current) return
    initialLoadStartedRef.current = true
    queueMicrotask(() =>
    {
      void load()
    })
  }, [load, requestedModel])

  const reopen = useCallback(() =>
  {
    void loadRef.current?.()
  }, [])

  const retry = useCallback(() =>
  {
    // an earlier key of the read may have quit, which leaves the error up
    if (stateRef.current === 'error' && !selectionPendingRef.current)
      void load()
  }, [load, stateRef])

  const moveSelection = useCallback(
    (offset: number) =>
    {
      setSelectedIndex((current) =>
        clamp(current + offset, 0, Math.max(models.length - 1, 0))
      )
    },
    [models.length, setSelectedIndex]
  )

  const selectCurrent = useCallback(() =>
  {
    const selected = models[selectedIndexRef.current]
    if (!selected || stateRef.current !== 'ready') return
    chooseModel(selected.name, agent ? null : initialSession)
  }, [agent, chooseModel, initialSession, models, selectedIndexRef, stateRef])

  const shutdown = useCallback(() =>
  {
    loadAbortRef.current?.abort()
    return shutdownSession()
  }, [shutdownSession])

  const escape = useCallback(() =>
  {
    // an earlier key of the read already chose or closed
    if (stateRef.current === 'hidden') return
    if (agent)
    {
      loadAbortRef.current?.abort()
      loadGenerationRef.current++
      setState('hidden')
      return
    }
    // the list stays up while Coral quits, so a later key must not choose
    selectionPendingRef.current = true
    void shutdown()
  }, [agent, setState, shutdown, stateRef])

  return {
    state,
    visible: state !== 'hidden',
    errorTitle,
    error,
    notice,
    models,
    selectedIndex,
    reopen,
    retry,
    moveSelection,
    selectCurrent,
    escape,
    shutdown,
  }
}
