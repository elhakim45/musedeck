'use strict';
/* Titik masuk MuseDeck Hub (Tahap 2): migrasi → Hub → dengarkan. */
const { config, ensureLocalFallbacks } = require('./config');
const db = require('./db');
const { createServer } = require('./server');

async function main() {
  ensureLocalFallbacks();
  await db.initDb();
  await db.migrate();
  const auth = require('./auth');
  const hub = await auth.getOrCreateHub();
  require('./routes/hub').register();
  require('./routes/slots').register();
  require('./routes/chat').register();
  require('./routes/connectors').register();
  const server = createServer();
  server.listen(config.port, () => {
    console.log('[musedeck-hub] v' + config.version + ' mendengarkan di port ' + config.port);
    console.log('[musedeck-hub] db_mode=' + db.getMode() + ' hub_id=' + hub.id);
    console.log('[musedeck-hub] mesin agen: dry-run-placeholder (BUKAN Muse sungguhan)');
    console.log('[musedeck-hub] GET /health untuk pemeriksaan.');
  });
}

main().catch((e) => {
  console.error('[musedeck-hub] gagal start:', e);
  process.exit(1);
});
