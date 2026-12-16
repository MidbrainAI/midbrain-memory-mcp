import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { inspectCaptureStatus } from '../shared/capture-status.mjs';
import { listCodexHooks } from '../shared/codex-hook-list.mjs';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

let child;
beforeEach(() => {
  vi.stubEnv('CODEX_APP_RUNTIME_CLI_PATH', process.execPath);
  child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValueOnce(child);
});

afterEach(() => {
  child.emit('close', 0);
  child.stdin.destroy();
  child.stdout.destroy();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it('returns a slow hook response before the probe process exits', async () => {
  vi.useFakeTimers();
  const hooks = [{ eventName: 'userPromptSubmit', trustStatus: 'trusted' }];
  const result = listCodexHooks(process.cwd()).catch((error) => error);
  await vi.advanceTimersByTimeAsync(3000);
  child.stdout.write('{"id":1,"result":{}}\n');
  child.stdout.write(JSON.stringify({ id: 2, result: { data: [{ hooks }] } }) + '\n');
  expect(await result).toEqual(hooks);
  expect(child.stdin.writableEnded).toBe(true);
  expect(child.kill).not.toHaveBeenCalled();
});

it('reports a timed out approval check as unknown and stops the helper', async () => {
  vi.useFakeTimers();
  const status = inspectCaptureStatus('codex');
  await vi.advanceTimersByTimeAsync(5000);
  await expect(status).resolves.toMatchObject({ state: 'unknown', message: expect.stringMatching(/timed out/) });
  expect(child.kill).toHaveBeenCalledOnce();
});

it('reports an early exit as unknown', async () => {
  const status = inspectCaptureStatus('codex');
  child.emit('close', 1);
  await expect(status).resolves.toMatchObject({ state: 'unknown', message: expect.stringMatching(/closed before returning/) });
});
