/** Entry point: load config, start the server, stop cleanly on Ctrl-C or SIGTERM. */
import { loadConfig } from './config.ts';
import { startServer } from './server.ts';
import { log } from './validation.ts';

const config = loadConfig();
if (config.writers.length === 0) {
  log('warn', 'no_writers', {
    note: 'writers is empty: only ephemeral events and public kinds 0 and 10002 will be accepted',
  });
}

const running = await startServer(config);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    log('info', 'shutdown', { signal });
    running.stop().then(() => process.exit(0));
  });
}
