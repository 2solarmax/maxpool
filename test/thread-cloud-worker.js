// A cloud pool in its own thread, for the linked tests: `src/server.js` keeps its thread
// records per process, so two pools in one process would share them and hide a missing one.
import { parentPort, workerData } from 'node:worker_threads';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

const { accounts, upstream, perPerson, owned = [] } = workerData;
const am = new AccountManager(accounts, 0.9, { routingMode: 'balance' });
const server = createProxyServer(am, {
  proxy: { clients: [{ name: 'max', key: 'mp-max' }] }, upstream, queue: { enabled: false },
  accounts: accounts.map(a => ({ name: a.name })), routing: { perPerson },
});
// The accounts already assigned to the linking person, as on a pool that has been running.
for (const name of owned) am.perPerson.assignments.set(name, { person: 'max', since: Date.now(), lastUse: Date.now() });
server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
