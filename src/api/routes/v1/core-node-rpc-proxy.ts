import { FastifyPluginAsync } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Server } from 'node:http';
import { fastifyHttpProxy } from '@fastify/http-proxy';
import { logger } from '@stacks/api-toolkit';
import { ENV } from '../../../env.js';

function GetStacksNodeProxyEndpoint() {
  // Proxy host/port are optional and fall back to the core node RPC host/port when unset.
  const proxyHost = ENV.STACKS_CORE_PROXY_HOST ?? ENV.STACKS_CORE_RPC_HOST;
  const proxyPort = ENV.STACKS_CORE_PROXY_PORT ?? ENV.STACKS_CORE_RPC_PORT;
  return `${proxyHost}:${proxyPort}`;
}

/**
 * Transparently proxies Stacks node RPC requests under the prefix this plugin is registered with
 * (`/v2`, and `/v3` for the node's Nakamoto endpoints such as `/v3/blocks/:block_id` and
 * `/v3/tenures/info`). Request and response bodies are streamed through unmodified. Tx
 * multicasting and fee estimation adjustments live in the separate `stacks-node-rpc-proxy`
 * service.
 */
export const CoreNodeRpcProxyRouter: FastifyPluginAsync<
  Record<never, never>,
  Server,
  TypeBoxTypeProvider
> = async fastify => {
  const stacksNodeRpcEndpoint = GetStacksNodeProxyEndpoint();

  logger.info(`Proxying Stacks node RPC calls under ${fastify.prefix} to ${stacksNodeRpcEndpoint}`);

  await fastify.register(fastifyHttpProxy, {
    upstream: `http://${stacksNodeRpcEndpoint}`,
    // The node serves the same paths: forward them under the prefix they arrived with.
    rewritePrefix: fastify.prefix,
    http2: false,
    globalAgent: true,
  });
};
