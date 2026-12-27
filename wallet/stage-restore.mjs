// A separate explicit command for materializing checked files. Rehearsal
// itself is always read-only with respect to both original directories.
import {readdirSync} from 'node:fs';
import {isDeepStrictEqual,parseArgs} from 'node:util';
import {copySet,verifySet} from './backup-set.mjs';
import {listReservations,validateRoot} from './reservations.mjs';
import {checkedRestore,rehearsalOptions,runRecoveryCommand} from './rehearse.mjs';

function check(ok) {
  if (!ok) throw new Error('Cannot stage this recovery set');
}

export function stagingOptions(args) {
  const {values,tokens}=parseArgs({args,tokens:true,allowPositionals:false,
    options:Object.fromEntries(['binary','set','fingerprint','current','wallet','rpcport','into'].map(k=>[k,{type:'string'}]))});
  check(tokens.length===Object.keys(values).length && values.into);
  const {into,...options}=values;
  const rehearsalArgs=Object.entries(options).map(([k,v])=>'--'+k+'='+v);
  const {set,current,fingerprint}=rehearsalOptions(rehearsalArgs);
  validateRoot(into);
  for (const path of [set,current].filter(Boolean)) {
    check(into!==path && !into.startsWith(path+'/') && !path.startsWith(into+'/'));
  }
  check(readdirSync(into).length===0);
  return {set,current,fingerprint,into,rehearsalArgs};
}

export async function stageRestore(args,signal) {
  const {set,current,fingerprint,into,rehearsalArgs}=stagingOptions(args);
  const {report,verifyCurrent}=await checkedRestore(rehearsalArgs,signal);
  signal?.throwIfAborted();
  const expected=verifySet(set,fingerprint);
  if (current) check(isDeepStrictEqual(listReservations(current),expected.reservations));
  const restored=copySet(set,fingerprint,into);
  check(isDeepStrictEqual(restored,expected) && isDeepStrictEqual(verifySet(set,fingerprint),expected));
  await verifyCurrent();
  return {result:'staged',requests:report.requests,reservations:report.reservations,
    currentCompared:report.currentCompared,rehearsed:true,...(report.walletCompared?{walletCompared:true}:{})};
}

if (import.meta.main) await runRecoveryCommand(stageRestore,
  'Recovery was not staged successfully. Do not use partial output. Preserve the source and retry with an empty private directory.',
  'Use node wallet/stage-restore.mjs --binary bin/qbitd-lab --set /private/backup --fingerprint SHA256 [--current /private/datadir [--wallet NAME --rpcport PORT]] --into /empty/private/directory');
