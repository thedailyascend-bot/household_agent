import { config, missingEnv } from './config.js';
import { startServer } from './server.js';

try {
  const app = await startServer();
  console.log(`${config.agentName} (${config.launchArea}) is running`);
  console.log(`  Simulator: http://localhost:${config.port}/sim`);
  console.log(`  Webhook:   http://localhost:${config.webhookPort}/webhook  (expose with: npm run tunnel)`);
  const later = missingEnv();
  if (later.length) console.log(`  Not set yet (fine for the simulator): ${later.join(', ')}`);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log('Stopping...');
    await app.stop().catch((e) => console.error(e));
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} catch (e: any) {
  console.error(`Could not start: ${e.message}`);
  process.exit(1);
}
