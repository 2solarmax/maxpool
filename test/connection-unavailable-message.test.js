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
// decision reads the flag set when answer content is written, never "some bytes went out".
test('the interrupted wording is chosen by delivered answer content, not by any bytes sent', () => {
  const declaration = /const interrupted = ([^;]+);/.exec(SRC);
  assert.ok(declaration, 'the wording has a single decision point');
  assert.match(declaration[1], /requestInfo\._answerDelivered === true/);
  const setter = SRC.indexOf('requestInfo._answerDelivered = true;');
  assert.ok(setter > 0, 'the flag is set');
  const gate = SRC.lastIndexOf('carriesAnswer(chunk)', setter);
  assert.ok(gate > 0 && gate < setter && setter - gate < 600, 'set only where answer content is written');
});
