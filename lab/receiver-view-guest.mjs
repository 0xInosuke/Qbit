// A and B run their ordinary payment and explorer roles on import.
import { hostname } from 'node:os';
import { runReceiver } from './requests-guest.mjs';
import { receiverView } from './receiver-view.mjs';

const id = process.argv.length === 2 ? hostname().at(-1) : process.argv[2];
if (id === 'C') await runReceiver(receiverView());
