// src/cli/closed-output.ts
// survive a reader or terminal that closes stdout or stderr early

const CLOSED_OUTPUT_CODES = new Set(['EIO', 'EPIPE'])

// call onClosed for each write that finds its reader gone, so it may run more
// than once; any other stream error still crashes as it would w/o a listener
export function onClosedOutput(
  streams: readonly NodeJS.WriteStream[],
  onClosed: () => void
): () => void
{
  const listener = (error: NodeJS.ErrnoException) =>
  {
    if (!CLOSED_OUTPUT_CODES.has(error.code ?? '')) throw error
    onClosed()
  }
  for (const stream of streams) stream.on('error', listener)
  return () =>
  {
    for (const stream of streams) stream.off('error', listener)
  }
}
