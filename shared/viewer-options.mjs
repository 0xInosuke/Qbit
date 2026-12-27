import { parseArgs } from 'node:util';

export function parseOptions(args, names, duplicateMessage) {
  const options = Object.fromEntries(names.map(key => [key, { type: 'string' }]));
  const { values, tokens } = parseArgs({ args, options, tokens: true, allowPositionals: false });
  if (tokens.length !== Object.keys(values).length) throw new Error(duplicateMessage);
  return values;
}

export function validPort(value) {
  return /^[1-9]\d{0,4}$/.test(value) && Number(value) <= 65535;
}

export function validInterval(value) {
  return /^[1-9]\d{0,3}$/.test(value) && Number(value) >= 3 && Number(value) <= 3600;
}
