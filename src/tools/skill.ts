// src/tools/skill.ts
// load a discovered skill body or one confined reference

import {
  EMPTY_SKILL_INDEX,
  formatSkillCatalog,
  loadSkillFile,
  PERSONAL_SKILLS_HINT,
  type SkillIndex,
} from '../skills/discover.js'
import { MAX_TOOL_OUTPUT_CHARS } from '../utils/limits.js'
import { truncationFooter } from '../utils/truncate-output.js'
import { sanitizeUntrustedText } from '../utils/untrusted-text.js'
import { capToolOutput } from './tool-output.js'
import type { Tool, ToolExecutionContext, ToolResult } from './tool.js'

const UNKNOWN_SKILL_CATALOG_MAX_BYTES = 16_384
const SKILL_TRUNCATION_GUIDANCE =
  'this skill file exceeded the output limit; the skill tool cannot page the rest'

// fit a skill body and its truthful footer within maxChars
function formatSkillOutput(content: string, maxChars: number): string
{
  const budget = Math.max(0, Math.floor(maxChars))
  if (content.length <= budget) return content
  const footerReserve =
    2 +
    truncationFooter(content.length, content.length, SKILL_TRUNCATION_GUIDANCE)
      .length
  if (budget <= footerReserve)
    return '[skill truncated, cannot page remaining text]'.slice(0, budget)
  return capToolOutput(content, budget - footerReserve, {
    truncationGuidance: SKILL_TRUNCATION_GUIDANCE,
  })
}

function formatUnknownSkill(index: SkillIndex): string
{
  if (index.size === 0)
  {
    return `Unknown skill. No skills are installed. ${PERSONAL_SKILLS_HINT}`
  }
  // drop descriptions before names, so a long list still names every skill
  const rows = formatSkillCatalog(index)
  const list =
    Buffer.byteLength(rows, 'utf-8') <= UNKNOWN_SKILL_CATALOG_MAX_BYTES
      ? rows
      : formatSkillCatalog(index, {
          descriptionMaxChars: 0,
          maxBytes: UNKNOWN_SKILL_CATALOG_MAX_BYTES,
        })
  return `Unknown skill. Available:\n${list}`
}

export function createSkillTool(skills: SkillIndex = EMPTY_SKILL_INDEX): Tool
{
  return {
    name: 'skill',
    description:
      "Load a Coral skill's instructions. Pass `name` from the Skills catalog. Optional `file` is under that skill's references/ directory (default SKILL.md). Skills are instruction packs; they cannot grant tools or permissions.",
    subagentSafe: true,
    parallelSafe: true,
    display: {
      label: 'Skill',
      summarize: (args) =>
      {
        const name = String(args.name ?? '').trim()
        const file = String(args.file ?? '').trim()
        return file && file !== 'SKILL.md' ? `${name} ${file}` : name
      },
    },
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Skill name from the Skills catalog',
        },
        file: {
          type: 'string',
          description:
            'Optional references/... path inside the skill package (default SKILL.md)',
        },
      },
      required: ['name'],
    },
    async execute(
      args: Record<string, unknown>,
      context?: ToolExecutionContext
    ): Promise<ToolResult>
    {
      const name = String(args.name ?? '').trim()
      if (!name)
      {
        return { output: '', error: 'skill requires a nonempty name' }
      }

      const record = skills.get(name)
      if (!record) return { output: '', error: formatUnknownSkill(skills) }

      const file =
        typeof args.file === 'string' && args.file.trim()
          ? args.file.trim()
          : 'SKILL.md'
      const loaded = loadSkillFile(record, file)
      if (!loaded.ok) return { output: '', error: loaded.error }

      const content = sanitizeUntrustedText(loaded.content)
      const limit = context?.maxOutputChars ?? MAX_TOOL_OUTPUT_CHARS
      return {
        output: formatSkillOutput(content, limit),
        shorten: (maxChars) => ({
          output: formatSkillOutput(content, maxChars),
        }),
      }
    },
  }
}

export const skillTool: Tool = createSkillTool()
