import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {expect, it} from 'vitest';
import {assertE2ePortsAvailable, serviceExitFailure} from '../../scripts/e2e-service-ownership.mjs';

it('refuses an occupied E2E port without interrupting its existing server', async () => {
  const server = createServer(socket => socket.end('preserved'));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Missing test port');
    await expect(assertE2ePortsAvailable([address.port])).rejects.toThrow('unavailable');
    expect(server.listening).toBe(true);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

it('rejects a failed owned child even when another service could return healthy', async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(7)'], {windowsHide: true});
  const completed = new Promise(resolve => child.once('close', (code, signal) => resolve({code, signal})));
  await expect(serviceExitFailure([{child, completed}])).rejects.toThrow('code 7');
});
