// Preloaded into a spawned process (NODE_OPTIONS=--require). Every TCP connect starts
// SLOW_CONNECT_MS late, as on a Mac whose firewall is busy, and the host `slow.test` has two
// addresses: 127.0.0.1, and 127.0.0.2, where nothing listens.
/* global require */
const dns = require('node:dns');
const { TCP } = process.binding('tcp_wrap');

const connect = TCP.prototype.connect;
TCP.prototype.connect = function (...args) {
  setTimeout(() => connect.apply(this, args), Number(process.env.SLOW_CONNECT_MS));
  return 0;
};

const lookup = dns.lookup;
dns.lookup = function (host, options, callback) {
  if (host !== 'slow.test') return lookup.call(this, host, options, callback);
  const all = ['127.0.0.1', '127.0.0.2'].map(address => ({ address, family: 4 }));
  process.nextTick(() => (options.all ? callback(null, all) : callback(null, all[0].address, 4)));
};
