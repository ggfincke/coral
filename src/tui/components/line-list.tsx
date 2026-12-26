// src/tui/components/line-list.tsx
// render a pre-built string[] as a vertical Ink column

import { memo } from 'react'
import { Box, Text } from 'ink'

const Row = memo(function Row({ line }: { line: string })
{
  return (
    <Box height={1} flexShrink={0}>
      <Text wrap="truncate-end">{line || ' '}</Text>
    </Box>
  )
})

function sameLines(
  prev: { lines: string[] },
  next: { lines: string[] }
): boolean
{
  if (prev.lines === next.lines) return true
  if (prev.lines.length !== next.lines.length) return false
  for (let i = 0; i < prev.lines.length; i++)
  {
    if (prev.lines[i] !== next.lines[i]) return false
  }
  return true
}

// skip unchanged lists and rows when App re-renders on unrelated state updates
export const LineList = memo(function LineList({ lines }: { lines: string[] })
{
  return (
    <Box flexDirection="column" flexShrink={0}>
      {lines.map((line, index) => (
        <Row key={index} line={line} />
      ))}
    </Box>
  )
}, sameLines)
