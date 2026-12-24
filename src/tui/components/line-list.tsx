// src/tui/components/line-list.tsx
// render a pre-built string[] as a vertical Ink column

import { Box, Text } from 'ink'

export function LineList({ lines }: { lines: string[] })
{
  return (
    <Box flexDirection="column" flexShrink={0}>
      {lines.map((line, index) => (
        <Box key={index} height={1} flexShrink={0}>
          <Text wrap="truncate-end">{line || ' '}</Text>
        </Box>
      ))}
    </Box>
  )
}
