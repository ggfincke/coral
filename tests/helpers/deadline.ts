// tests/helpers/deadline.ts
// let failed process and protocol tests reach their cleanup blocks

export async function withDeadline<T>(
  work: Promise<T>,
  label: string,
  ms = 10_000
): Promise<T>
{
  let timer: NodeJS.Timeout
  const expired = new Promise<never>((_, reject) =>
  {
    timer = setTimeout(
      () => reject(new Error(`Timed out waiting for ${label}`)),
      ms
    )
  })
  try
  {
    return await Promise.race([work, expired])
  }
  finally
  {
    clearTimeout(timer!)
  }
}
