import { useEffect, useReducer, useState } from 'react';

export type GateStatus = 'complete' | 'in_progress' | 'planned' | 'blocked';

export interface AuditGate {
  id: string;
  title: string;
  status: GateStatus;
  evidence: string;
  target?: string;
  tbdReason?: string;
}

export const AUDIT_GATES: readonly AuditGate[] = [
  {
    id: 'testnet-v2-live',
    title: 'Testnet v2 live',
    status: 'complete',
    evidence: 'The v2 HTLC stack and resolver network are available on Sepolia and Stellar testnet.',
    target: 'Q2 2026',
  },
  {
    id: 'resolver-onboarding',
    title: 'Resolver onboarding',
    status: 'in_progress',
    evidence: 'The reference resolver is available; community onboarding remains in progress.',
    tbdReason: 'The onboarding window depends on external audit engagement.',
  },
  {
    id: 'fuzz-differential-testing',
    title: 'Fuzz & differential testing',
    status: 'in_progress',
    evidence: 'Fuzz, invariant, and cross-chain differential testing are in active development.',
    target: 'Q3 2026',
  },
  {
    id: 'external-audit',
    title: 'External audit',
    status: 'planned',
    evidence: 'Independent EVM and Soroban contract audits are planned before mainnet deployment.',
    target: 'Q4 2026',
  },
  {
    id: 'multisig-governance',
    title: 'Multisig / governance readiness',
    status: 'planned',
    evidence: 'Multisig migration and governance readiness follow the audit.',
    tbdReason: 'A wallet address will be published after the original owners are selected.',
  },
  {
    id: 'mainnet-v2-enablement',
    title: 'Mainnet v2 enablement',
    status: 'planned',
    evidence: 'Mainnet deployment is contingent on a public audit report; the frontend toggle remains disabled until the launch criteria close.',
    target: 'Q1 2027',
  },
];

export interface AuditGateTimelineProps {
  gates?: readonly AuditGate[];
  showIntro?: boolean;
}

const STATUS_LABEL: Record<GateStatus, string> = {
  complete: 'Complete',
  in_progress: 'In progress',
  planned: 'Planned',
  blocked: 'Blocked',
};

export function AuditGateTimeline({
  gates = AUDIT_GATES,
  showIntro = true,
}: AuditGateTimelineProps) {
  return (
    <section
      className="surface-panel rounded-2xl p-6 md:p-8"
      aria-labelledby="audit-gate-timeline-heading"
      data-testid="audit-gate-timeline"
    >
      {showIntro && (
        <header className="mb-6">
          <h2 id="audit-gate-timeline-heading" className="text-2xl font-semibold text-white">
            Audit-gate timeline
          </h2>
          <p className="mt-3 text-sm leading-6 text-slate-300/90">
            Read-only view of the launch gates. Missing dates are shown as TBD rather than invented.
          </p>
        </header>
      )}
      <ol aria-label="Launch gates in order" className="space-y-5">
        {gates.map((gate) => (
          <li
            key={gate.id}
            data-testid={`audit-gate-${gate.id}`}
            data-status={gate.status}
            className="rounded-xl border border-white/10 bg-white/[0.035] p-4"
          >
            <h3 className="font-semibold text-white">{gate.title}</h3>
            <span data-testid={`audit-gate-status-${gate.id}`}>
              {STATUS_LABEL[gate.status]}
            </span>
            <p className="mt-2 text-sm text-slate-300/90">{gate.evidence}</p>
            <p data-testid={`audit-gate-target-${gate.id}`} className="mt-2 text-xs text-slate-400">
              {gate.target ?? 'TBD'}
            </p>
            {gate.tbdReason && <p className="text-xs text-slate-400">{gate.tbdReason}</p>}
          </li>
        ))}
      </ol>
    </section>
  );
}

export default AuditGateTimeline;

const TIMELINE_STEPS = ['escrow', 'secret', 'claim'] as const;
type TimelineStep = (typeof TIMELINE_STEPS)[number];
type CoordinatorStatus =
  | 'announced'
  | 'src_locked'
  | 'dst_locked'
  | 'secret_revealed'
  | 'completed'
  | 'refunded'
  | 'failed'
  | 'expired';

export const COORDINATOR_STATUS_TO_STEP: Record<CoordinatorStatus, TimelineStep | null> = {
  announced: null,
  src_locked: 'escrow',
  dst_locked: 'escrow',
  secret_revealed: 'secret',
  completed: 'claim',
  refunded: null,
  failed: null,
  expired: null,
};

export interface OrderTimelineState {
  orderId: string;
  completed: TimelineStep[];
  awaiting: TimelineStep | null;
  error: string | null;
}

export type OrderTimelineAction =
  | { type: 'order'; orderId: string; status: string }
  | { type: 'requested'; orderId: string; step: TimelineStep }
  | { type: 'error'; orderId: string; message: string };

export function initialOrderTimeline(orderId: string): OrderTimelineState {
  return { orderId, completed: [], awaiting: null, error: null };
}

export function orderTimelineReducer(
  state: OrderTimelineState,
  action: OrderTimelineAction,
): OrderTimelineState {
  if (state.orderId !== action.orderId) return state;
  if (action.type === 'requested') {
    return { ...state, awaiting: action.step, error: null };
  }
  if (action.type === 'error') {
    return { ...state, error: action.message };
  }
  if (!(action.status in COORDINATOR_STATUS_TO_STEP)) {
    return {
      ...state,
      completed: [],
      awaiting: null,
      error: `Unknown coordinator status "${action.status}"`,
    };
  }
  if (action.status === 'refunded' || action.status === 'failed' || action.status === 'expired') {
    return {
      ...state,
      completed: [],
      awaiting: null,
      error: `Order ${action.status}`,
    };
  }

  const step = COORDINATOR_STATUS_TO_STEP[action.status as CoordinatorStatus];
  const stepIndex = step ? TIMELINE_STEPS.indexOf(step) : -1;
  const completed = TIMELINE_STEPS.slice(0, stepIndex + 1);
  return {
    ...state,
    completed,
    awaiting: state.awaiting && !completed.includes(state.awaiting) ? state.awaiting : null,
    error: null,
  };
}

export interface CoordinatorOrderResponse {
  publicId: string;
  status: string;
}

export interface OrderStatusTimelineProps {
  orderId: string;
  fetchOrder: (orderId: string) => Promise<CoordinatorOrderResponse>;
}

export function OrderStatusTimeline({ orderId, fetchOrder }: OrderStatusTimelineProps) {
  const [state, dispatch] = useReducer(orderTimelineReducer, orderId, initialOrderTimeline);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let active = true;
    void fetchOrder(orderId).then(
      (order) => {
        if (active && order.publicId === orderId) {
          dispatch({ type: 'order', orderId, status: order.status });
        }
      },
      (error: unknown) => {
        if (active) {
          dispatch({
            type: 'error',
            orderId,
            message: error instanceof Error ? error.message : 'Order status request failed',
          });
        }
      },
    );
    return () => {
      active = false;
    };
  }, [orderId, fetchOrder, refresh]);

  const requestStatus = (step: TimelineStep) => {
    dispatch({ type: 'requested', orderId, step });
    setRefresh((previous) => previous + 1);
  };

  return (
    <ol aria-label="Order status timeline">
      {TIMELINE_STEPS.map((step) => {
        const status = state.completed.includes(step)
          ? 'complete'
          : state.awaiting === step
            ? 'awaiting_coordinator'
            : 'not_started';
        return (
          <li key={step} data-testid={`order-step-${step}`} data-status={status}>
            <span>{step}</span>
            <button type="button" onClick={() => requestStatus(step)}>
              I did this
            </button>
          </li>
        );
      })}
      {state.error && <li data-testid="order-step-error">{state.error}</li>}
    </ol>
  );
}
