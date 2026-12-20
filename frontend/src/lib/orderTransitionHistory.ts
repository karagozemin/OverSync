export type OrderTransitionEvent =
  | {
      kind: 'applied';
      from: string | null;
      to: string;
      timestamp: number;
    }
  | {
      kind: 'refused';
      from: string;
      to: string;
      timestamp: number;
      reasonCode: string;
    };

export interface OrderTransitionHistory {
  currentStatus: string;
  events: OrderTransitionEvent[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isUnixTimestamp(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    Number.isFinite(new Date(value * 1000).getTime())
  );
}

export function readOrderTransitionHistory(body: unknown): OrderTransitionHistory {
  if (!isRecord(body) || typeof body.status !== 'string') {
    throw new Error('Coordinator returned an invalid transition history.');
  }

  const events: Array<{ event: OrderTransitionEvent; index: number }> = [];
  let index = 0;

  if (Array.isArray(body.transitions)) {
    for (const value of body.transitions) {
      if (
        isRecord(value) &&
        typeof value.to === 'string' &&
        isUnixTimestamp(value.timestamp)
      ) {
        events.push({
          event: {
            kind: 'applied',
            from: typeof value.from === 'string' ? value.from : null,
            to: value.to,
            timestamp: value.timestamp,
          },
          index,
        });
      }
      index += 1;
    }
  }

  if (Array.isArray(body.rejectedTransitions)) {
    for (const value of body.rejectedTransitions) {
      if (
        isRecord(value) &&
        typeof value.from === 'string' &&
        typeof value.to === 'string' &&
        typeof value.code === 'string' &&
        isUnixTimestamp(value.timestamp)
      ) {
        events.push({
          event: {
            kind: 'refused',
            from: value.from,
            to: value.to,
            timestamp: value.timestamp,
            reasonCode: value.code,
          },
          index,
        });
      }
      index += 1;
    }
  }

  events.sort((a, b) => a.event.timestamp - b.event.timestamp || a.index - b.index);
  return { currentStatus: body.status, events: events.map(({ event }) => event) };
}
