import {createServer} from 'node:net';

export async function assertE2ePortsAvailable(ports = [3100, 3101, 3102, 3103]) {
  const reservations = [];
  try {
    for (const port of ports) {
      const server = createServer();
      reservations.push(server);
      await new Promise((resolve, reject) => {
        server.once('error', () => reject(new Error(`E2E port ${port} is unavailable; preserve the existing service and use an isolated environment.`)));
        server.listen(port, '127.0.0.1', resolve);
      });
    }
  } finally {
    await Promise.all(reservations.filter(server => server.listening).map(server =>
      new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))));
  }
}

export function serviceExitFailure(services) {
  return Promise.race(services.map(({child, completed}) => completed.then(result => {
    throw new Error(`Owned E2E service PID ${child.pid ?? 'unstarted'} exited (code ${result.code}, signal ${result.signal}).`,
      {cause: result.error});
  })));
}
