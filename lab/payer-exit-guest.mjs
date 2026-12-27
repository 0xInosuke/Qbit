// A dedicated entry point keeps the controlled exit out of normal trials.
import { runGuest } from './payer-reorg-guest.mjs';

await runGuest({ exitOnResume: true });
