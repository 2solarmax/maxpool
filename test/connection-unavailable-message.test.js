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
