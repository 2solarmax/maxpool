// A transcript scrubber can rewrite the BASE64 of an image inside a stored tool result,
// leaving bytes that are not valid base64. Every provider rejects that body with a 400
// that names no usable coordinate ("messages[0].content[0].file must contain ..."), so
// the client's retry loop could never leave the error. The transcript is the client's
// own history: the repair replaces each unreadable image with a text placeholder and
// keeps every other block, so the tool pairing and the rest of the conversation survive.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { __serverTest, createProxyServer } from '../src/server.js';

const T = (text) => ({ type: 'text', text });
const img = (data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
const GOOD = Buffer.from('png-bytes-good').toString('base64');       // valid base64
const BAD = `AAAA${'[REDACTED-CREDENTIAL:square-access-token]'}BBBB`; // marker inside base64
const toolTurn = (id, inner) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: inner }, T('next')] });
const body = () => JSON.stringify({
  model: 'claude-sonnet-5-5', max_tokens: 16, stream: false,
  messages: [
    { role: 'user', content: [T('look')] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] },
    toolTurn('toolu_1', [img(BAD)]),
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_2', name: 'Read', input: {} }] },
    toolTurn('toolu_2', [T('text beside image'), img(GOOD)]),
    { role: 'user', content: [T('say ok')] },
  ],
});

const unit = __serverTest;

test('repair replaces only the unreadable image and leaves the rest of the body intact', () => {
  const { body: fixed, replaced } = unit.replaceUnreadableImages(Buffer.from(body()));
  assert.equal(replaced, 1);
  const json = JSON.parse(fixed.toString());
  assert.deepEqual(json.messages[2].content[0].content[0].type, 'text', 'bad image becomes a placeholder');
  assert.deepEqual(json.messages[4].content[0].content[1], img(GOOD), 'valid image untouched');
  assert.equal(json.messages[2].content[0].tool_use_id, 'toolu_1', 'tool pairing kept');
  assert.deepEqual(json.messages[4].content.slice(1), [T('next')], 'sibling blocks kept');
  assert.equal(json.model, 'claude-sonnet-5-5', 'nothing else rewritten');
});

test('a body with no unreadable image is returned untouched (null body)', () => {
  const clean = JSON.stringify({ messages: [{ role: 'user', content: [img(GOOD)] }] });
  assert.deepEqual(unit.replaceUnreadableImages(Buffer.from(clean)), { body: null, replaced: 0 });
});

test('an unreadable image on a USER turn is replaced too', () => {
  const b = JSON.stringify({ messages: [{ role: 'user', content: [img(BAD), T('hi')] }] });
  const { body: fixed, replaced } = unit.replaceUnreadableImages(Buffer.from(b));
  assert.equal(replaced, 1);
  assert.equal(JSON.parse(fixed.toString()).messages[0].content[0].type, 'text');
});

test('the rejection matcher knows both providers and nothing else', () => {
  assert.equal(unit.isUnreadableImageRejection(E1214), true);
  assert.equal(unit.isUnreadableImageRejection('{"error":{"message":"messages.396.content.1.tool_result.content.0.image.source.base64: invalid base64 data"}}'), true);
  assert.equal(unit.isUnreadableImageRejection('[1210][Invalid API parameter, please check the documentation.]'), false);
  assert.equal(unit.isUnreadableImageRejection('prompt is too long: 1523135 tokens > 1000000 maximum'), false);
  assert.equal(unit.isUnreadableImageRejection(''), false);
});

test('repair is idempotent', () => {
  const first = unit.replaceUnreadableImages(Buffer.from(body()));
  assert.deepEqual(unit.replaceUnreadableImages(first.body), { body: null, replaced: 0 });
});

const E1214 = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', code: '1214',
  message: '[1214][messages[0].content[0].file must contain at least one of file_id, file_url, or file_data][fixture]' } });

async function rig(t) {
  const am = new AccountManager([], 0.9, { routingMode: 'sticky', providers: { zai: { claudeFallback: 'when-exhausted' } } });
  am.loadConfigProviders([{ name: 'fixture', provider: 'zai', token: 'fixture' }]);
  const client = globalThis.fetch;
  const posts = [];
  const json = (data, status = 200) => new globalThis.Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  const state = { reject: (b) => b.includes(BAD) };
  globalThis.fetch = async (url, init) => {
    if (!new URL(url).pathname.endsWith('/messages')) throw Error('unexpected network call');
    posts.push(String(init.body));
    if (state.reject(String(init.body))) return json(JSON.parse(E1214), 400);
    return json({ id: 'msg_1', type: 'message', role: 'assistant', model: 'glm-5.4',
      content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
  };
  const proxy = createProxyServer(am, { proxy: { apiKey: 'fixture' }, queue: { enabled: false } });
  t.after(() => { globalThis.fetch = client; proxy.close(); proxy.closeAllConnections(); });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const send = async (payload, session) => {
    const headers = { 'content-type': 'application/json', 'x-maxpool-api-key': 'fixture', 'x-maxpool-profile': 'all', 'x-maxpool-provider': 'zai' };
    if (session) headers['x-maxpool-session'] = session;
    const res = await client(`http://127.0.0.1:${proxy.address().port}/v1/messages`, { method: 'POST', headers, body: payload });
    return { status: res.status, out: await res.json() };
  };
  return { posts, send, state };
}

test('end to end: a provider 1214 is repaired and the same request is answered', async t => {
  const { posts, send } = await rig(t);
  const { status, out } = await send(body());
  assert.equal(status, 200, JSON.stringify(out));
  assert.equal(out.content[0].text, 'ok');
  assert.equal(posts.length, 2, 'one rejected send, one repaired send');
  assert.ok(posts[0].includes(BAD), 'the first send carries the damaged image');
  assert.ok(!posts[1].includes(BAD) && posts[1].includes(GOOD), 'the repaired send drops only the damaged image');
});

test('end to end: a latched session is repaired before the first send on its next turn', async t => {
  const { posts, send } = await rig(t);
  assert.equal((await send(body(), 'sess-latched')).status, 200);
  assert.equal(posts.length, 2);
  assert.equal((await send(body(), 'sess-latched')).status, 200);
  assert.equal(posts.length, 3, 'the second turn sends once');
  assert.ok(!posts[2].includes(BAD), 'and that send is already repaired');
});

test('end to end: a 1214 with no unreadable image surfaces unchanged after one send', async t => {
  const { posts, send, state } = await rig(t);
  state.reject = () => true;
  const clean = JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 16, stream: false,
    messages: [{ role: 'user', content: [img(GOOD), T('hi')] }] });
  const { status, out } = await send(clean);
  assert.equal(status, 400);
  assert.match(JSON.stringify(out), /1214/);
  assert.equal(posts.length, 1, 'nothing to repair, so nothing is resent');
});
