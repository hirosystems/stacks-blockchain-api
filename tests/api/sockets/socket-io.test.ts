import { io } from 'socket.io-client';
import { ApiServer, startApiServer } from '../../../src/api/init.ts';
import { DbAssetEventTypeId, DbTxStatus } from '../../../src/datastore/common.ts';
import { TestBlockBuilder, testMempoolTx } from '../test-builders.ts';
import { PgWriteStore } from '../../../src/datastore/pg-write-store.ts';
import { migrate } from '../../test-helpers.ts';
import { Waiter, waiter } from '@stacks/api-toolkit';
import SocketIoClient from '../../../client/src/socket-io/index.ts';
import {
  AddressStxBalanceResponse,
  AddressTransactionWithTransfers,
  Block,
  MempoolTransaction,
  NftEvent,
  Transaction,
} from '../../../client/src/types.ts';
import { Socket } from 'node:net';
import { ENV } from '../../../src/env.ts';
import assert from 'node:assert/strict';
import { describe, test, beforeEach, afterEach } from 'node:test';
import { STACKS_TESTNET } from '@stacks/network';
import * as prom from 'prom-client';
import { SocketIOChannel } from '../../../src/api/routes/ws/channels/socket-io-channel.ts';
import { WebSocketPrometheus } from '../../../src/api/routes/ws/web-socket-prometheus.ts';

// Registers global prom-client metrics, so it can only be created once per process.
let socketIoPrometheus: WebSocketPrometheus | undefined;

describe('socket-io', () => {
  let apiServer: ApiServer;
  let db: PgWriteStore;

  beforeEach(async () => {
    await migrate('up');
    db = await PgWriteStore.connect({ usageName: 'tests', skipMigrations: true });
    apiServer = await startApiServer({
      datastore: db,
      chainId: STACKS_TESTNET.chainId,
    });
  });

  afterEach(async () => {
    await apiServer.terminate();
    await db?.close();
    await migrate('down');
  });

  test('socket-io-client > reconnect', async () => {
    const serverSocketConnectWaiter = waiter<Socket>();
    apiServer.server.once('upgrade', (_req, socket: Socket) => {
      serverSocketConnectWaiter.finish(socket);
    });

    const client = new SocketIoClient.StacksApiSocketClient({
      url: `http://${apiServer.address}`,
      // socketOpts: { reconnection: false },
    });

    const updateWaiter: Waiter<Block> = waiter();
    const subResult = client.subscribeBlocks(block => updateWaiter.finish(block));

    // subscriptions should be saved in the client query obj
    assert.equal(
      (client.socket.io.opts.query as { subscriptions?: string }).subscriptions,
      'block'
    );

    // wait for initial client connection
    await new Promise<void>(resolve => client.socket.once('connect', resolve));

    const connectAttempt = waiter();
    client.socket.io.once('reconnect_attempt', attempt => {
      // subscriptions should be saved in the client query obj
      assert.equal(
        (client.socket.io.opts.query as { subscriptions?: string }).subscriptions,
        'block'
      );
      connectAttempt.finish();
    });

    const reconnectWaiter = waiter();
    client.socket.io.once('reconnect', () => reconnectWaiter.finish());

    // force kill client connection on the server to trigger reconnect
    const serverSocket = await serverSocketConnectWaiter;
    serverSocket.resetAndDestroy();

    await connectAttempt;
    await reconnectWaiter;

    // ensure client still waiting for block update
    assert.equal(updateWaiter.isFinished, false);

    const block = new TestBlockBuilder({ block_hash: '0x1234', burn_block_hash: '0x5454' })
      .addTx({ tx_id: '0x4321' })
      .build();
    await db.update(block);

    const result = await updateWaiter;
    try {
      assert.equal(result.hash, '0x1234');
      assert.equal(result.burn_block_hash, '0x5454');
      assert.equal(result.txs[0], '0x4321');
    } finally {
      subResult.unsubscribe();
      client.socket.close();
    }
  });

  test('socket-io-client > block updates', async () => {
    const client = new SocketIoClient.StacksApiSocketClient({
      url: `http://${apiServer.address}`,
      socketOpts: { reconnection: false },
    });

    const updateWaiter: Waiter<Block> = waiter();
    const subResult = client.subscribeBlocks(block => updateWaiter.finish(block));

    const block = new TestBlockBuilder({ block_hash: '0x1234', burn_block_hash: '0x5454' })
      .addTx({ tx_id: '0x4321' })
      .build();
    await db.update(block);

    const result = await updateWaiter;
    try {
      assert.equal(result.hash, '0x1234');
      assert.equal(result.burn_block_hash, '0x5454');
      assert.equal(result.txs[0], '0x4321');
    } finally {
      subResult.unsubscribe();
      client.socket.close();
    }
  });

  test('socket-io-client > tx updates', async () => {
    const client = new SocketIoClient.StacksApiSocketClient({
      url: `http://${apiServer.address}`,
      socketOpts: { reconnection: false },
    });

    const mempoolWaiter: Waiter<MempoolTransaction> = waiter();
    const txWaiters: Waiter<MempoolTransaction | Transaction>[] = [waiter(), waiter()];

    const mempoolSub = client.subscribeMempool(tx => mempoolWaiter.finish(tx));
    const txSub = client.subscribeTransaction('0x01', tx => {
      if (tx.tx_status === 'pending') {
        txWaiters[0].finish(tx);
      } else {
        txWaiters[1].finish(tx);
      }
    });

    const block = new TestBlockBuilder().addTx().build();
    await db.update(block);

    const mempoolTx = testMempoolTx({
      tx_id: '0x01',
      status: DbTxStatus.Pending,
      sender_address: 'TEST',
    });
    await db.updateMempoolTxs({ mempoolTxs: [mempoolTx] });
    const mempoolResult = await mempoolWaiter;
    const txResult = await txWaiters[0];

    const block2 = new TestBlockBuilder({
      block_height: 2,
      block_hash: '0x02',
      index_block_hash: '0x02',
      parent_index_block_hash: block.block.index_block_hash,
      parent_block_hash: block.block.block_hash,
    })
      .addTx({ tx_id: '0x01' })
      .build();
    await db.update(block2);
    const txConfirmedResult = await txWaiters[1];

    try {
      assert.equal(mempoolResult.tx_status, 'pending');
      assert.equal(mempoolResult.tx_id, '0x01');
      assert.equal(txResult.tx_status, 'pending');
      assert.equal(txResult.tx_id, '0x01');
      assert.equal(txConfirmedResult.tx_id, '0x01');
      assert.equal(txConfirmedResult.tx_status, 'success');
    } finally {
      mempoolSub.unsubscribe();
      txSub.unsubscribe();
      client.socket.close();
    }
  });

  test('socket-io > block updates', async () => {
    const address = apiServer.address;
    const socket = io(`http://${address}`, {
      reconnection: false,
      query: { subscriptions: 'block' },
    });
    const updateWaiter: Waiter<Block> = waiter();
    socket.on('block', block => {
      updateWaiter.finish(block);
    });

    const block = new TestBlockBuilder({ block_hash: '0x1234', burn_block_hash: '0x5454' })
      .addTx({ tx_id: '0x4321' })
      .build();
    await db.update(block);

    const result = await updateWaiter;
    try {
      assert.equal(result.hash, '0x1234');
      assert.equal(result.burn_block_hash, '0x5454');
      assert.equal(result.txs[0], '0x4321');
    } finally {
      socket.emit('unsubscribe', 'block');
      socket.close();
    }
  });

  test('socket-io > tx updates', async () => {
    const address = apiServer.address;
    const socket = io(`http://${address}`, {
      reconnection: false,
      query: { subscriptions: 'mempool,transaction:0x01' },
    });
    const mempoolWaiter: Waiter<MempoolTransaction> = waiter();
    const txWaiters: Waiter<MempoolTransaction | Transaction>[] = [waiter(), waiter()];
    socket.on('mempool', tx => {
      mempoolWaiter.finish(tx);
    });
    socket.on('transaction:0x01', tx => {
      if (tx.tx_status === 'pending') {
        txWaiters[0].finish(tx);
      } else {
        txWaiters[1].finish(tx);
      }
    });

    const block = new TestBlockBuilder().addTx().build();
    await db.update(block);

    const mempoolTx = testMempoolTx({
      tx_id: '0x01',
      status: DbTxStatus.Pending,
      sender_address: 'TEST',
    });
    await db.updateMempoolTxs({ mempoolTxs: [mempoolTx] });
    const mempoolResult = await mempoolWaiter;
    const txResult = await txWaiters[0];

    const block2 = new TestBlockBuilder({
      block_height: 2,
      block_hash: '0x02',
      index_block_hash: '0x02',
      parent_index_block_hash: block.block.index_block_hash,
      parent_block_hash: block.block.block_hash,
    })
      .addTx({ tx_id: '0x01' })
      .build();
    await db.update(block2);
    const txConfirmedResult = await txWaiters[1];

    try {
      assert.equal(mempoolResult.tx_status, 'pending');
      assert.equal(mempoolResult.tx_id, '0x01');
      assert.equal(txResult.tx_status, 'pending');
      assert.equal(txResult.tx_id, '0x01');
      assert.equal(txConfirmedResult.tx_id, '0x01');
      assert.equal(txConfirmedResult.tx_status, 'success');
    } finally {
      socket.emit('unsubscribe', 'mempool');
      socket.emit('unsubscribe', 'transaction:0x01');
      socket.close();
    }
  });

  test('socket-io > mempool txs', async () => {
    const address = apiServer.address;
    const socket = io(`http://${address}`, {
      reconnection: false,
      query: { subscriptions: 'mempool' },
    });
    const txWaiters: Waiter<MempoolTransaction>[] = [waiter()];
    socket.on('mempool', tx => {
      if (tx.tx_status === 'pending') {
        txWaiters[0].finish(tx);
      }
    });

    const block1 = new TestBlockBuilder({ block_height: 1, index_block_hash: '0x01' })
      .addTx({ tx_id: '0x0101' })
      .build();
    await db.update(block1);
    const mempoolTx = testMempoolTx({
      tx_id: '0x01',
      status: DbTxStatus.Pending,
      sender_address: 'TEST',
    });
    await db.updateMempoolTxs({ mempoolTxs: [mempoolTx] });
    const pendingResult = await txWaiters[0];

    try {
      assert.equal(pendingResult.tx_id, '0x01');
      assert.equal(pendingResult.tx_status, 'pending');
    } finally {
      socket.emit('unsubscribe', 'mempool');
      socket.close();
    }
  });

  test('socket-io > address tx updates', async () => {
    const addr1 = 'ST28D4Q6RCQSJ6F7TEYWQDS4N1RXYEP9YBWMYSB97';
    const socket = io(`http://${apiServer.address}`, {
      reconnection: false,
      query: { subscriptions: `address-transaction:${addr1}` },
    });
    let updateIndex = 0;
    const addrTxUpdates: Waiter<AddressTransactionWithTransfers>[] = [waiter(), waiter()];
    socket.on(`address-transaction:${addr1}`, (_, tx) => {
      addrTxUpdates[updateIndex++]?.finish(tx);
    });

    const block = new TestBlockBuilder({
      block_height: 1,
      block_hash: '0x01',
      index_block_hash: '0x01',
    })
      .addTx({ tx_id: '0x8912', sender_address: addr1, token_transfer_amount: 100n, fee_rate: 50n })
      .addTxStxEvent({ sender: addr1, amount: 100n })
      .build();
    await db.update(block);
    const blockResult = await addrTxUpdates[0];

    const block2 = new TestBlockBuilder({
      block_height: 2,
      block_hash: '0x02',
      index_block_hash: '0x02',
      parent_index_block_hash: '0x01',
      parent_block_hash: '0x01',
    })
      .addTx({
        tx_id: '0x8913',
        sender_address: addr1,
        token_transfer_amount: 150n,
        fee_rate: 50n,
      })
      .addTxStxEvent({ sender: addr1, amount: 150n })
      .build();
    await db.update(block2);
    const block2Result = await addrTxUpdates[1];

    try {
      assert.equal(blockResult.tx.tx_id, '0x8912');
      assert.equal(blockResult.stx_sent, '150'); // Incl. fees
      assert.equal(blockResult.stx_transfers[0].amount, '100');
      assert.equal(block2Result.tx.tx_id, '0x8913');
      assert.equal(block2Result.stx_sent, '200'); // Incl. fees
      assert.equal(block2Result.stx_transfers[0].amount, '150');
    } finally {
      socket.emit('unsubscribe', `address-transaction:${addr1}`);
      socket.close();
    }
  });

  test('socket-io > address balance updates', async () => {
    const addr2 = 'STB44HYPYAT2BB2QE513NSP81HTMYWBJP02HPGK6';
    const address = apiServer.address;
    const socket = io(`http://${address}`, {
      reconnection: false,
      query: { subscriptions: `address-stx-balance:${addr2}` },
    });
    const updateWaiter: Waiter<AddressStxBalanceResponse> = waiter();

    socket.on(`address-stx-balance:${addr2}`, (_, tx) => {
      updateWaiter.finish(tx);
    });
    const block = new TestBlockBuilder()
      .addTx({
        token_transfer_recipient_address: addr2,
        token_transfer_amount: 100n,
      })
      .addTxStxEvent({ recipient: addr2, amount: 100n })
      .build();
    await db.update(block);

    const result = await updateWaiter;
    try {
      assert.equal(result.balance, '100');
    } finally {
      socket.emit('unsubscribe', `address-stx-balance:${addr2}`);
      socket.close();
    }
  });

  test('socket-io > nft event updates', async () => {
    const crashPunks = 'SP3QSAJQ4EA8WXEDSRRKMZZ29NH91VZ6C5X88FGZQ.crashpunks-v2::crashpunks-v2';
    const wastelandApes =
      'SP2KAF9RF86PVX3NEE27DFV1CQX0T4WGR41X3S45C.wasteland-apes-nft::Wasteland-Apes';
    const valueHex1 = '0x0100000000000000000000000000000d55';
    const valueHex2 = '0x0100000000000000000000000000000095';
    const stxAddress1 = 'STB44HYPYAT2BB2QE513NSP81HTMYWBJP02HPGK6';

    const address = apiServer.address;
    const socket = io(`http://${address}`, {
      reconnection: false,
      query: {
        subscriptions: `nft-event,nft-asset-event:${crashPunks}+${valueHex1},nft-collection-event:${wastelandApes}`,
      },
    });

    const nftEventWaiters: Waiter<NftEvent>[] = [waiter(), waiter(), waiter(), waiter()];
    const crashPunksWaiter: Waiter<NftEvent> = waiter();
    const apeWaiters: Waiter<NftEvent>[] = [waiter(), waiter()];
    socket.on(`nft-event`, event => {
      nftEventWaiters[event.event_index].finish(event);
    });
    socket.on(`nft-asset-event:${crashPunks}+${valueHex1}`, (assetIdentifier, value, event) => {
      if (assetIdentifier == crashPunks && value == valueHex1) {
        crashPunksWaiter.finish(event);
      }
    });
    socket.on(`nft-collection-event:${wastelandApes}`, (assetIdentifier, event) => {
      if (assetIdentifier == wastelandApes) {
        if (event.event_index == 2) {
          apeWaiters[0].finish(event);
        } else if (event.event_index == 3) {
          apeWaiters[1].finish(event);
        }
      }
    });

    const block = new TestBlockBuilder()
      .addTx({
        tx_id: '0x01',
      })
      .addTxNftEvent({
        asset_event_type_id: DbAssetEventTypeId.Mint,
        asset_identifier: crashPunks,
        value: valueHex1,
        recipient: stxAddress1,
        event_index: 0,
      })
      .addTxNftEvent({
        asset_event_type_id: DbAssetEventTypeId.Mint,
        asset_identifier: crashPunks,
        value: valueHex2,
        recipient: stxAddress1,
        event_index: 1,
      })
      .addTxNftEvent({
        asset_event_type_id: DbAssetEventTypeId.Mint,
        asset_identifier: wastelandApes,
        value: valueHex1,
        recipient: stxAddress1,
        event_index: 2,
      })
      .addTxNftEvent({
        asset_event_type_id: DbAssetEventTypeId.Mint,
        asset_identifier: wastelandApes,
        value: valueHex2,
        recipient: stxAddress1,
        event_index: 3,
      })
      .build();
    await db.update(block);

    const expectedEvent0 = {
      asset_event_type: 'mint',
      tx_index: 0,
      asset_identifier: 'SP3QSAJQ4EA8WXEDSRRKMZZ29NH91VZ6C5X88FGZQ.crashpunks-v2::crashpunks-v2',
      block_height: 1,
      event_index: 0,
      recipient: 'STB44HYPYAT2BB2QE513NSP81HTMYWBJP02HPGK6',
      sender: null,
      tx_id: '0x01',
      value: { hex: '0x0100000000000000000000000000000d55', repr: 'u3413' },
    };
    const expectedEvent1 = {
      asset_event_type: 'mint',
      tx_index: 0,
      asset_identifier: 'SP3QSAJQ4EA8WXEDSRRKMZZ29NH91VZ6C5X88FGZQ.crashpunks-v2::crashpunks-v2',
      block_height: 1,
      event_index: 1,
      recipient: 'STB44HYPYAT2BB2QE513NSP81HTMYWBJP02HPGK6',
      sender: null,
      tx_id: '0x01',
      value: { hex: '0x0100000000000000000000000000000095', repr: 'u149' },
    };
    const expectedEvent2 = {
      asset_event_type: 'mint',
      tx_index: 0,
      asset_identifier:
        'SP2KAF9RF86PVX3NEE27DFV1CQX0T4WGR41X3S45C.wasteland-apes-nft::Wasteland-Apes',
      block_height: 1,
      event_index: 2,
      recipient: 'STB44HYPYAT2BB2QE513NSP81HTMYWBJP02HPGK6',
      sender: null,
      tx_id: '0x01',
      value: { hex: '0x0100000000000000000000000000000d55', repr: 'u3413' },
    };
    const expectedEvent3 = {
      asset_event_type: 'mint',
      tx_index: 0,
      asset_identifier:
        'SP2KAF9RF86PVX3NEE27DFV1CQX0T4WGR41X3S45C.wasteland-apes-nft::Wasteland-Apes',
      block_height: 1,
      event_index: 3,
      recipient: 'STB44HYPYAT2BB2QE513NSP81HTMYWBJP02HPGK6',
      sender: null,
      tx_id: '0x01',
      value: { hex: '0x0100000000000000000000000000000095', repr: 'u149' },
    };

    const event0 = await nftEventWaiters[0];
    const event1 = await nftEventWaiters[1];
    const event2 = await nftEventWaiters[2];
    const event3 = await nftEventWaiters[3];
    const crashEvent = await crashPunksWaiter;
    const apeEvent0 = await apeWaiters[0];
    const apeEvent1 = await apeWaiters[1];
    try {
      assert.deepEqual(event0, expectedEvent0);
      assert.deepEqual(event1, expectedEvent1);
      assert.deepEqual(event2, expectedEvent2);
      assert.deepEqual(event3, expectedEvent3);

      assert.deepEqual(crashEvent, expectedEvent0);

      assert.deepEqual(apeEvent0, expectedEvent2);
      assert.deepEqual(apeEvent1, expectedEvent3);
    } finally {
      socket.emit('unsubscribe', `nft-event`);
      socket.emit('unsubscribe', `nft-asset-event:${crashPunks}+${valueHex1}`);
      socket.emit('unsubscribe', `nft-collection-event:${wastelandApes}`);
      socket.close();
    }
  });

  test('socket-io > invalid topic connection', async () => {
    const faultyAddr = 'faulty address';
    const address = apiServer.address;
    const socket = io(`http://${address}`, {
      reconnection: false,
      query: { subscriptions: `address-stx-balance:${faultyAddr}` },
    });
    const updateWaiter: Waiter<Error> = waiter();

    socket.on(`connect_error`, err => {
      updateWaiter.finish(err);
    });

    const result = await updateWaiter;
    try {
      throw result;
    } catch (err: any) {
      assert.equal(err.message, `Invalid topic: address-stx-balance:${faultyAddr}`);
    } finally {
      socket.close();
    }
  });

  test('socket-io > non-string topic connection', async () => {
    const address = apiServer.address;
    const socket = io(`http://${address}`, {
      reconnection: false,
      // Pass a non-string value as subscription topic
      query: { subscriptions: ['block', { invalid: 'object' }] as unknown as string },
    });
    const updateWaiter: Waiter<Error> = waiter();

    socket.on(`connect_error`, err => {
      updateWaiter.finish(err);
    });

    const result = await updateWaiter;
    try {
      throw result;
    } catch (err: any) {
      assert.ok(err.message.includes('Invalid topic:'));
    } finally {
      socket.close();
    }
  });

  test('socket-io > multiple invalid topic connection', async () => {
    const faultyAddrStx = 'address-stx-balance:faulty address';
    const faultyTx = 'transaction:0x1';
    const address = apiServer.address;
    const socket = io(`http://${address}`, {
      reconnection: false,
      query: { subscriptions: `${faultyAddrStx},${faultyTx}` },
    });
    const updateWaiter: Waiter<Error> = waiter();

    socket.on(`connect_error`, err => {
      updateWaiter.finish(err);
    });

    const result = await updateWaiter;
    try {
      throw result;
    } catch (err: any) {
      assert.equal(err.message, `Invalid topic: ${faultyAddrStx}, ${faultyTx}`);
    } finally {
      socket.close();
    }
  });

  test('socket-io > valid socket subscription', async () => {
    const address = apiServer.address;
    const socket = io(`http://${address}`, {
      reconnection: false,
      query: { subscriptions: '' },
    });
    const updateWaiter: Waiter<Block> = waiter();

    socket.on('block', block => {
      updateWaiter.finish(block);
    });

    socket.emit('subscribe', 'block');

    const block = new TestBlockBuilder({ block_hash: '0x1234', burn_block_hash: '0x5454' })
      .addTx({ tx_id: '0x4321' })
      .build();
    await db.update(block);

    const result = await updateWaiter;
    try {
      assert.equal(result.hash, '0x1234');
      assert.equal(result.burn_block_hash, '0x5454');
      assert.equal(result.txs[0], '0x4321');
    } finally {
      socket.emit('unsubscribe', 'block');
      socket.close();
    }
  });

  describe('malformed client messages', () => {
    let unhandled: unknown[];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);

    beforeEach(() => {
      unhandled = [];
      process.on('unhandledRejection', onUnhandled);
    });

    afterEach(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    async function connect() {
      const socket = io(`http://${apiServer.address}`, { reconnection: false });
      await new Promise<void>(resolve => socket.once('connect', resolve));
      return socket;
    }

    function emitWithAck(socket: ReturnType<typeof io>, event: string, arg: unknown) {
      return new Promise<unknown>((resolve, reject) => {
        (socket as any)
          .timeout(5000)
          .emit(event, arg, (err: Error | null, res: unknown) =>
            err ? reject(err) : resolve(res)
          );
      });
    }

    // Proves the server still handles requests and no handler rejected along the way.
    async function assertServerHealthy(socket: ReturnType<typeof io>) {
      const error = await emitWithAck(socket, 'subscribe', 'mempool');
      assert.equal(error, null);
      assert.deepEqual(unhandled, []);
    }

    test('subscribe with a non-function ack does not crash', async () => {
      const socket = await connect();
      try {
        // A valid topic with a non-callable ack used to throw on `callback?.(null)`.
        (socket as any).emit('subscribe', 'block', 123);
        (socket as any).emit('subscribe', 'block', { not: 'a function' });
        await assertServerHealthy(socket);
      } finally {
        socket.close();
      }
    });

    test('subscribe with an unstringifiable topic acks an error', async () => {
      const socket = await connect();
      try {
        // `String({ toString: 1 })` throws; this used to crash topic validation.
        const error = await emitWithAck(socket, 'subscribe', { toString: 1 });
        assert.equal(error, 'Invalid topic: <non-string topic: object>');
        const arrayError = await emitWithAck(socket, 'subscribe', ['block', null]);
        assert.equal(arrayError, 'Invalid topic: <non-string topic: null>');
        await assertServerHealthy(socket);
      } finally {
        socket.close();
      }
    });

    test('subscribe with an invalid topic acks an error', async () => {
      const socket = await connect();
      try {
        const error = await emitWithAck(socket, 'subscribe', 'bogus');
        assert.equal(error, 'Invalid topic: bogus');
        await assertServerHealthy(socket);
      } finally {
        socket.close();
      }
    });

    test('unsubscribe with malformed topics does not crash', async () => {
      // Metrics are only enabled in production, where `unsubscribe` used to call
      // `topic.toString()` on client input. Enable them on the live channel for this test.
      socketIoPrometheus ??= new WebSocketPrometheus('socket_io');
      const channel = (apiServer.ws as any).channels.find(
        (c: unknown) => c instanceof SocketIOChannel
      );
      channel.prometheus = socketIoPrometheus;

      const socket = await connect();
      try {
        (socket as any).emit('unsubscribe', null, { toString: 1 }, 'bogus', 42);
        await assertServerHealthy(socket);
        // Invalid topics must not become metric labels (unbounded label cardinality).
        const metric = await prom.register.getSingleMetric('socket_io_subscriptions')!.get();
        assert.deepEqual(
          metric.values.map(v => v.labels.topic),
          ['mempool']
        );
      } finally {
        socket.close();
      }
    });
  });

  // Per message timeout is not enabled (we don't want to require clients to explicitly reply to events)
  test.skip('message timeout disconnects client', async () => {
    const address = apiServer.address;
    const socket = io(`http://${address}`, {
      reconnection: false,
      // Block message will go unanswered, triggering a disconnect.
      query: { subscriptions: `block` },
    });

    ENV.STACKS_API_WS_MESSAGE_TIMEOUT = 0;
    const disconnectWaiter = waiter();
    let disconnectReason = '';

    socket.on('disconnect', reason => {
      disconnectReason = reason;
      socket.close();
      disconnectWaiter.finish();
    });

    socket.on('connect', async () => {
      const block = new TestBlockBuilder().addTx().build();
      await db.update(block);
    });

    await disconnectWaiter;
    assert.equal(disconnectReason, 'io server disconnect');
  });

  test('ping timeout disconnects client', async () => {
    const address = apiServer.address;
    const socket = io(`http://${address}`, {
      reconnection: false,
    });

    ENV.STACKS_API_WS_PING_TIMEOUT = 0;
    const disconnectWaiter = waiter();
    let disconnectReason = '';

    socket.on('disconnect', reason => {
      disconnectReason = reason;
      socket.close();
      disconnectWaiter.finish();
    });

    socket.on('connect', () => {
      // Make all pings go unanswered.
      socket.io.engine['onPacket'] = () => {};
    });

    await disconnectWaiter;
    assert.ok(['ping timeout', 'transport close'].includes(disconnectReason));
  });
});
