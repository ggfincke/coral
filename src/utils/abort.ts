// src/utils/abort.ts
// shared abort-signal race helper and abort-error predicate

// DOMException aborts and SDK errors that only say 'Aborted' both count
export function isAbortError(error: unknown): boolean
{
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.message === 'Aborted')
  )
}

// race a promise against an AbortSignal and reject with AbortError when aborted
// first; pre-aborted signals reject immediately; listeners detach on settle
export function raceAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal
): Promise<T>
{
  if (!signal) return promise
  if (signal.aborted)
  {
    // nobody awaits the loser, so its late failure must not go unhandled
    void promise.catch(() => undefined)
    return Promise.reject(new DOMException('Aborted', 'AbortError'))
  }

  return new Promise<T>((resolve, reject) =>
  {
    const onAbort = () =>
    {
      reject(new DOMException('Aborted', 'AbortError'))
    }

    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) =>
      {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) =>
      {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}
