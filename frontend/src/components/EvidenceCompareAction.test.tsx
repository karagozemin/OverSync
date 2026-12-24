import { describe, test, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import EvidenceCompareAction from './EvidenceCompareAction';

const evidence = (address: string, network = 'testnet') =>
  JSON.stringify({
    networkMode: network,
    contracts: [{ name: 'HTLCEscrow', chain: 'Ethereum (Sepolia)', address }],
    testCoverage: [{ layer: 'SDK', testCount: 8, framework: 'Vitest' }],
    generatedAt: new Date().toISOString(),
  });

const file = (text: string, name = 'evidence.json') => {
  const f = new File([text], name, { type: 'application/json' });
  // jsdom's File may not implement text(); provide it so reads stay local.
  if (typeof f.text !== 'function') (f as any).text = () => Promise.resolve(text);
  return f;
};

describe('EvidenceCompareAction', () => {
  test('shows differences once both files are chosen and resets when one is replaced', async () => {
    const user = userEvent.setup();
    render(<EvidenceCompareAction />);

    await user.upload(screen.getByLabelText('First evidence export'), file(evidence('0xAAA1')));
    expect(screen.queryByRole('region', { name: 'Evidence comparison' })).toBeNull();

    await user.upload(screen.getByLabelText('Second evidence export'), file(evidence('0xBBB2')));
    const region = await screen.findByRole('region', { name: 'Evidence comparison' });
    expect(region.textContent).toContain('0xAAA1 → 0xBBB2');

    // Replacing the second file with a bad one drops the old result.
    await user.upload(screen.getByLabelText('Second evidence export'), file('{nope'));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Evidence comparison' })).toBeNull());
    expect((await screen.findByRole('alert')).textContent).toMatch(/^Second export:/);

    // A valid replacement recomputes against the new file.
    await user.upload(screen.getByLabelText('Second evidence export'), file(evidence('0xAAA1')));
    const again = await screen.findByRole('region', { name: 'Evidence comparison' });
    expect(again.textContent).toContain('No differences');
  });

  test('reports a network mismatch and shows no comparison', async () => {
    const user = userEvent.setup();
    render(<EvidenceCompareAction />);
    await user.upload(screen.getByLabelText('First evidence export'), file(evidence('0xAAA1')));
    await user.upload(screen.getByLabelText('Second evidence export'), file(evidence('0xAAA1', 'mainnet')));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Network mismatch/);
    expect(screen.queryByRole('region', { name: 'Evidence comparison' })).toBeNull();
  });
});
