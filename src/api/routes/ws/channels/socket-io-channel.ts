import type {
  AddressStxBalanceTopic,
  AddressTransactionTopic,
  ClientToServerMessages,
  NftAssetEventTopic,
  NftCollectionEventTopic,
  ServerToClientMessages,
  Topic,
  TransactionTopic,
} from '../../../../../client/src/types.js';
import * as http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { Adapter } from 'socket.io-adapter';
import { isValidTxId } from '../../../../api/query-helpers.js';
import { isValidPrincipal } from '../../../../helpers.js';
import { WebSocketPrometheus } from '../web-socket-prometheus.js';
import {
  ListenerType,
  WebSocketChannel,
  WebSocketPayload,
  WebSocketTopics,
} from '../web-socket-channel.js';
import {
  getWsMessageTimeoutMs,
  getWsPingIntervalMs,
  getWsPingTimeoutMs,
} from '../web-socket-transmitter.js';
import { isProdEnv, logger } from '@stacks/api-toolkit';

const component = { component: 'socket-io' };

/**
 * SocketIO channel for sending real time API updates.
 */
export class SocketIOChannel extends WebSocketChannel {
  private io?: SocketIOServer<ClientToServerMessages, ServerToClientMessages>;
  private adapter?: Adapter;

  constructor(server: http.Server) {
    super(server);
    if (isProdEnv) {
      this.prometheus = new WebSocketPrometheus('socket_io');
    }
  }

  connect(): void {
    const io = new SocketIOServer<ClientToServerMessages, ServerToClientMessages>(this.server, {
      cors: { origin: '*' },
      pingInterval: getWsPingIntervalMs(),
      pingTimeout: getWsPingTimeoutMs(),
    });
    this.io = io;

    io.on('connection', async socket => {
      logger.debug(`new connection: ${socket.id}`, component);
      if (socket.handshake.headers['x-forwarded-for']) {
        this.prometheus?.connect(socket.handshake.headers['x-forwarded-for'] as string);
      } else {
        this.prometheus?.connect(socket.handshake.address);
      }
      const subscriptions = socket.handshake.query['subscriptions'];
      if (subscriptions) {
        const topics = [...[subscriptions]].flat().flatMap(r => r.split(','));
        for (const topic of topics) {
          this.prometheus?.subscribe(socket, topic);
        }
        await socket.join(topics);
      }
      socket.on('disconnect', reason => {
        logger.debug(`disconnected ${socket.id}: ${reason}`, component);
        this.prometheus?.disconnect(socket);
      });
      // Client input is untrusted: these handlers are async, so any throw becomes an unhandled
      // rejection, which shuts down the whole process. Every failure must be caught here.
      socket.on('subscribe', async (topic, callback) => {
        const ack = typeof callback === 'function' ? callback : undefined;
        try {
          const invalidTopics = this.getInvalidSubscriptionTopics(topic);
          if (invalidTopics) {
            ack?.(`Invalid topic: ${invalidTopics.join(', ')}`);
            return;
          }
          this.prometheus?.subscribe(socket, topic);
          await socket.join(topic);
          ack?.(null);
        } catch (error) {
          logger.warn(error, `Error handling subscribe from ${socket.id}`, component);
        }
      });
      socket.on('unsubscribe', async (...topics) => {
        try {
          for (const topic of topics) {
            if (this.getInvalidSubscriptionTopics(topic)) continue;
            this.prometheus?.unsubscribe(socket, topic);
            await socket.leave(topic);
          }
        } catch (error) {
          logger.warn(error, `Error handling unsubscribe from ${socket.id}`, component);
        }
      });
    });

    // Validate topic subscriptions upon connection.
    io.use((socket, next) => {
      const subscriptions = socket.handshake.query['subscriptions'];
      if (subscriptions) {
        const topics = [...[subscriptions]]
          .flat()
          .flatMap(r => r.split(','))
          .filter(r => !!r);
        const invalidSubs = this.getInvalidSubscriptionTopics(topics as Topic[]);
        if (invalidSubs) {
          const error = new Error(`Invalid topic: ${invalidSubs.join(', ')}`);
          next(error);
        } else {
          next();
        }
      } else {
        next();
      }
    });

    const adapter = io.of('/').adapter;
    adapter.on('create-room', room => {
      logger.debug(`room created: ${room}`, component);
    });
    adapter.on('delete-room', room => {
      logger.debug(`room deleted: ${room}`, component);
    });
    adapter.on('join-room', (room, id) => {
      logger.debug(`socket ${id} joined room: ${room}`, component);
    });
    adapter.on('leave-room', (room, id) => {
      logger.debug(`socket ${id} left room: ${room}`, component);
    });
    this.adapter = adapter;
  }

  close(callback?: (err?: Error) => void): void {
    if (!this.io && callback) {
      callback();
    }
    this.io?.close(callback).catch(err => {
      logger.error(err, `Error closing socket.io`);
    });
    this.io = undefined;
  }

  hasListeners<P extends keyof WebSocketTopics>(
    topic: P,
    ...args: ListenerType<WebSocketTopics[P]>
  ): boolean {
    if (!this.adapter) {
      return false;
    }
    switch (topic) {
      case 'block':
        return this.adapter.rooms.has('block');
      case 'mempool':
        return this.adapter.rooms.has('mempool');
      case 'nftEvent':
        return this.adapter.rooms.has('nft-event');
      case 'nftAssetEvent': {
        const [assetIdentifier, value] = args as ListenerType<WebSocketTopics['nftAssetEvent']>;
        return this.adapter.rooms.has(`nft-asset-event:${assetIdentifier}+${value}`);
      }
      case 'nftCollectionEvent': {
        const [assetIdentifier] = args as ListenerType<WebSocketTopics['nftCollectionEvent']>;
        return this.adapter.rooms.has(`nft-collection-event:${assetIdentifier}`);
      }
      case 'transaction': {
        const [txId] = args as ListenerType<WebSocketTopics['transaction']>;
        return this.adapter.rooms.has(`transaction:${txId}`);
      }
      case 'principalTransactions': {
        const [principal] = args as ListenerType<WebSocketTopics['principalTransactions']>;
        return this.adapter.rooms.has(`address-transaction:${principal}`);
      }
      case 'principalStxBalance': {
        const [principal] = args as ListenerType<WebSocketTopics['principalStxBalance']>;
        return this.adapter.rooms.has(`address-stx-balance:${principal}`);
      }
    }
    return false;
  }

  send<P extends keyof WebSocketPayload>(
    payload: P,
    ...args: ListenerType<WebSocketPayload[P]>
  ): void {
    if (!this.io) {
      return;
    }
    // If a client takes more than this number of ms to respond to an event `emit`, it will be
    // disconnected.
    const _timeout = getWsMessageTimeoutMs();
    switch (payload) {
      case 'block': {
        const [block] = args as ListenerType<WebSocketPayload['block']>;
        this.prometheus?.sendEvent('block');
        this.io?.to('block').emit('block', block);
        break;
      }
      case 'mempoolTransaction': {
        const [tx] = args as ListenerType<WebSocketPayload['mempoolTransaction']>;
        this.prometheus?.sendEvent('mempool');
        this.io?.to('mempool').emit('mempool', tx);
        break;
      }
      case 'transaction': {
        const [tx] = args as ListenerType<WebSocketPayload['transaction']>;
        this.prometheus?.sendEvent('transaction');
        const topic: TransactionTopic = `transaction:${tx.tx_id}`;
        this.io?.to(topic).emit(topic, tx);
        break;
      }
      case 'nftEvent': {
        const [event] = args as ListenerType<WebSocketPayload['nftEvent']>;
        this.prometheus?.sendEvent('nft-event');
        this.io?.to('nft-event').emit('nft-event', event);
        break;
      }
      case 'nftAssetEvent': {
        const [assetIdentifier, value, event] = args as ListenerType<
          WebSocketPayload['nftAssetEvent']
        >;
        this.prometheus?.sendEvent('nft-asset-event');
        const topic: NftAssetEventTopic = `nft-asset-event:${assetIdentifier}+${value}`;
        this.io?.to(topic).emit(topic, assetIdentifier, value, event);
        break;
      }
      case 'nftCollectionEvent': {
        const [assetIdentifier, event] = args as ListenerType<
          WebSocketPayload['nftCollectionEvent']
        >;
        this.prometheus?.sendEvent('nft-collection-event');
        const topic: NftCollectionEventTopic = `nft-collection-event:${assetIdentifier}`;
        this.io?.to(topic).emit(topic, assetIdentifier, event);
        break;
      }
      case 'principalTransaction': {
        const [principal, tx] = args as ListenerType<WebSocketPayload['principalTransaction']>;
        const topic: AddressTransactionTopic = `address-transaction:${principal}`;
        this.prometheus?.sendEvent('address-transaction');
        this.io?.to(topic).emit(topic, principal, tx);
        break;
      }
      case 'principalStxBalance': {
        const [principal, balance] = args as ListenerType<WebSocketPayload['principalStxBalance']>;
        const topic: AddressStxBalanceTopic = `address-stx-balance:${principal}`;
        this.prometheus?.sendEvent('address-stx-balance');
        this.io?.to(topic).emit(topic, principal, balance);
        break;
      }
    }
  }

  private getInvalidSubscriptionTopics(subscriptions: Topic | Topic[]): undefined | string[] {
    const isSubValid = (sub: Topic): undefined | string => {
      if (typeof sub !== 'string') {
        // Never stringify client-provided objects: `String()` can throw (e.g. `{ toString: 1 }`).
        return `<non-string topic: ${sub === null ? 'null' : typeof sub}>`;
      }
      if (sub.includes(':')) {
        const txOrAddr = sub.split(':')[0];
        const value = sub.split(':')[1];
        switch (txOrAddr) {
          case 'address-transaction':
          case 'address-stx-balance':
            return isValidPrincipal(value) ? undefined : sub;
          case 'transaction':
            return isValidTxId(value) ? undefined : sub;
          case 'nft-asset-event': {
            const [assetIdentifier, token] = sub.substring(16).split('+');
            const [contractId, tokenClass] = assetIdentifier.split('::');
            return token && tokenClass && isValidPrincipal(contractId) != false ? undefined : sub;
          }
          case 'nft-collection-event': {
            const assetIdentifier = sub.substring(21);
            const [contractId, tokenClass] = assetIdentifier.split('::');
            return tokenClass && isValidPrincipal(contractId) != false ? undefined : sub;
          }
          default:
            return sub;
        }
      }
      switch (sub) {
        case 'block':
        case 'mempool':
        case 'nft-event':
          return undefined;
        default:
          return sub;
      }
    };
    if (!Array.isArray(subscriptions)) {
      const invalidSub = isSubValid(subscriptions);
      return invalidSub ? [invalidSub] : undefined;
    }
    const validatedSubs = subscriptions.map(isSubValid);
    const invalidSubs = validatedSubs.filter(validSub => typeof validSub === 'string');
    return invalidSubs.length === 0 ? undefined : invalidSubs;
  }
}
