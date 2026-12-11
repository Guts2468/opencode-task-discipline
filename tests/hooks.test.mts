import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const testHome = process.env.TD_TEST_HOME;
assert.ok(testHome && homedir() === testHome, 'Run tests through tests/run.sh');
const config = join(testHome, '.config/opencode');
mkdirSync(config, { recursive: true });
writeFileSync(join(config, 'task-discipline.json'), JSON.stringify({
  idleDelayMs: 50,
  maxContinuations: 2,
  logEnabled: false,
}));
const sleep = Bun.sleep;
const pending = (content: string) => ({ content, status: 'pending', priority: 'medium' });

const source = process.env.TD_SOURCE ?? fileURLToPath(new URL('../task-discipline.ts', import.meta.url));
const plugin = (await import(pathToFileURL(source).href)).default;
let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); console.log('PASS ' + name); }
  catch (error) { failed++; console.log('FAIL ' + name + ' — ' + (error as Error).message.split('\n')[0]); }
}
async function fixture(postError = false) {
  let todos = [pending('Review release candidate'), pending('Write release notes')];
  const prompts: string[] = [];
  const hooks = await plugin.server({ client: { session: {
    todo: async () => ({data: todos}),
    promptAsync: async ({ body }: any) => {
      prompts.push(body.parts[0].text);
      if (postError) return { error: { name: 'UnknownError' }, response: { ok: false, status: 500 } };
      return { response: { ok: true, status: 204 } };
    },
  } } });
  const id = 'ses_fixture';
  const event = (type: string, properties: any = {}) => hooks.event({event:{type, properties: {sessionID:id, ...properties}}});
  const write = async (next: any[]) => {
    const output = {args:{todos:next}};
    await hooks['tool.execute.before']({sessionID:id, tool:'todowrite'}, output);
    todos = output.args.todos;
    return todos;
  };
  const tool = () => hooks['tool.execute.before']({sessionID:id, tool:'read'}, {args:{}});
  const idle = () => event('session.idle');
  const assistant = () => event('message.updated', {info:{sessionID:id, id:'msg_assistant', role:'assistant'}});
  const human = () => event('message.updated', {info:{sessionID:id, id:'msg_human', role:'user'}});
  const abort = () => event('session.error', {error:{name:'MessageAbortedError'}});
  const answer = (text: string) => event('message.part.updated', {part:{sessionID:id, messageID:'msg_assistant', type:'text', text}});
  await event('todo.updated', {todos});
  return { prompts, hooks, event, id, write, tool, idle, assistant, human, abort, answer };
}
await check('restores a dropped todo and anchors only unfinished work', async () => {
  const f = await fixture();
  const replaced = await f.write([{ ...pending('Review release candidate'), status:'completed' }]);
  assert.equal(replaced.length, 2);
  await f.assistant();
  const out = {system:['original']};
  await f.hooks['experimental.chat.system.transform']({sessionID:f.id}, out);
  assert.match(out.system.join('\n'), /Write release notes/);
  assert.doesNotMatch(out.system.join('\n'), /Review release candidate/);
});
await check('duplicate idle events yield one continuation and a genuine question pauses', async () => {
  const f = await fixture();
  await f.idle(); await f.idle(); await sleep(90);
  assert.equal(f.prompts.length, 1);
  await f.assistant(); await f.answer('Should I wait?'); await f.idle(); await sleep(90);
  assert.equal(f.prompts.length, 1);
});
await check('stall threshold sends one reconciliation and completion unlocks tools', async () => {
  const f = await fixture();
  for (let i=0; i<4; i++) { await f.idle(); await sleep(85); }
  assert.equal(f.prompts.length, 3);
  assert.match(f.prompts[2], /Tool calls are blocked/);
  await assert.rejects(f.tool(), /BLOCKED by task-discipline/);
  await f.write([{ ...pending('Review release candidate'), status:'completed' }, pending('Write release notes')]);
  await f.tool();
});
await check('new human turn during grace period cancels pending continuation', async () => {
  const f = await fixture();
  await f.idle(); await sleep(5);
  await f.human();
  await sleep(85);
  assert.equal(f.prompts.length, 0, 'sent an automatic prompt after a new human message');
});
await check('a busy session cancels an idle check', async () => {
  const f = await fixture();
  await f.idle();
  await sleep(5);
  await f.event('session.status', {status:{type:'busy'}});
  await sleep(85);
  assert.equal(f.prompts.length, 0);
});
await check('a retained completed todo still provides evidence of a partial edit', async () => {
  const f = await fixture();
  const completed = { ...pending('Review release candidate'), status:'completed' };
  await f.write([completed, pending('Write release notes')]);
  const result = await f.write([completed]);
  assert.ok(result.some(todo => todo.content === 'Write release notes'));
});
await check('abort remains effective through repeated idle events', async () => {
  const f = await fixture();
  await f.abort(); await f.idle(); await sleep(5); await f.idle(); await sleep(85);
  assert.equal(f.prompts.length, 0, 'sent an automatic prompt after an abort');
});
await check('non-2xx prompt requests do not count toward stalls', async () => {
  const f = await fixture(true);
  for (let i=0; i<3; i++) { await f.idle(); await sleep(85); }
  await f.tool();
  assert.ok(f.prompts.every(text => !text.includes('Tool calls are blocked')));
});
console.log(failed + ' failed hook checks');
process.exit(failed ? 1 : 0);
