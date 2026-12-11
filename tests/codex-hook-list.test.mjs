import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { listCodexHooks } from '../shared/codex-hook-list.mjs';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

it('returns the hook response before the probe process exits', async () => {
  vi.stubEnv('CODEX_APP_RUNTIME_CLI_PATH', process.execPath);
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValueOnce(child);
  const hooks = [{ eventName: 'userPromptSubmit', trustStatus: 'trusted' }];
  try {
    const result = listCodexHooks(process.cwd());
    child.stdout.write('{"id":1,"result":{}}\n');
    child.stdout.write(JSON.stringify({ id: 2, result: { data: [{ hooks }] } }) + '\n');
    await expect(result).resolves.toEqual(hooks);
    expect(child.stdin.writableEnded).toBe(true);
    expect(child.kill).not.toHaveBeenCalled();
  } finally {
    child.emit('close', 0);
    child.stdin.destroy();
    child.stdout.destroy();
    vi.unstubAllEnvs();
  }
});
