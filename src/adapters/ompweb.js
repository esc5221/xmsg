// omp-web adapter: seat tasks whose omp is not running. omp-web stops an idle task's omp after a while, so the task
// has no xmsg inbox socket then. With `ompWebUrl` set (the machine's omp-web, local API on loopback), such tasks are
// listed as `omp:task-<no>` (status asleep) and a message for one goes through omp-web, which starts the task again
// with --resume and hands it the same notice the inbox would have.

export async function listTasks(url, timeoutMs = 3000) {
  const res = await fetch(new URL('/api/local/tasks', url), { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`omp-web tasks: http ${res.status}`)
  return (await res.json())
    .filter(t => !t.archived && t.no != null)
    .map(t => ({ kind: 'omp', name: `task-${t.no}`, id: `ompweb-${t.id}`, ompWeb: true, no: t.no, status: 'asleep', cwd: t.title || '' }))
}

export async function deliver(url, no, text, timeoutMs = 15000) {
  const res = await fetch(new URL(`/api/local/tasks/${no}/send`, url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw Object.assign(new Error(`omp-web send #${no}: http ${res.status} ${(await res.text()).slice(0, 200)}`), { maybeDelivered: res.status >= 500 })
}
