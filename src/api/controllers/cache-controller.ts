import * as prom from 'prom-client';
import { normalizeHashString } from '../../helpers.js';
import { PgStore } from '../../datastore/pg-store.js';
import {
  CACHE_CONTROL_MUST_REVALIDATE,
  parseIfNoneMatchHeader,
  sha256,
  logger,
} from '@stacks/api-toolkit';
import { FastifyReply, FastifyRequest } from 'fastify';
import { BlockIdParam, parseBlockParam } from '../routes/v2/schemas.js';

/**
 * Describes a key-value to be saved into a request's locals, representing the current
 * state of the chain depending on the type of information being requested by the endpoint.
 * This entry will have an `ETag` string as the value.
 */
export enum ETagType {
  /** ETag based on the latest `index_block_hash` or `microblock_hash`. */
  chainTip = 'chain_tip',
  /**
   * ETag based on the canonical burnchain state: the latest canonical burn block hash plus the
   * materialized staking totals. Use for endpoints whose data changes on `/new_burn_block`
   * ingestion, which can advance without any Stacks block moving the chain tip.
   */
  burnchainChainTip = 'burnchain_chain_tip',
  /**
   * ETag based on the Stacks chain tip plus the burnchain tip (height and hash). For responses
   * that derive lock/bond expiry from `chain_tip.burn_block_height`, which `/new_burn_block`
   * advances between Stacks blocks; the hash also invalidates on a same-height burnchain reorg.
   */
  chainTipWithBurnchainTip = 'chain_tip_with_burnchain_tip',
  /** ETag based on a digest of all pending mempool `tx_id`s. */
  mempool = 'mempool',
  /** ETag based on the status of a single transaction across the mempool or canonical chain. */
  transaction = 'transaction',
  /** Etag based on the status of a single block */
  block = 'block',
  /** Etag based on the confirmed balance of a single principal (STX address or contract id) */
  principal = 'principal',
  /** Etag based on `principal` but also including its mempool transactions */
  principalMempool = 'principal_mempool',
}

/** Value that means the ETag did get calculated but it is empty. */
const ETAG_EMPTY = Symbol(-1);
type ETag = string | typeof ETAG_EMPTY;

interface ETagCacheMetrics {
  chainTipCacheHits: prom.Counter<string>;
  chainTipCacheMisses: prom.Counter<string>;
  chainTipCacheNoHeader: prom.Counter<string>;
  mempoolCacheHits: prom.Counter<string>;
  mempoolCacheMisses: prom.Counter<string>;
  mempoolCacheNoHeader: prom.Counter<string>;
}

let _eTagMetrics: ETagCacheMetrics | undefined;
function getETagMetrics(): ETagCacheMetrics {
  if (_eTagMetrics !== undefined) {
    return _eTagMetrics;
  }
  const metrics: ETagCacheMetrics = {
    chainTipCacheHits: new prom.Counter({
      name: 'chain_tip_cache_hits',
      help: 'Total count of requests with an up-to-date chain tip cache header',
    }),
    chainTipCacheMisses: new prom.Counter({
      name: 'chain_tip_cache_misses',
      help: 'Total count of requests with a stale chain tip cache header',
    }),
    chainTipCacheNoHeader: new prom.Counter({
      name: 'chain_tip_cache_no_header',
      help: 'Total count of requests that did not provide a chain tip header',
    }),
    mempoolCacheHits: new prom.Counter({
      name: 'mempool_cache_hits',
      help: 'Total count of requests with an up-to-date mempool cache header',
    }),
    mempoolCacheMisses: new prom.Counter({
      name: 'mempool_cache_misses',
      help: 'Total count of requests with a stale mempool cache header',
    }),
    mempoolCacheNoHeader: new prom.Counter({
      name: 'mempool_cache_no_header',
      help: 'Total count of requests that did not provide a mempool header',
    }),
  };
  _eTagMetrics = metrics;
  return _eTagMetrics;
}

/** Whether the request opted into v3 `include=function_args` (array or comma-separated). */
function requestsFunctionArgs(req: FastifyRequest): boolean {
  const include = (req.query as { include?: unknown } | undefined)?.include;
  const values = Array.isArray(include) ? include : typeof include === 'string' ? [include] : [];
  return values.some(v => typeof v === 'string' && v.split(',').includes('function_args'));
}

async function calculateETag(
  db: PgStore,
  etagType: ETagType,
  req: FastifyRequest
): Promise<ETag | undefined> {
  try {
    switch (etagType) {
      case ETagType.chainTip: {
        const chainTip = await db.getChainTip(db.sql);
        if (chainTip.block_height === 0) {
          // This should never happen unless the API is serving requests before it has synced any
          // blocks.
          return;
        }
        return chainTip.index_block_hash;
      }

      case ETagType.chainTipWithBurnchainTip: {
        const state = await db.getChainTipWithBurnchainTipCacheState();
        if (!state) {
          // The API is serving requests before it has synced any blocks.
          return;
        }
        return sha256(
          `${state.index_block_hash}:${state.burn_block_height}:${state.burn_block_hash ?? ''}`
        );
      }

      case ETagType.burnchainChainTip: {
        const state = await db.getBurnchainTipCacheState();
        if (!state) {
          // No canonical burn blocks yet: the API is serving requests before it has ingested any
          // burn block events.
          return;
        }
        return sha256(
          `${state.burn_block_hash}:${state.staking_reward_amount}:${state.staking_burn_amount}`
        );
      }

      case ETagType.mempool: {
        const digest = await db.getMempoolTxDigest();
        if (!digest.found) {
          // This should never happen unless the API is serving requests before it has synced any
          // blocks.
          return;
        }
        if (digest.result.digest === null) {
          // A `null` mempool digest means the `bit_xor` postgres function is unavailable.
          return ETAG_EMPTY;
        }
        return digest.result.digest;
      }

      case ETagType.transaction: {
        const tx_id = (req.params as { tx_id: string }).tx_id;
        const normalizedTxId = normalizeHashString(tx_id);
        if (normalizedTxId === false) {
          return ETAG_EMPTY;
        }
        const status = await db.getTxStatus(normalizedTxId);
        if (!status.found) {
          return ETAG_EMPTY;
        }
        const elements: string[] = [
          normalizedTxId,
          status.result.index_block_hash ?? '',
          status.result.microblock_hash ?? '',
          status.result.status.toString(),
          // Successive fee bumps (A → B → C) repoint a dropped tx's replacement without
          // changing its status, so the replacement must be part of the ETag too.
          status.result.replaced_by_tx_id ?? '',
        ];
        // Named function args (v3 `include=function_args`) depend on the called contract's ABI,
        // which a pending call can gain when its contract deploy is mined while the call is
        // still waiting. ABIs only appear (or disappear on re-org) with a new block, so the
        // chain tip is folded in for that case only. Mined calls need no extra state: a call can
        // only be mined once its contract exists, and a re-org of the deploy also moves the
        // call's block.
        if (!status.result.index_block_hash && requestsFunctionArgs(req)) {
          const chainTip = await db.getChainTip(db.sql);
          elements.push(chainTip.index_block_hash);
        }
        return sha256(elements.join(':'));
      }

      case ETagType.block: {
        const params = req.params as { height_or_hash?: string | number; timestamp?: number };
        const blockId: BlockIdParam =
          params.timestamp !== undefined
            ? { type: 'timestamp', timestamp: params.timestamp }
            : parseBlockParam(params.height_or_hash as string | number);
        const status = await db.getBlockCanonicalStatus(blockId);
        if (!status) return ETAG_EMPTY;
        return `${status.index_block_hash}:${status.canonical}`;
      }

      case ETagType.principal:
      case ETagType.principalMempool: {
        const params = req.params as { address?: string; principal?: string };
        const principal = params.address ?? params.principal;
        if (!principal) return ETAG_EMPTY;
        const activity = await db.getPrincipalLastActivityTxIds(
          principal,
          etagType == ETagType.principalMempool
        );
        if (!activity.confirmed && !activity.mempool && !activity.miner_reward) return ETAG_EMPTY;
        return sha256(
          [
            activity.confirmed ?? '',
            activity.mempool ?? '',
            activity.pox_state ?? '',
            activity.miner_reward ?? '',
          ].join(':')
        );
      }
    }
  } catch (error) {
    logger.error(error, `Unable to calculate ${etagType} etag`);
  }
}

export async function handleCache(type: ETagType, request: FastifyRequest, reply: FastifyReply) {
  const metrics = getETagMetrics();
  const ifNoneMatch = parseIfNoneMatchHeader(request.headers['if-none-match']);
  const etag = await calculateETag(request.server.db, type, request);
  switch (type) {
    case ETagType.chainTip:
      if (!ifNoneMatch) metrics.chainTipCacheNoHeader.inc();
      else if (etag && typeof etag === 'string' && ifNoneMatch.includes(etag))
        metrics.chainTipCacheHits.inc();
      else metrics.chainTipCacheMisses.inc();
      break;
    case ETagType.mempool:
      if (!ifNoneMatch) metrics.mempoolCacheNoHeader.inc();
      else if (etag && typeof etag === 'string' && ifNoneMatch.includes(etag))
        metrics.mempoolCacheHits.inc();
      else metrics.mempoolCacheMisses.inc();
      break;
    case ETagType.transaction:
      break;
  }
  if (etag) {
    if (ifNoneMatch && typeof etag === 'string' && ifNoneMatch.includes(etag)) {
      await reply.header('Cache-Control', CACHE_CONTROL_MUST_REVALIDATE).code(304).send();
    } else if (typeof etag === 'string') {
      void reply.headers({ 'Cache-Control': CACHE_CONTROL_MUST_REVALIDATE, ETag: `"${etag}"` });
    }
  }
}

export function handleChainTipCache(request: FastifyRequest, reply: FastifyReply) {
  return handleCache(ETagType.chainTip, request, reply);
}

export function handleBurnchainChainTipCache(request: FastifyRequest, reply: FastifyReply) {
  return handleCache(ETagType.burnchainChainTip, request, reply);
}

export function handleChainTipWithBurnchainTipCache(request: FastifyRequest, reply: FastifyReply) {
  return handleCache(ETagType.chainTipWithBurnchainTip, request, reply);
}

export async function handleMempoolCache(request: FastifyRequest, reply: FastifyReply) {
  return handleCache(ETagType.mempool, request, reply);
}

export async function handleTransactionCache(request: FastifyRequest, reply: FastifyReply) {
  return handleCache(ETagType.transaction, request, reply);
}

export async function handleBlockCache(request: FastifyRequest, reply: FastifyReply) {
  return handleCache(ETagType.block, request, reply);
}

export async function handlePrincipalCache(request: FastifyRequest, reply: FastifyReply) {
  return handleCache(ETagType.principal, request, reply);
}

export async function handlePrincipalMempoolCache(request: FastifyRequest, reply: FastifyReply) {
  return handleCache(ETagType.principalMempool, request, reply);
}
