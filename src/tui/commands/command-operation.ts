// src/tui/commands/command-operation.ts
// join command history and dispatch under one operation lifetime

interface CommandOperation<T>
{
  run: (work: () => Promise<T>) => Promise<T>
  recordHistory: () => void
  // the entry was not saved; the command still runs
  onHistoryError?: (error: unknown) => void
  setRunning: (running: boolean) => void
  finish: () => void
  onError: (error: unknown) => T
}

// register work before anything can throw so shutdown always joins the command.
// history is a convenience: a full or read-only disk must not block /exit
export function runAdmittedCommand<T>(
  operation: CommandOperation<T>,
  dispatch: () => T | Promise<T>
): Promise<T>
{
  return operation.run(async () =>
  {
    try
    {
      operation.setRunning(true)
      try
      {
        operation.recordHistory()
      }
      catch (error)
      {
        operation.onHistoryError?.(error)
      }
      return await dispatch()
    }
    catch (error)
    {
      return operation.onError(error)
    }
    finally
    {
      operation.finish()
      operation.setRunning(false)
    }
  })
}
