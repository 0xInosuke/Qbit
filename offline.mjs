// Isolated test-wallet process. The only inputs are local files, public
// transaction parameters and a single passphrase line on standard input.
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createBackup, restoreBackup } from './backup.mjs';
import { createWallet, validAddress, verifyBytes } from './wallet.mjs';
import { parseAmount, formatAmount, signingBytes, txid } from './chain.mjs';
import { loadChain, readJsonFile } from './store.mjs';

const usage = `Qbit · 离线测试钱包（无价值测试币）
node offline.mjs create --wallet <加密备份文件>
node offline.mjs address --wallet <加密备份文件>
node offline.mjs sign --wallet <加密备份文件> --ledger <账本> --to <地址> --amount <Q> --out <交易文件>
通过标准输入管道提供一行 12–256 字符的测试口令。创建和签名均不覆盖现有文件。`;

async function passphrase() {
  if (process.stdin.isTTY) throw new Error('为防止回显，请按 README 说明使用管道传入口令');
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 514) throw new Error('口令输入超长');
  }
  const value = text.replace(/\r?\n$/, '');
  if (!value || /[\r\n\0]/.test(value)) throw new Error('请提供一行测试口令');
  return value;
}

function writeNew(path, data) {
  writeFileSync(path, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600, flush: true });
}

async function run() {
  const [, , command, ...args] = process.argv;
  if (command === '--help') return console.log(usage);
  if (!['create', 'address', 'sign'].includes(command)) throw new Error(usage);
  const names = command === 'sign' ? ['wallet', 'ledger', 'to', 'amount', 'out'] : ['wallet'];
  const { values } = parseArgs({
    args, options: Object.fromEntries(names.map(name => [name, { type: 'string' }])),
  });
  if (names.some(name => !values[name]) || args.length !== 2 * names.length) throw new Error(usage);
  if (command === 'create') {
    const wallet = createWallet();
    const secret = await passphrase();
    const backup = createBackup(wallet, secret);
    if (restoreBackup(backup, secret).address !== wallet.address) throw new Error('备份复验失败');
    writeNew(values.wallet, backup);
    return console.log(JSON.stringify({ address: wallet.address }));
  }
  const backup = readJsonFile(values.wallet, 16 * 1024);
  const wallet = restoreBackup(backup, await passphrase());
  if (command === 'address') return console.log(JSON.stringify({ address: wallet.address }));

  if (!validAddress(values.to)) throw new Error('收款地址错误');
  const amount = parseAmount(values.amount);
  const chain = loadChain(values.ledger);
  const tx = chain.payment(wallet, values.to, amount);
  if (!verifyBytes(tx.publicKey, signingBytes(tx), tx.signature)) throw new Error('本地验签失败');
  writeNew(values.out, tx);
  console.log(JSON.stringify({
    txid: txid(tx), from: wallet.address, to: values.to,
    amount: formatAmount(amount), ledgerTip: chain.tip,
  }));
}

if (import.meta.main) {
  run().catch(err => {
    // Never echo file contents, passphrases, or unrecognized command arguments.
    const reason = err.code === 'EEXIST' ? '输出文件已存在，拒绝覆盖' :
      err.code === 'ENOENT' ? '文件或目录不存在' :
      err instanceof SyntaxError || err.code?.startsWith('ERR_PARSE_ARGS') ? '文件或参数格式错误' :
      err.message;
    console.error('离线操作失败。', reason);
    process.exitCode = 1;
  });
}
