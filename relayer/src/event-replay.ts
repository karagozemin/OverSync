/**
 * @fileoverview Bounded replay tool for event handler fixtures.
 *
 * Replays a local sequence of public event fixtures through the real
 * `FusionEventManager` using isolated in-memory dependencies only. The tool:
 *
 * - validates every fixture and reports indexed errors;
 * - skips duplicate deliveries and out-of-order timestamps without touching
 *   external state;
 * - traces every emitted operation in stable input order;
 * - caps the fixture list so a replay cannot exhaust memory;
 * - disables persistence and never imports a network adapter.
 */

import { EventType, FusionEventManager, type EventMessage } from './event-handlers.js';
import {
  EventHistoryManager,
  ReplayPersistenceBlockedError
} from './event-history.js';
import type { OrdersService } from './orders.js';

/** Default maximum number of fixtures accepted by one replay. */
export const DEFAULT_MAX_REPLAY_FIXTURES = 500;
/** Hard ceiling that callers cannot raise through options. */
export const HARD_MAX_REPLAY_FIXTURES = 5000;

const KNOWN_EVENT_TYPES = new Set<string>(Object.values(EventType));

export type ReplayErrorCode =
  | 'invalid_input'
  | 'fixture_limit_exceeded'
  | 'invalid_options'
  | 'malformed_fixture'
  | 'unknown_event_type'
  | 'invalid_timestamp'
  | 'invalid_data'
  | 'invalid_metadata'
  | 'handler_failure';

export class ReplayInputError extends Error {
  constructor(
    readonly code: Extract<
      ReplayErrorCode,
      'invalid_input' | 'fixture_limit_exceeded' | 'invalid_options'
    >,
    message: string
  ) {
    super(message);
    this.name = 'ReplayInputError';
  }
}

/** A public event fixture accepted by the replay tool. */
export interface PublicEventFixture {
  eventId: string;
  eventType: EventType;
  timestamp: number;
  data: Record<string, unknown>;
  metadata?: EventMessage['metadata'];
}

export interface ReplayError {
  /** Position of the offending fixture in the original input array. */
  index: number;
  eventId: string | null;
  code: ReplayErrorCode;
  message: string;
}

export interface ReplaySkippedInput {
  /** Position of the skipped fixture in the original input array. */
  index: number;
  eventId: string | null;
  eventType: string | null;
  reason: 'malformed_fixture' | 'duplicate_event_id' | 'out_of_order';
  message: string;
}

export interface ReplayOperation {
  /** Position of the fixture in the original input array. */
  index: number;
  eventId: string;
  eventType: EventType;
  action: 'emit_event';
  orderHash: string | null;
}

export interface ReplayResult {
  ok: boolean;
  totalFixtures: number;
  operations: ReplayOperation[];
  skipped: ReplaySkippedInput[];
  errors: ReplayError[];
  counts: {
    processed: number;
    skipped: number;
    errors: number;
  };
  historySize: number;
}

export interface ReplayOptions {
  /** Maximum fixtures for this run. Defaults to 500, capped at 5000. */
  maxFixtures?: number;
}

export interface ReplayDependencies {
  ordersService: OrdersService;
  eventManager: FusionEventManager;
  eventHistory: EventHistoryManager;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Purely in-memory stand-in for the relayer's OrdersService. It never reads
 * or writes disk, network or chain state.
 */
function createInMemoryOrdersService(): OrdersService {
  const activeOrders = new Map<string, unknown>();
  const completedOrders = new Set<string>();
  const secrets = new Map<string, string[]>();

  const stub = {
    addOrder(input: { order?: { makingAmount?: string }; orderHash?: string }) {
      const orderHash =
        input.orderHash ??
        `replay-${activeOrders.size + 1}-${String(input.order?.makingAmount ?? '0')}`;
      activeOrders.set(orderHash, input);
      return orderHash;
    },
    completeOrder(orderHash: string) {
      activeOrders.delete(orderHash);
      completedOrders.add(orderHash);
    },
    getOrderStatus(orderHash: string) {
      return {
        orderHash,
        status: completedOrders.has(orderHash)
          ? 'executed'
          : activeOrders.has(orderHash)
            ? 'pending'
            : 'not_found'
      };
    },
    submitSecret(input: { orderHash: string; secret: string }) {
      const existing = secrets.get(input.orderHash) ?? [];
      existing.push(input.secret);
      secrets.set(input.orderHash, existing);
      return true;
    },
    getOrderSecrets(orderHash: string) {
      return { orderHash, secrets: secrets.get(orderHash) ?? [] };
    },
    getOrderCount() {
      return activeOrders.size;
    }
  };

  return stub as unknown as OrdersService;
}

/**
 * Build a fresh set of isolated dependencies for one replay run.
 *
 * Persistence and informational logs are disabled. Any later attempt to use a
 * persistence method on the history manager throws
 * `ReplayPersistenceBlockedError`.
 */
export function createReplayDependencies(): ReplayDependencies {
  const ordersService = createInMemoryOrdersService();
  const eventManager = new FusionEventManager(ordersService, { silent: true });
  const eventHistory = new EventHistoryManager({
    persistenceEnabled: false,
    silent: true,
    storageDirectory: '.replay-persistence-disabled'
  });

  return { ordersService, eventManager, eventHistory };
}

function validateMetadata(value: unknown): string | null {
  if (!isPlainObject(value)) return 'metadata must be an object';

  const stringFields = [
    'orderHash',
    'resolver',
    'recoveryId',
    'recoveryType',
    'recoveryStatus',
    'error',
    'type',
    'status'
  ];
  for (const field of stringFields) {
    if (value[field] !== undefined && typeof value[field] !== 'string') {
      return `metadata.${field} must be a string`;
    }
  }
  if (
    value.chainId !== undefined &&
    (typeof value.chainId !== 'number' || !Number.isFinite(value.chainId))
  ) {
    return 'metadata.chainId must be a finite number';
  }
  if (
    value.timestamp !== undefined &&
    (typeof value.timestamp !== 'number' || !Number.isFinite(value.timestamp))
  ) {
    return 'metadata.timestamp must be a finite number';
  }
  if (value.urgent !== undefined && typeof value.urgent !== 'boolean') {
    return 'metadata.urgent must be a boolean';
  }
  return null;
}

interface ValidatedFixture {
  fixture: PublicEventFixture;
  rawMetadata: Record<string, unknown> | undefined;
}

/**
 * Replay a sequence of public event fixtures through the event handlers.
 *
 * Input order is preserved. A fixture is skipped (not an error) when its
 * `eventId` was already seen or its timestamp moves backwards relative to the
 * last accepted fixture. Malformed fixtures are skipped and reported in both
 * `skipped` and `errors`, with their original index.
 *
 * Throws `ReplayInputError` when the input is not an array or exceeds the
 * configured fixture cap.
 */
export function replayEventFixtures(
  fixtures: unknown,
  options: ReplayOptions = {}
): ReplayResult {
  if (!Array.isArray(fixtures)) {
    throw new ReplayInputError('invalid_input', 'fixtures must be an array');
  }

  const maxFixtures = options.maxFixtures ?? DEFAULT_MAX_REPLAY_FIXTURES;
  if (
    !Number.isInteger(maxFixtures) ||
    maxFixtures < 1 ||
    maxFixtures > HARD_MAX_REPLAY_FIXTURES
  ) {
    throw new ReplayInputError(
      'invalid_options',
      `maxFixtures must be an integer between 1 and ${HARD_MAX_REPLAY_FIXTURES}`
    );
  }
  if (fixtures.length > maxFixtures) {
    throw new ReplayInputError(
      'fixture_limit_exceeded',
      `Replay accepts at most ${maxFixtures} fixtures, received ${fixtures.length}`
    );
  }

  const { eventManager, eventHistory } = createReplayDependencies();
  eventManager.on('any', (event: EventMessage) => {
    eventHistory.addEvent(event);
  });

  const operations: ReplayOperation[] = [];
  const skipped: ReplaySkippedInput[] = [];
  const errors: ReplayError[] = [];
  const seenEventIds = new Set<string>();
  let lastTimestamp: number | null = null;

  const skipMalformed = (
    index: number,
    eventId: string | null,
    eventType: string | null,
    code: ReplayErrorCode,
    message: string
  ): void => {
    skipped.push({
      index,
      eventId,
      eventType,
      reason: 'malformed_fixture',
      message
    });
    errors.push({ index, eventId, code, message });
  };

  for (let index = 0; index < fixtures.length; index++) {
    const raw = fixtures[index];

    if (!isPlainObject(raw)) {
      skipMalformed(index, null, null, 'malformed_fixture', 'Fixture must be an object');
      continue;
    }

    const eventIdValue = raw.eventId;
    const eventId =
      typeof eventIdValue === 'string' && eventIdValue.trim().length > 0
        ? eventIdValue.trim()
        : null;
    const eventTypeValue = raw.eventType;
    const eventTypePreview =
      typeof eventTypeValue === 'string' ? eventTypeValue : null;

    if (eventId === null) {
      skipMalformed(
        index,
        null,
        eventTypePreview,
        'malformed_fixture',
        'eventId must be a non-empty string'
      );
      continue;
    }
    if (typeof eventTypeValue !== 'string' || eventTypeValue.length === 0) {
      skipMalformed(
        index,
        eventId,
        eventTypePreview,
        'malformed_fixture',
        'eventType must be a non-empty string'
      );
      continue;
    }
    if (!KNOWN_EVENT_TYPES.has(eventTypeValue)) {
      skipMalformed(
        index,
        eventId,
        eventTypeValue,
        'unknown_event_type',
        `Unknown eventType "${eventTypeValue}"`
      );
      continue;
    }
    const timestamp = raw.timestamp;
    if (
      typeof timestamp !== 'number' ||
      !Number.isFinite(timestamp) ||
      timestamp < 0
    ) {
      skipMalformed(
        index,
        eventId,
        eventTypeValue,
        'invalid_timestamp',
        'timestamp must be a finite non-negative number'
      );
      continue;
    }
    if (!isPlainObject(raw.data)) {
      skipMalformed(
        index,
        eventId,
        eventTypeValue,
        'invalid_data',
        'data must be an object'
      );
      continue;
    }
    let rawMetadata: Record<string, unknown> | undefined;
    if (raw.metadata !== undefined) {
      const metadataError = validateMetadata(raw.metadata);
      if (metadataError) {
        skipMalformed(
          index,
          eventId,
          eventTypeValue,
          'invalid_metadata',
          metadataError
        );
        continue;
      }
      rawMetadata = raw.metadata as Record<string, unknown>;
    }

    if (seenEventIds.has(eventId)) {
      skipped.push({
        index,
        eventId,
        eventType: eventTypeValue,
        reason: 'duplicate_event_id',
        message: `Duplicate delivery of eventId "${eventId}" skipped`
      });
      continue;
    }
    seenEventIds.add(eventId);

    if (lastTimestamp !== null && timestamp < lastTimestamp) {
      skipped.push({
        index,
        eventId,
        eventType: eventTypeValue,
        reason: 'out_of_order',
        message: `Timestamp ${timestamp} is earlier than the last accepted timestamp ${lastTimestamp}`
      });
      continue;
    }

    const validated: ValidatedFixture = {
      fixture: {
        eventId,
        eventType: eventTypeValue as EventType,
        timestamp,
        data: raw.data,
        metadata: rawMetadata as EventMessage['metadata'] | undefined
      },
      rawMetadata
    };

    try {
      eventManager.emitEvent(
        validated.fixture.eventType,
        validated.fixture.data,
        validated.fixture.metadata ?? {}
      );
      operations.push({
        index,
        eventId,
        eventType: validated.fixture.eventType,
        action: 'emit_event',
        orderHash:
          typeof validated.rawMetadata?.orderHash === 'string'
            ? validated.rawMetadata.orderHash
            : null
      });
      lastTimestamp = timestamp;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push({
        index,
        eventId,
        code: 'handler_failure',
        message: `Event handler failed: ${message}`
      });
      skipped.push({
        index,
        eventId,
        eventType: eventTypeValue,
        reason: 'malformed_fixture',
        message: `Event handler failed: ${message}`
      });
    }
  }

  return {
    ok: errors.length === 0,
    totalFixtures: fixtures.length,
    operations,
    skipped,
    errors,
    counts: {
      processed: operations.length,
      skipped: skipped.length,
      errors: errors.length
    },
    historySize: eventHistory.queryEvents({ limit: Number.MAX_SAFE_INTEGER }).pagination.total
  };
}

export { ReplayPersistenceBlockedError };
