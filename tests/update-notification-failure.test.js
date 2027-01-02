'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const root = path.resolve(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const functionSource = main.match(/function showUpdateNotification\(notice\) \{[\s\S]*?\n\}\n/);
assert.ok(functionSource, 'showUpdateNotification is present in main.js');

const NOTICE = { key: 'available:0.3.0', title: 'Update', body: 'Version 0.3.0 is available.', kind: 'available', version: '0.3.0' };

function evaluate(Notification, { live = new Set(), notified = new Set(), removed = [] } = {}) {
  const sandbox = {
    Notification,
    updateNotificationPolicy: () => ({ show: true, silent: false, defer: false }),
    liveUpdateNotifications: live,
    notifiedUpdateKeys: notified,
    unpersistAnnouncedUpdateKey: (key) => removed.push(key),
    win: { isDestroyed: () => false, isFocused: () => false, show() {}, focus() {} },
    state: { capturing: false },
    desiredCapturing: false,
    screenLocked: false,
    deferredUpdateNotice: null,
    send() {},
    console: { log() {}, warn() {}, error() {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${functionSource[0]}\nthis.showUpdateNotification = showUpdateNotification;`, sandbox, { filename: 'main.js:showUpdateNotification' });
  return { sandbox, live, notified, removed };
}

test('a notification that fails synchronously is not recorded as delivered', () => {
  class SyncFail extends EventEmitter {
    static isSupported() { return true; }
    show() { this.emit('failed', {}, new Error('not allowed')); }
  }
  const { sandbox, live, notified } = evaluate(SyncFail);
  assert.equal(sandbox.showUpdateNotification(NOTICE), false);
  assert.equal(notified.size, 0, 'the failed notice is not marked announced');
  assert.equal(live.size, 0, 'the failed notification object is released');
});

test('a notification that fails asynchronously removes the already recorded key', async () => {
  class AsyncFail extends EventEmitter {
    static isSupported() { return true; }
    show() { setImmediate(() => this.emit('failed', {}, new Error('denied'))); }
  }
  const notified = new Set([NOTICE.key]);
  const { sandbox, live, removed } = evaluate(AsyncFail, { notified });
  assert.equal(sandbox.showUpdateNotification(NOTICE), true);
  notified.add(NOTICE.key); // simulates handleUpdateState recording it after a "successful" show
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(notified.has(NOTICE.key), false, 'the failed notice is forgotten in memory');
  assert.deepEqual(removed, [NOTICE.key], 'and its persisted key is removed');
  assert.equal(live.size, 0);
});
