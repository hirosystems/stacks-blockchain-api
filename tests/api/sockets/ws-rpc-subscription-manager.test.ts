import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { describe, test, beforeEach, afterEach, mock } from 'node:test';
import type WebSocket from 'ws';
import { SubscriptionManager } from '../../../src/api/routes/ws/channels/ws-rpc-channel.ts';

class FakeSocket extends EventEmitter {
  pings = 0;
  ping() {
    this.pings++;
  }
}

function fakeSocket() {
  return new FakeSocket() as FakeSocket & WebSocket;
}

describe('ws-rpc SubscriptionManager', () => {
  let manager: SubscriptionManager;

  beforeEach(() => {
    mock.timers.enable({ apis: ['setInterval'] });
    manager = new SubscriptionManager();
  });

  afterEach(() => {
    manager.close();
    mock.timers.reset();
  });

  test('duplicate subscriptions do not accumulate socket listeners', () => {
    const client = fakeSocket();
    for (let i = 0; i < 100; i++) {
      manager.addSubscription(client, 'block');
    }
    assert.equal(client.listenerCount('close'), 1);
    assert.equal(client.listenerCount('pong'), 1);
    assert.deepEqual([...manager.subscriptions.keys()], ['block']);
  });

  test('distinct subscriptions share one set of socket listeners', () => {
    const client = fakeSocket();
    manager.addSubscription(client, 'tx-a');
    manager.addSubscription(client, 'tx-b');
    assert.equal(client.listenerCount('close'), 1);
    assert.equal(client.listenerCount('pong'), 1);
  });

  test('listeners are removed with the last subscription', () => {
    const client = fakeSocket();
    manager.addSubscription(client, 'tx-a');
    manager.addSubscription(client, 'tx-b');

    manager.removeSubscription(client, 'tx-a');
    assert.equal(client.listenerCount('close'), 1);
    assert.equal(client.listenerCount('pong'), 1);

    manager.removeSubscription(client, 'tx-b');
    assert.equal(client.listenerCount('close'), 0);
    assert.equal(client.listenerCount('pong'), 0);
    assert.equal(manager.clients.size, 0);
    assert.equal(manager.subscriptions.size, 0);
  });

  test('closing a socket removes all of its subscriptions and listeners', () => {
    const client = fakeSocket();
    const other = fakeSocket();
    manager.addSubscription(client, 'tx-a');
    manager.addSubscription(client, 'tx-b');
    manager.addSubscription(other, 'tx-a');

    client.emit('close');
    assert.equal(client.listenerCount('close'), 0);
    assert.equal(client.listenerCount('pong'), 0);
    assert.deepEqual([...manager.subscriptions.keys()], ['tx-a']);
    assert.deepEqual([...manager.subscriptions.get('tx-a')!], [other]);
  });

  test('heartbeat keeps every subscription of a live client', () => {
    const client = fakeSocket();
    manager.addSubscription(client, 'tx-a');
    manager.addSubscription(client, 'tx-b');

    for (let i = 0; i < 3; i++) {
      mock.timers.tick(manager.heartbeatIntervalMs);
      client.emit('pong');
    }
    // One ping per heartbeat, not one per topic.
    assert.equal(client.pings, 3);
    assert.deepEqual([...manager.subscriptions.keys()], ['tx-a', 'tx-b']);
  });

  test('unsubscribing one topic keeps the client alive for its other topics', () => {
    const client = fakeSocket();
    manager.addSubscription(client, 'tx-a');
    manager.addSubscription(client, 'tx-b');
    manager.removeSubscription(client, 'tx-a');

    mock.timers.tick(manager.heartbeatIntervalMs);
    assert.deepEqual([...manager.subscriptions.keys()], ['tx-b']);
    assert.equal(client.pings, 1);
  });

  test('heartbeat drops clients that stop answering pings', () => {
    const client = fakeSocket();
    manager.addSubscription(client, 'tx-a');
    manager.addSubscription(client, 'tx-b');

    mock.timers.tick(manager.heartbeatIntervalMs); // ping, no pong
    mock.timers.tick(manager.heartbeatIntervalMs); // dead
    assert.equal(manager.subscriptions.size, 0);
    assert.equal(manager.clients.size, 0);
    assert.equal(client.listenerCount('pong'), 0);
    assert.equal(manager.heartbeatInterval, undefined);
  });
});
