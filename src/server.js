import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool, prepareDatabase } from './db.js';

try {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  await prepareDatabase(pool);
  const { app, prepare } = createApp({ config, pool });
  await prepare();

  const server = app.listen(config.port, (err) => {
    if (err) throw err;
    console.log(`Listening on port ${config.port}. Photos are stored in ${config.photoDir}`);
  });
  process.on('SIGTERM', () => {
    server.close(() => pool.end().then(() => process.exit(0)));
    setTimeout(() => process.exit(0), 8000).unref();
  });
} catch (err) {
  console.error(err.message || err);
  process.exit(1);
}
