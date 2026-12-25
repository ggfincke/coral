// src/tui/commands/transcript.ts
// register the transcript pager command while the app owns the overlay

import { effectiveChordFor } from '../input/keybindings.js'
import type { Command } from './contracts.js'
import { systemBlock } from './output.js'

export const transcriptCommand: Command = {
  name: 'transcript',
  description: 'Open the full-screen transcript pager (/ searches, q closes)',
  execute(_args, ctx)
  {
    const chord = effectiveChordFor('open-transcript', ctx.chordOverrides)
    ctx.pushOutput(
      systemBlock(
        chord
          ? `Use /transcript or ${chord} to open the transcript pager.`
          : 'Use /transcript to open the transcript pager.'
      )
    )
  },
}
