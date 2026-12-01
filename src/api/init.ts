import { Server } from 'http';
import { Socket } from 'net';

import { TxRoutes } from './routes/v1/tx.js';
import { InfoRoutes } from './routes/v1/info.js';
import { ContractRoutes } from './routes/v1/contract.js';
import { CoreNodeRpcProxyRouter } from './routes/v1/core-node-rpc-proxy.js';
import { BlockRoutes } from './routes/v1/block.js';
import { FaucetRoutes } from './routes/v1/faucets.js';
import { AddressRoutes } from './routes/v1/address.js';
import { SearchRoutes as SearchRoutesV1 } from './routes/v1/search.js';
import { StxSupplyRoutes as StxSupplyRoutesV1 } from './routes/v1/stx-supply.js';
import { ChainID } from '../helpers.js';
import { BurnchainRoutes } from './routes/v1/burnchain.js';
import { BnsNamespaceRoutes } from './routes/v1/bns/namespaces.js';
import { BnsPriceRoutes } from './routes/v1/bns/pricing.js';
import { BnsNameRoutes } from './routes/v1/bns/names.js';
import { BnsAddressRoutes } from './routes/v1/bns/addresses.js';
import { StatusRoutes } from './routes/v1/status.js';
import { TokenRoutes } from './routes/v1/tokens.js';
import { FeeRateRoutes } from './routes/v1/fee-rate.js';

import { PgStore } from '../datastore/pg-store.js';
import { PgWriteStore } from '../datastore/pg-write-store.js';
import { WebSocketTransmitter } from './routes/ws/web-socket-transmitter.js';
import { PoxEventRoutes, PoxRoutes } from './routes/v1/pox.js';
import { ENV } from '../env.js';
import {
  PINO_LOGGER_CONFIG,
  SERVER_VERSION,
  isPgConnectionError,
  isProdEnv,
  waiter,
  logger,
} from '@stacks/api-toolkit';
import { BlockRoutesV2 } from './routes/v2/blocks.js';
import { BurnBlockRoutesV2 } from './routes/v2/burn-blocks.js';
import { MempoolRoutesV2 } from './routes/v2/mempool.js';
import { SmartContractRoutesV2 } from './routes/v2/smart-contracts.js';
import { AddressRoutesV2 } from './routes/v2/addresses.js';
import { PoxRoutesV2 } from './routes/v2/pox.js';

import Fastify, { FastifyInstance, FastifyPluginAsync } from 'fastify';
import FastifyMetricsModule from 'fastify-metrics';
const FastifyMetrics = FastifyMetricsModule.default;
import FastifyCors from '@fastify/cors';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import * as promClient from 'prom-client';
import DeprecationPlugin from './deprecation-plugin.js';
import { BlockTenureRoutes } from './routes/v2/block-tenures.js';
import { PrincipalsRoutes } from './routes/v3/principals.js';
import { TransactionsRoutes } from './routes/v3/transactions.js';
import { MempoolRoutes } from './routes/v3/mempool.js';
import { SearchRoutes } from './routes/v3/search.js';
import { BitcoinBlocksRoutes } from './routes/v3/bitcoin-blocks.js';
import { BlocksRoutes } from './routes/v3/blocks.js';
import { StakingBondsRoutes } from './routes/v3/staking-bonds.js';
import { StakingCyclesRoutes } from './routes/v3/staking-cycles.js';
import { StakingRewardsRoutes } from './routes/v3/staking-rewards.js';
import { StakingSignersRoutes } from './routes/v3/staking-signers.js';
import { TokensStxRoutes } from './routes/v3/tokens-stx.js';
import { TokensFtRoutes } from './routes/v3/tokens-ft.js';
import { SmartContractsRoutes } from './routes/v3/smart-contracts.js';
import { TokensNftRoutes } from './routes/v3/tokens-nft.js';
import { FaucetsRoutes } from './routes/v3/faucets.js';

export interface ApiServer {
  fastifyApp: FastifyInstance;
  server: Server;
  ws: WebSocketTransmitter;
  address: string;
  datastore: PgStore;
  terminate: () => Promise<void>;
  forceKill: () => Promise<void>;
}

export const StacksApiRoutes: FastifyPluginAsync<
  Record<never, never>,
  Server,
  TypeBoxTypeProvider
> = async fastify => {
  await fastify.register(StatusRoutes);
  await fastify.register(
    async fastify => {
      await fastify.register(TxRoutes, { prefix: '/tx' });
      await fastify.register(StxSupplyRoutesV1, { prefix: '/stx_supply' });
      await fastify.register(InfoRoutes, { prefix: '/info' });
      await fastify.register(TokenRoutes, { prefix: '/tokens' });
      await fastify.register(ContractRoutes, { prefix: '/contract' });
      await fastify.register(FeeRateRoutes, { prefix: '/fee_rate' });
      await fastify.register(BlockRoutes, { prefix: '/block' });
      await fastify.register(BurnchainRoutes, { prefix: '/burnchain' });
      await fastify.register(AddressRoutes, { prefix: '/address' });
      await fastify.register(SearchRoutesV1, { prefix: '/search' });
      await fastify.register(PoxRoutes, { prefix: '/:pox(pox\\d)' });
      await fastify.register(PoxEventRoutes, { prefix: '/:(pox\\d_events)' });
      await fastify.register(FaucetRoutes, { prefix: '/faucets' });
    },
    { prefix: '/extended/v1' }
  );

  await fastify.register(
    async fastify => {
      await fastify.register(BlockRoutesV2, { prefix: '/blocks' });
      await fastify.register(BurnBlockRoutesV2, { prefix: '/burn-blocks' });
      await fastify.register(BlockTenureRoutes, { prefix: '/block-tenures' });
      await fastify.register(SmartContractRoutesV2, { prefix: '/smart-contracts' });
      await fastify.register(MempoolRoutesV2, { prefix: '/mempool' });
      await fastify.register(PoxRoutesV2, { prefix: '/pox' });
      await fastify.register(AddressRoutesV2, { prefix: '/addresses' });
    },
    { prefix: '/extended/v2' }
  );

  await fastify.register(
    async fastify => {
      await fastify.register(BitcoinBlocksRoutes);
      await fastify.register(BlocksRoutes);
      await fastify.register(FaucetsRoutes);
      await fastify.register(MempoolRoutes);
      await fastify.register(PrincipalsRoutes);
      await fastify.register(SearchRoutes);
      await fastify.register(SmartContractsRoutes);
      await fastify.register(StakingBondsRoutes);
      await fastify.register(StakingCyclesRoutes);
      await fastify.register(StakingRewardsRoutes);
      await fastify.register(StakingSignersRoutes);
      await fastify.register(TokensStxRoutes);
      await fastify.register(TokensFtRoutes);
      await fastify.register(TokensNftRoutes);
      await fastify.register(TransactionsRoutes);
    },
    { prefix: '/extended/v3' }
  );

  // Setup legacy API v1 and v2 routes
  await fastify.register(BnsNameRoutes, { prefix: '/v1/names' });
  await fastify.register(BnsNamespaceRoutes, { prefix: '/v1/namespaces' });
  await fastify.register(BnsAddressRoutes, { prefix: '/v1/addresses' });
  await fastify.register(BnsPriceRoutes, { prefix: '/v2/prices' });

  await Promise.resolve();
};

export async function startApiServer(opts: {
  datastore: PgStore;
  writeDatastore?: PgWriteStore;
  chainId: ChainID;
}): Promise<ApiServer> {
  const { datastore, writeDatastore, chainId } = opts;

  const apiHost = ENV.STACKS_BLOCKCHAIN_API_HOST;
  const apiPort = ENV.STACKS_BLOCKCHAIN_API_PORT;

  const fastify = Fastify({
    trustProxy: true,
    logger: PINO_LOGGER_CONFIG,
    routerOptions: {
      ignoreTrailingSlash: true,
      /**
       * Fastify's default of 100 is too small for legitimate asset identifiers
       * (`<principal>.<contract>::<asset>` can reach 212 characters) and for serialized Clarity
       * values used as NFT instance identifiers.
       */
      maxParamLength: 1024,
    },
  }).withTypeProvider<TypeBoxTypeProvider>();

  fastify.decorate('db', datastore);
  fastify.decorate('writeDb', writeDatastore);
  fastify.decorate('chainId', chainId);

  if (isProdEnv) {
    await fastify.register(FastifyMetrics, {
      endpoint: null,
      promClient: promClient,
      defaultMetrics: { enabled: false },
    });
  }

  await fastify.register(FastifyCors, { exposedHeaders: ['X-API-Version'] });

  fastify.addHook('preHandler', async (_, reply) => {
    // Set API version in all responses.
    void reply.header(
      'X-API-Version',
      `${SERVER_VERSION.tag} (${SERVER_VERSION.branch}:${SERVER_VERSION.commit})`
    );
    // Set caching on all routes to be disabled by default, individual routes can override.
    void reply.header('Cache-Control', 'no-store');
  });

  fastify.setErrorHandler(async (error, _req, reply) => {
    if (isPgConnectionError(error)) {
      return reply.status(503).send({ error: `The database service is unavailable` });
    } else {
      return reply.send(error);
    }
  });

  await fastify.register(StacksApiRoutes);

  // Setup direct proxy to core-node RPC endpoints (/v2, and the node's Nakamoto /v3 endpoints;
  // this API's own v3 routes are all under /extended/v3)
  await fastify.register(CoreNodeRpcProxyRouter, { prefix: '/v2' });
  await fastify.register(CoreNodeRpcProxyRouter, { prefix: '/v3' });

  // Middleware to annotate http responses with deprecation warnings, and to disable deprecated
  // endpoints entirely (410 Gone) once `ENABLE_DEPRECATED_ENDPOINTS` is flipped off at sunset.
  // Routes marked `deprecatedExemptFromSunset` keep serving (with the warning) when it is off.
  await fastify.register(DeprecationPlugin, {
    defaultDeprecatedMessage: 'See https://docs.hiro.so/stacks/api for more information',
    enableDeprecatedEndpoints: ENV.ENABLE_DEPRECATED_ENDPOINTS,
  });

  const serverSockets = new Set<Socket>();
  fastify.server.on('connection', socket => {
    serverSockets.add(socket);
    socket.once('close', () => {
      serverSockets.delete(socket);
    });
  });

  const ws = new WebSocketTransmitter(datastore, fastify.server);
  ws.connect();

  await fastify.listen({
    port: apiPort,
    host: apiHost,
    listenTextResolver: address => `API server listening at ${address}`,
  });

  const terminate = async () => {
    await new Promise<void>((resolve, reject) => {
      logger.info('Closing WebSocket channels...');
      ws.close(error => {
        if (error) {
          logger.error(error, 'Failed to gracefully close WebSocket channels');
          reject(error);
        } else {
          logger.info('API WebSocket channels closed.');
          resolve();
        }
      });
    });
    for (const socket of serverSockets) {
      socket.destroy();
    }
    logger.info('Closing API http server...');
    await fastify.close();
    logger.info('API http server closed.');
  };

  const forceKill = async () => {
    logger.info('Force closing API server...');
    const wsClosePromise = waiter();
    ws.close(() => wsClosePromise.finish());
    for (const socket of serverSockets) {
      socket.destroy();
    }
    await Promise.allSettled([wsClosePromise, fastify.close()]);
  };

  const addr = fastify.server.address();
  if (addr === null) {
    throw new Error('server missing address');
  }
  const addrStr = typeof addr === 'string' ? addr : `${addr.address}:${addr.port}`;
  return {
    fastifyApp: fastify,
    server: fastify.server,
    ws: ws,
    address: addrStr,
    datastore: datastore,
    terminate: terminate,
    forceKill: forceKill,
  };
}
