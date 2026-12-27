// tests/helpers/fixture-env.ts
// keep fixture subprocesses inside a private home even when launched by git

import { join } from 'node:path'

export function isolateFixtureEnv(home: string, env = process.env): () => void
{
  const overrides: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    CORAL_HOME: undefined,
    AGENTS_HOME: undefined,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    GEMINI_API_KEY: undefined,
    OPENAI_API_KEY: undefined,
    OLLAMA_HOST: undefined,
    // prevent secret-tool from contacting a desktop keyring
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(home, 'no-session-bus')}`,
  }
  for (const name of Object.keys(env))
  {
    if (
      !Object.hasOwn(overrides, name) &&
      (name.startsWith('GIT_') || name.startsWith('CORAL_'))
    )
      overrides[name] = undefined
  }
  const saved = Object.fromEntries(
    Object.keys(overrides).map((name) => [name, env[name]])
  )
  const apply = (values: NodeJS.ProcessEnv) =>
  {
    for (const [key, value] of Object.entries(values))
    {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
  }
  apply(overrides)
  return () => apply(saved)
}
