import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

function codexCommand() {
  const bundled = process.env.CODEX_APP_RUNTIME_CLI_PATH;
  if (bundled && path.isAbsolute(bundled) && existsSync(bundled)) return [bundled];
  if (process.platform !== 'win32') return ['codex'];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const binary = path.join(dir, 'codex.exe');
    if (existsSync(binary)) return [binary];
    const npmEntry = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (existsSync(npmEntry)) return [process.execPath, npmEntry];
  }
  throw new Error('Codex CLI unavailable');
}

// Let Codex compute its own effective trust state. This opens no thread,
// executes no hooks, and writes no approvals.
export function listCodexHooks(cwd) {
  const [command, ...args] = codexCommand();
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args, 'app-server', '--listen', 'stdio://'], {
      cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    const output = createInterface({ input: child.stdout });
    let finished = false;
    const timer = setTimeout(() => finish(new Error('Codex hook check timed out')), 2500);
    function finish(error, hooks) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      output.close();
      if (error) {
        child.stdin.destroy();
        child.kill();
        reject(error);
        return;
      }
      // The reply is authoritative even if Codex background tasks delay exit.
      // EOF lets the process shut down, with a timed kill as a backstop.
      const shutdown = setTimeout(() => child.kill(), 1000);
      shutdown.unref();
      child.once('close', () => clearTimeout(shutdown));
      child.stdin.end();
      resolve(hooks);
    }
    child.once('error', finish);
    child.once('close', () => finish(new Error('Codex hook check exited early')));
    child.stdin.on('error', finish);
    output.on('error', finish);
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    output.on('line', (line) => {
      try {
        const reply = JSON.parse(line);
        if (reply.id === 1 && reply.result) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'hooks/list', params: { cwds: [cwd] } });
        } else if (reply.id === 1 || reply.id === 2) {
          const entry = reply.result?.data?.[0];
          if (!Array.isArray(entry?.hooks) || entry.errors?.length) throw new Error('Codex hook list unavailable');
          finish(null, entry.hooks);
        }
      } catch (error) {
        finish(error);
      }
    });
    send({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'midbrain_capture_check', version: '1' },
      capabilities: { experimentalApi: true },
    } });
  });
}
