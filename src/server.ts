import { loadConfig } from './config.js';
import { createAddonServer } from './http.js';

const config = await loadConfig();
const { server, addon } = createAddonServer(config);
server.listen(config.port, config.bindHost, () => {
  console.log(JSON.stringify({ service: 'embedded-pt', status: 'listening', address: config.bindHost, port: config.port, privateInstallationUrl: 'config.local.json; not logged' }));
});
for (const event of ['SIGINT', 'SIGTERM'] as const) process.on(event, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
