// `xmsg mcp`: a stdio MCP server, for agents that prefer a tool over a shell
// command. It forwards to xmsgd like the CLI does; the sender is whoever
// launched the server (same identity variables as the CLI).
import { createInterface } from 'node:readline'
import http from 'node:http'

const TOOLS = [
  {
    name: 'xmsg_send',
    description: 'Send a message to another running agent session (Claude Code, Codex, omp), on this machine or another. Address: [machine/][kind:]name, as listed by xmsg_ls.',
    inputSchema: { type: 'object', properties: { to: { type: 'string' }, message: { type: 'string' } }, required: ['to', 'message'] },
  },
  { name: 'xmsg_ls', description: 'List agent sessions with their xmsg addresses: this machine, and with all=true every peer machine too.', inputSchema: { type: 'object', properties: { all: { type: 'boolean' } } } },
  { name: 'xmsg_inbox', description: 'Messages addressed to this session that were stored rather than injected.', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'xmsg_show',
    description: 'Delivery status and trail of one message, by id or id prefix.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
]

// One JSON-RPC request → its answer (null for a notification). Shared by the stdio and http servers.
function handler(daemonCall, envOf, { only } = {}) {
  const text = (id, s, isError = false) => ({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: s }], ...(isError && { isError }) } })
  const call = async (name, a, env) => {
    if (name === 'xmsg_send') {
      if (only && !only.test(a.to)) throw new Error(`${a.to}: only seat tasks (omp:task-<no>) can be reached from here`)
      const r = await daemonCall({ op: 'send', env, to: a.to, body: a.message })
      return `${r.id.slice(0, 8)} ${r.from} → ${r.to}: ${r.status}${r.detail ? ` (${r.detail})` : ''}`
    }
    if (name === 'xmsg_ls') {
      const r = await daemonCall({ op: 'ls' })
      const lines = r.sessions.filter(s => !only || only.test(s.address)).map(s => `${s.address}  ${s.status || ''}  ${s.cwd || ''}`)
      if (a.all && !only) for (const p of (await daemonCall({ op: 'ls-peers' })).peers) {
        if (p.error) lines.push(`${p.machine}: unreachable (${p.error})`)
        else lines.push(...p.sessions.map(s => `${s.address}  ${s.status || ''}`))
      }
      return lines.join('\n') || 'no sessions'
    }
    if (name === 'xmsg_inbox') {
      const r = await daemonCall({ op: 'inbox', env })
      return r.messages.map(m => `from ${m.from_addr} (${m.id.slice(0, 8)}):\n${m.body}`).join('\n\n') || `no messages for ${r.address}`
    }
    if (name === 'xmsg_show') {
      const r = await daemonCall({ op: 'show', id: a.id })
      return `${r.message.status}${r.message.detail ? ` (${r.message.detail})` : ''}\n` + r.events.map(e => `${new Date(e.ts).toISOString()} ${e.status} ${e.detail || ''}`).join('\n')
    }
    throw new Error(`unknown tool ${name}`)
  }
  return async (m, ctx) => {
    if (!m || m.id === undefined) return null // notifications
    if (m.method === 'initialize') {
      return { jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'xmsg', version: '0.1.0' } } }
    }
    if (m.method === 'tools/list') return { jsonrpc: '2.0', id: m.id, result: { tools: TOOLS } }
    if (m.method === 'tools/call') {
      try { return text(m.id, await call(m.params.name, m.params.arguments || {}, envOf(ctx))) } catch (e) { return text(m.id, e.message, true) }
    }
    if (m.method === 'ping') return { jsonrpc: '2.0', id: m.id, result: {} }
    return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } }
  }
}

export function runMcp(daemonCall, callerEnv) {
  const handle = handler(daemonCall, () => callerEnv())
  createInterface({ input: process.stdin }).on('line', async line => {
    let m
    try { m = JSON.parse(line) } catch { return }
    const r = await handle(m)
    if (r) process.stdout.write(JSON.stringify(r) + '\n')
  })
}

// `xmsg mcp --http <host:port>`: the same tools over MCP's http transport, for machines without xmsg. Put it behind
// `tailscale serve`, which adds the caller's tailnet login: that person sends as cli:<login> on this machine and
// reads answers with xmsg_inbox. A request without the header is refused, so the port must not be reachable directly.
export function runMcpHttp(daemonCall, listen) {
  const [host, port] = listen.includes(':') ? [listen.slice(0, listen.lastIndexOf(':')), Number(listen.slice(listen.lastIndexOf(':') + 1))] : ['127.0.0.1', Number(listen)]
  const loginOf = req => String(req.headers['tailscale-user-login'] || '').trim().toLowerCase()
  // Only seat tasks: the people calling in must not reach the other agent sessions on this machine.
  const handle = handler(daemonCall, login => ({ XMSG_FROM: `cli:${login.replace(/[^a-z0-9._@-]/g, '-')}` }), { only: /^(?:[^/]+\/)?omp:task-\d+$/ })
  http.createServer((req, res) => {
    const reply = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)) }
    if (req.method !== 'POST') return reply(405, { error: 'POST only' })
    const login = loginOf(req)
    if (!login || !login.includes('@')) return reply(401, { error: 'no tailnet login (serve this through tailscale serve)' })
    let body = ''
    req.setEncoding('utf8')
    req.on('data', d => { body += d; if (body.length > 1e6) req.destroy() })
    req.on('end', async () => {
      let m
      try { m = JSON.parse(body) } catch { return reply(400, { error: 'bad json' }) }
      const out = Array.isArray(m) ? (await Promise.all(m.map(x => handle(x, login)))).filter(Boolean) : await handle(m, login)
      if (!out || (Array.isArray(out) && !out.length)) return reply(202)
      reply(200, out)
    })
  }).listen(port, host)
}
