import assert from 'node:assert/strict';
import test from 'node:test';
import { customerId, skipReason } from '../src/adapters/baileys.js';

test('customer addresses: phone, LID and hosted business numbers are customers', () => {
  assert.equal(customerId('201000004567@s.whatsapp.net'), '201000004567');
  assert.equal(customerId('201000004567:12@s.whatsapp.net'), '201000004567');
  assert.equal(customerId('123456789012345@lid'), '123456789012345@lid');
  assert.equal(customerId('201000004567@hosted'), '201000004567');
  assert.equal(customerId('120363000000000000@g.us'), undefined);
  assert.equal(customerId('status@broadcast'), undefined);
  assert.equal(customerId(undefined), undefined);
});

test('skip reasons name the kind of address, never the number', () => {
  assert.equal(skipReason('120363000000000000@g.us'), 'group');
  assert.equal(skipReason('status@broadcast'), 'status');
  assert.equal(skipReason('1234@broadcast'), 'broadcast');
  assert.equal(skipReason('120363000000000000@newsletter'), 'newsletter');
  assert.equal(skipReason('201000004567@hosted.lid'), 'address:hosted.lid');
  assert.ok(!/\d/.test(skipReason('201000004567@weird9')));
});
