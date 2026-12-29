import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool, prepareDatabase } from './db.js';

try {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  await prepareDatabase(pool);
  const { app, prepare, processVideos, settleSales } = createApp({ config, pool });
  await prepare();

  // Catches sales whose buyer closed the browser before coming back to the site.
  const checkSales = () => settleSales().catch((err) => console.error('Checking sales failed:', err.message));
  checkSales();
  setInterval(checkSales, 2 * 60 * 1000).unref();

  processVideos(); // finishes any video a restart interrupted

  const server = app.listen(config.port, (err) => {
    if (err) throw err;
    console.log(`Listening on port ${config.port}. Photos are stored in ${config.photoDir}, videos in ${config.videoDir}`);
  });
  server.requestTimeout = 15 * 60 * 1000; // a large video on a slow connection takes a while
  process.on('SIGTERM', () => {
    server.close(() => pool.end().then(() => process.exit(0)));
    setTimeout(() => process.exit(0), 8000).unref();
  });
} catch (err) {
  console.error(err.message || err);
  process.exit(1);
}
