// Share failure categories with the first-confirmation exercise. A recovery
// event is complete only after the wallet, node and explorer observations agree.
import { recoveryFailure } from './payer-resume.mjs';

const phases = new Set([
  'preflight', 'startup', 'download', 'connection', 'pool', 'branch',
  'wallet-load', 'accounting', 'isolation', 'inputs', 'ledger',
]);

class PhaseFailure extends Error {
  constructor(phase, error) {
    super('Payer reorganization recovery failed');
    this.phase = phase;
    this.kind = recoveryFailure(error).kind;
  }
}

export function reorgFailure(error) {
  if (error instanceof PhaseFailure) return { phase: error.phase, kind: error.kind };
  return { kind: recoveryFailure(error).kind };
}

export async function runRecovery(action, status, observe) {
  const recovery = [];
  async function record(phase, operation) {
    try {
      const result = await operation();
      recovery.push(phase);
      return result;
    } catch (error) {
      throw new PhaseFailure(phase, error);
    }
  }
  function step(phase, operation) {
    if (!phases.has(phase)) throw new Error('Unknown recovery phase');
    return record(phase, operation);
  }

  const result = await action(step);
  const state = { ...result, ...await record('status', status) };
  const index = await record('index', () => observe(state));
  return { ...state, index, recovery };
}
