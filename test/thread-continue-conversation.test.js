// A CONTINUED TURN BELONGS TO ITS CHAT (2026-12-23). Claude Code sends only the messages
// since the last reply on a `thread: {type: "continue"}` turn, so a chat id hashed from
// messages[0] is new on every such turn: the turn was placed like a new chat, landed on an
// account without its thread, and was refused (400) or sent on to a 404, then resent in
// full. Measured on the Mac pool log, 2026-12-20 to 12-23: 5,215 of 5,239 refused turns
// carried a chat id that had never been served. The reply a turn continues names its chat.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, __serverTest } from '../src/server.js';
import { ThreadOwners } from '../src/thread-gate.js';
import { PoolLink } from '../src/pool-link.js';
import { listen, close } from './link-fixture.js';

beforeEach(() => {
  __serverTest.linkPerPersonCapable.clear();
  __serverTest.threadOwners().threads.clear();
  __serverTest.threadOwners().map.clear();
});

const oauth = n => ({ name: n, type: 'oauth', accountUuid: `U-${n}`, accessToken: `tok-${n}`, refreshToken: 'r', expiresAt: Date.now() + 36e5 });
const NAMES = ['a1', 'a2', 'a3', 'a4'];
let replies = 0;
const clouds = [];   // a failed assertion must not leave a pool alive to time the file out
after(() => { for (const c of clouds) c.terminate(); });

/** Anthropic: each login holds the threads it answered, and 404s on anyone else's. */
async function anthropic({ holdOpen = false } = {}) {
  const held = new Map();
  const calls = [];
  const open = new Set();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const login = String(req.headers.authorization || '').replace('Bearer tok-', '');
    const prev = body.thread?.type === 'continue' ? body.thread.previous_message_id : null;
    if (prev && !held.get(login)?.has(prev)) {
      calls.push({ login, status: 404 });
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"type":"error","error":{"type":"not_found_error","message":"No thread state was found"}}');
      return;
    }
    const id = `msg_cont_${++replies}`;
    if (!held.has(login)) held.set(login, new Set());
    held.get(login).add(id);
    calls.push({ login, status: 200 });
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, type: 'message', content: [], usage: { input_tokens: 1, output_tokens: 1 } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id, model: body.model, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`
      + 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
      + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n'
      + 'event: message_stop\ndata: {"type":"message_stop"}\n\n');
    if (holdOpen) { open.add(res); return; }
    res.end();
  });
  return { calls, port: await listen(server), finish: () => { for (const r of open) r.end(); open.clear(); }, stop: () => close(server) };
}

async function pool(upPort, names = NAMES, mode = 'balance') {
  const am = new AccountManager(names.map(oauth), 0.9, { routingMode: mode });
  const server = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: `http://127.0.0.1:${upPort}`, queue: { enabled: false } });
  return { am, port: await listen(server), stop: () => close(server) };
}

const SYSTEM = 'You are a helper.';
const send = (port, body) => fetch(`http://127.0.0.1:${port}/v1/messages`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'tc-test' },
  body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 8, system: SYSTEM, ...body }),
});

/** One chat as Claude Code runs it: full first turn, then tails; a refused tail is resent in
 *  full (400: and the chat stops threading; 404: and it starts a new thread). */
function chat(port, name) {
  const history = [];
  let prev = null; let stateless = false; let n = 0;
  const post = async (messages, thread) => {
    const r = await send(port, { messages, ...(thread ? { thread } : {}) });
    return { status: r.status, id: JSON.parse(await r.text()).id };
  };
  return async () => {
    const said = { role: 'user', content: `${name} says ${++n}` };
    history.push(said);
    const refused = [];
    let r;
    if (prev && !stateless) {
      r = await post([said], { type: 'continue', previous_message_id: prev });
      if (r.status !== 200) { refused.push(r.status); stateless = r.status === 400; r = null; }
    }
    r ??= await post(history, stateless ? null : { type: 'create' });
    assert.equal(r.status, 200);
    prev = r.id;
    history.push({ role: 'assistant', content: 'ok' });
    return refused;
  };
}

// 11 chats: a count the 4 logins do not divide, or plain rotation would bring every chat
// back to its own login and hide the fault.
async function playChats(port, { chats = 11, turns = 5 } = {}) {
  const all = Array.from({ length: chats }, (_, i) => chat(port, `chat ${i}`));
  const refused = [];
  for (let t = 0; t < turns; t++) for (const next of all) refused.push(...await next());
  return refused;
}

test('direct: continued turns of interleaved chats go to the account that holds the thread, none is refused', async () => {
  const up = await anthropic();
  const p = await pool(up.port);
  try {
    assert.deepEqual(await playChats(p.port), []);
    assert.ok(new Set(up.calls.map(c => c.login)).size > 1, 'the chats are spread, so staying is not an accident');
  } finally { await p.stop(); await up.stop(); }
});

/** An edge pool linked to a cloud pool in its own thread; no accounts of its own unless named. */
async function linked(upPort, { mode, perPerson, owned = [], own = [], hold = true, order }) {
  const cloud = new Worker(new URL('./thread-cloud-worker.js', import.meta.url), {
    workerData: { accounts: NAMES.map(oauth), upstream: `http://127.0.0.1:${upPort}`, perPerson: { enabled: perPerson }, owned },
  });
  clouds.push(cloud);
  const [cloudPort] = await once(cloud, 'message');
  const am = new AccountManager(own.map(oauth), 0.9, { routingMode: mode, ...(order ? { accountOrder: order } : {}), ...(hold ? {} : { claudeWarmHold: false, cacheAffinityBonus: 0 }) });
  const link = new PoolLink({ name: 'team', url: `http://127.0.0.1:${cloudPort}`, key: 'mp-max' });
  await link.poll();
  am.setPoolLinks([link]);
  const edge = createProxyServer(am, { proxy: { apiKey: 'tc-test' }, upstream: `http://127.0.0.1:${own.length ? upPort : 9}`, queue: { enabled: false } });
  return { am, port: await listen(edge), stop: async () => { am.setPoolLinks([]); await close(edge); await cloud.terminate(); } };
}

// The edge's pick is final (the cloud places per person only when that is on), so only the
// edge's own record of the thread can keep the chat in place.
const edgeDecides = { mode: 'balance', perPerson: false };
// An edge whose pick rotates (sticky, no terminal id, warm hold and affinity off), so only the
// cloud's own record of the thread can keep the chat in place.
const cloudDecides = { mode: 'sticky', perPerson: true, owned: NAMES, hold: false };

for (const [name, shape] of Object.entries({ 'the edge decides': edgeDecides, 'the cloud decides': cloudDecides })) {
  test(`through a linked pool, ${name}: no continued turn is refused`, { timeout: 30_000 }, async () => {
    const up = await anthropic();
    const p = await linked(up.port, shape);
    try {
      assert.deepEqual(await playChats(p.port), []);
      assert.ok(new Set(up.calls.map(c => c.login)).size > 1);
    } finally { await p.stop(); await up.stop(); }
  });
}

// STICKY WITH NO TERMINAL ID (2026-12-25). Sticky mode binds a terminal, and a client that
// sends no x-maxpool-session has none: nothing kept the chat, so every turn was placed anew.
// Mac pool log, 2026-12-20 to 12-25: 20% of the refused turns that could be followed.
test('sticky, no terminal id: a chat stays on the account that holds its thread', async () => {
  const up = await anthropic();
  const p = await pool(up.port, NAMES, 'sticky');
  try {
    assert.deepEqual(await playChats(p.port), []);
    assert.ok(new Set(up.calls.map(c => c.login)).size > 1, 'new chats are still spread');
  } finally { await p.stop(); await up.stop(); }
});

test('sticky, no terminal id, own accounts beside a linked pool: no continued turn is refused', { timeout: 30_000 }, async () => {
  const up = await anthropic();
  // No preference between local and cloud, so both pools get chats.
  const p = await linked(up.port, { ...cloudDecides, hold: true, own: ['m1', 'm2'], order: { version: 1, first: 'any', providers: ['claude', 'codex', 'zai', 'kimi'] } });
  try {
    assert.deepEqual(await playChats(p.port), []);
    const logins = new Set(up.calls.map(c => c.login));
    assert.ok(['m1', 'm2'].some(n => logins.has(n)) && NAMES.some(n => logins.has(n)), 'both pools served chats');
  } finally { await p.stop(); await up.stop(); }
});

for (const [name, start] of Object.entries({ direct: pool, linked: port => linked(port, edgeDecides) })) {
  test(`${name}: a turn sent before the upstream closed the last reply still finds its thread`, { timeout: 30_000 }, async () => {
    const up = await anthropic({ holdOpen: true });
    const p = await start(up.port);
    const owners = __serverTest.threadOwners();
    try {
      const first = await send(p.port, { stream: true, thread: { type: 'create' }, messages: [{ role: 'user', content: 'hello' }] });
      const reader = first.body.getReader();
      let text = '';
      while (!text.includes('message_stop')) text += Buffer.from((await reader.read()).value).toString();
      const id = /"id":"([^"]+)"/.exec(text)[1];
      assert.ok(p.am.accounts.some(a => a.name === owners.threadOwner(id)), 'recorded under this pool\'s own row');
      const next = await send(p.port, { thread: { type: 'continue', previous_message_id: id }, messages: [{ role: 'user', content: 'and?' }] });
      assert.equal(next.status, 200, await next.text());
      const known = owners.threads.size;
      await (await send(p.port, { messages: [{ role: 'user', content: 'no thread' }] })).text();
      assert.equal(owners.threads.size, known, 'a plain reply names no thread');
      up.finish();
      while (!(await reader.read()).done) { /* drain */ }
    } finally { up.finish(); await p.stop(); await up.stop(); }
  });
}

for (const mode of ['balance', 'sticky']) test(`${mode}: a chat is not pinned to its thread: with the holder gone the turn is placed elsewhere and refused`, async () => {
  const up = await anthropic();
  const p = await pool(up.port, ['a1', 'a2'], mode);
  try {
    const next = chat(p.port, 'mover');
    assert.deepEqual(await next(), []);
    p.am.accounts.find(a => a.name === up.calls[0].login).enabled = false;
    assert.deepEqual(await next(), [400]);
    assert.notEqual(up.calls.at(-1).login, up.calls[0].login);
  } finally { await p.stop(); await up.stop(); }
});

const described = (body) => __serverTest.describeRequest({ method: 'POST', url: '/v1/messages', headers: {} }, Buffer.from(JSON.stringify(body)));

test('describeRequest: a known reply names the chat; an unknown one, a create and a plain turn keep the text hash', () => {
  const messages = [{ role: 'user', content: 'tail' }];
  const own = described({ messages }).conversationHash;
  __serverTest.threadOwners().noteThreadId('msg_known', 'a1', 'chat-of-the-thread');
  const cont = id => described({ messages, thread: { type: 'continue', previous_message_id: id } }).conversationHash;
  assert.equal(cont('msg_known'), 'chat-of-the-thread');
  assert.equal(cont('msg_unknown'), own);
  assert.equal(described({ messages, thread: { type: 'create' } }).conversationHash, own);
  assert.equal(described({ messages, diagnostics: { previous_message_id: 'msg_known' } }).conversationHash, own);
});

test('ThreadOwners: the chat survives the gate reading the thread', () => {
  const o = new ThreadOwners();
  o.noteThreadId('msg_1', 'a1', 'chat');
  o.shouldRefuse(null, 'a2', { kind: 'continue', previousMessageId: 'msg_1' });
  assert.equal(o.threadConversation('msg_1'), 'chat');
  assert.equal(o.threadOwner('msg_1'), 'a1');
  assert.equal(o.threadConversation('never'), null);
});
