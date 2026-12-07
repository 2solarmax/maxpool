// A provider rejecting the request SHAPE (z.ai 1210) must route to Claude, not surface.
//
// Driver 2026-09-09: two `[1210][Invalid API parameter, please check the documentation.]`
// replies from z.ai reached a live session as a hard API error. A 4xx is non-retriable in
// maxpool, so it was terminal — even though nine Claude accounts sat idle and z.ai's
// message names no field, leaving the user nothing to act on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { __serverTest } from '../src/server.js';

const { isProviderParamRejection, describeBodyShape } = __serverTest;

// The two real bodies, captured from the live log and from a direct probe of z.ai.
const GENERIC_1210 = '{"type":"error","error":{"type":"invalid_request_error","code":"1210","message":"[1210][Invalid API parameter, please check the documentation.][20260909190626ca91516b53ea4e5c]"}}';
const MAXTOK_1210  = '{"type":"error","error":{"type":"invalid_request_error","code":"1210","message":"[1210][The max_tokens parameter is illegal]"}}';

test('matches the z.ai parameter-rejection code family, in both message shapes', () => {
  assert.equal(isProviderParamRejection(GENERIC_1210), true);
  assert.equal(isProviderParamRejection(MAXTOK_1210), true);
  assert.equal(isProviderParamRejection('[1210][Invalid API parameter]'), true);
});

test('does NOT fire on errors that already name their field — those keep their own message', () => {
  // Anthropic 400s are self-describing; re-routing them would hide a real client fault.
  assert.equal(isProviderParamRejection('{"error":{"type":"invalid_request_error","message":"messages.4.content.0.thinking.signature: Field required"}}'), false);
  assert.equal(isProviderParamRejection('{"error":{"message":"max_tokens: must be <= 64000"}}'), false);
  // z.ai's OTHER codes are separate faults and must not be swept in by a loose regex.
  assert.equal(isProviderParamRejection('{"error":{"code":"1213","message":"[1213][The prompt parameter was not recorded]"}}'), false);
  assert.equal(isProviderParamRejection('{"error":{"code":"1113","message":"[1113][quota]"}}'), false);
  assert.equal(isProviderParamRejection('rate limit exceeded'), false);
  assert.equal(isProviderParamRejection(''), false);
  assert.equal(isProviderParamRejection(null), false);
});

test('a bare 1210 inside unrelated prose does not match by accident', () => {
  // The code must look like a code, not a number that happens to appear.
  assert.equal(isProviderParamRejection('processed 1210 tokens'), false);
  assert.equal(isProviderParamRejection('request_id 4412108'), false);
});

// ── the diagnostic that makes the NEXT one solvable ───────────────────────────

test('the shape log records the fields a 1210 could be about, and no content', () => {
  const secret = 'CONFIDENTIALPROMPTTEXT';
  const out = describeBodyShape(Buffer.from(JSON.stringify({
    model: 'glm-5.3', max_tokens: 64000, stream: true,
    system: [{ type: 'text', text: secret }],
    tools: [{ name: 't', description: secret }],
    messages: [{ role: 'user', content: [{ type: 'text', text: secret }] }],
  })));
  assert.ok(!out.includes(secret), `leaked transcript content: ${out}`);
  assert.match(out, /max_tokens=64000/);
  assert.match(out, /model=glm-5\.3/);
  assert.match(out, /tools=1/);
});

// ── z.ai's current envelope (seen from 2026-12-04) ────────────────────────────
//
// Every GLM rejection in the cloud pool's logs from 2026-12-04 to 2026-12-07 (19 of them,
// ten accounts, glm-5.4) arrived as `[400][Invalid API parameter, …]` — the same generic
// message, with the inner code now 400 instead of 1210. None used 1210, so the recovery
// above never ran and each one reached a live session as a bare API error.
const GENERIC_400 = '{"type":"error","error":{"type":"invalid_request_error","code":"400","message":"[400][Invalid API parameter, please check the documentation.][202612071504242c98ee07c40a4b29]"}}';

test('matches the generic invalid-parameter envelope when z.ai labels it 400', () => {
  assert.equal(isProviderParamRejection(GENERIC_400), true);
  assert.equal(isProviderParamRejection('[400][Invalid API parameter, please check the documentation.][20261207150505bfe4453f41ae467e]'), true);
});

test('a 400 code alone, or another 400 message, is not the generic envelope', () => {
  // Only the exact generic wording means "this provider will not take a body Anthropic
  // accepts". A 400 that says anything else keeps its own message.
  assert.equal(isProviderParamRejection('{"error":{"code":"400","message":"[400][The max_tokens parameter is illegal]"}}'), false);
  assert.equal(isProviderParamRejection('{"error":{"code":400,"message":"Bad request"}}'), false);
  assert.equal(isProviderParamRejection('HTTP 400 Invalid API parameter'), false);
  assert.equal(isProviderParamRejection('[4000][Invalid API parameter, please check the documentation.]'), false);
});
