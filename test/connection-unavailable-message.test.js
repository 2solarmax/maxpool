import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('connection errors distinguish an interrupted reply from a drop before delivery', () => {
  const block = SRC.slice(SRC.indexOf("type: 'connection_unavailable',"));
  const [, message] = /message: ([\s\S]*?)\n\s*\},/.exec(block);
  assert.match(message, /^interrupted\s*\?/);
  assert.ok(message.includes('The reply was interrupted (${lastCode}). Check any actions already taken before continuing'));
  assert.ok(message.includes('The connection dropped before the reply started (${lastCode}). This is not a quota problem. Try sending the message again'));
  assert.doesNotMatch(message, /check your internet connection|every account|unstable/i);
});

// "Interrupted" is reserved for a reply the client has actually been shown. The
// decision reads the mark set when answer content is written, never "some bytes went
// out", and the mark belongs to ONE attempt: a later attempt that delivered nothing is
// not called interrupted because an earlier one did.
test('the interrupted wording is chosen by answer content delivered by this attempt', () => {
  const declaration = /const interrupted = ([^;]+);/.exec(SRC);
  assert.ok(declaration, 'the wording has a single decision point');
  assert.match(declaration[1], /^requestInfo\._answerDeliveredAt === attempt$/, 'compared with this attempt, not with any earlier one');
  const setters = [...SRC.matchAll(/requestInfo\._answerDeliveredAt = (\w+);/g)];
  assert.deepEqual(setters.map(m => m[1]).sort(), ['attempt', 'attemptSeq'], 'the direct path and the relay each set it');
  const direct = SRC.indexOf('requestInfo._answerDeliveredAt = attemptSeq;');
  const gate = SRC.lastIndexOf('carriesAnswer(chunk)', direct);
  assert.ok(gate > 0 && gate < direct && direct - gate < 600, 'direct: set only where answer content is written');
  const relay = SRC.indexOf('requestInfo._answerDeliveredAt = attempt;');
  const answered = SRC.lastIndexOf('linkAnswered) ', relay);
  assert.ok(answered > 0 && answered < relay && relay - answered < 400, 'relay: set only once answer content arrived');
  assert.doesNotMatch(SRC, /_answerDelivered\b(?!At)/, 'no request-wide mark remains');
});

// The empty startup events released from the silent hold are not the reply beginning, so
// they must not set the mark. A plain event scan counts them as payload (they carry a
// message_start), which is why the writer names them separately.
test('the empty startup events released from the silent hold do not mark the reply as begun', () => {
  const writer = SRC.indexOf('const realWrite = (chunk) => {');
  const setter = SRC.indexOf('requestInfo._answerDeliveredAt = attemptSeq;');
  assert.ok(writer > 0 && setter > writer && setter - writer < 1200, 'the mark is set inside the writer');
  const body = SRC.slice(writer, setter);
  assert.match(body, /if \(onlyStartupSoFar && !isEmptyThinkingPrefix\(chunk, \{ phase: 'start' \}\)\) onlyStartupSoFar = false;/,
    'the writer drops the startup-only state as soon as a chunk carries more than startup events');
  assert.match(body, /status < 300 && !onlyStartupSoFar && carriesAnswer\(chunk\)/,
    'and sets the mark only for a chunk that is not startup-only and carries answer content');
  const armed = SRC.indexOf('onlyStartupSoFar = true;');
  const holdArmed = SRC.indexOf('requestInfo._emptyThinkingHoldUsed = true;');
  assert.ok(armed > 0 && Math.abs(armed - holdArmed) < 200, 'the state is armed exactly when the silent hold is armed');
  assert.equal(SRC.split('onlyStartupSoFar = true;').length - 1, 1, 'armed in one place only');
});
