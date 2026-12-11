import { startServer } from './lib/server.js';

startServer().catch(e => { console.error(e.message); process.exit(1); });
