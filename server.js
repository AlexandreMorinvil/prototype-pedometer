// Pedometer Prototype server – zero npm dependencies (Node 22+ built-in node:sqlite).
// Run: node server.js
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, isValidDocument } from './src/server/index.js';

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { server, config, close } = createApp();

  server.listen(config.port, config.host, () => {
    const displayHost = config.host === '0.0.0.0' ? 'localhost' : config.host;
    console.log(`Pedometer Prototype v${config.appVersion} running at http://${displayHost}:${config.port}`);
    console.log(`SQLite database: ${config.dbFile}`);
    console.log(`API Bearer auth: ${config.apiToken ? 'enabled' : 'disabled (set API_TOKEN to enable)'}`);
  });

  const shutdown = () => {
    close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

export { createApp, isValidDocument };
