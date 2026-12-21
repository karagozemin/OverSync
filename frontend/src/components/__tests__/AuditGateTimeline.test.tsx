import { render, screen } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { AuditGateTimeline, AUDIT_GATES } from '../AuditGateTimeline';

describe('AuditGateTimeline', () => {
  test('renders the roadmap gate list without coordinator dependencies', () => {
    render(<AuditGateTimeline />);
    expect(screen.getByRole('list', { name: /launch gates in order/i })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(AUDIT_GATES.length);
  });
});
