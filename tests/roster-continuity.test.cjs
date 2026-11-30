const { test } = require('node:test');
const assert = require('node:assert/strict');

test('local draft ciphertext is isolated by admin key, team and month and rejects tampering', async () => {
  const { draftVault } = await import('../js/roster-continuity.js');
  const map = new Map(), storage = { getItem: id => map.get(id), setItem: (id, value) => map.set(id, value) };
  const first = 'a'.repeat(64), second = 'b'.repeat(64), secret = 'c'.repeat(64), otherSecret = 'd'.repeat(64);
  const vault = draftVault(storage, first, secret);
  const scope = 'Affiliate.2026-12', otherScope = 'CSP.2026-12';
  const data = { draft: { cells: { 'TEST|2026-12-01': 'AL' } } };
  await vault.write(scope, data);
  assert.deepEqual(await vault.read(scope), data);
  assert.equal(await draftVault(storage, second, otherSecret).read(scope), null);
  await assert.rejects(draftVault(storage, first, otherSecret).read(scope));
  const [[address, sealed]] = [...map];
  assert.doesNotMatch(sealed, /TEST|2026-12-01/);
  map.set(address.replace(scope, otherScope), sealed);
  await assert.rejects(vault.read(otherScope));
  const envelope = JSON.parse(sealed);
  envelope.content = (envelope.content[0] === 'A' ? 'B' : 'A') + envelope.content.slice(1);
  map.set(address, JSON.stringify(envelope));
  await assert.rejects(vault.read(scope));
});
