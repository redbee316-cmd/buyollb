import 'dotenv/config';
import { ensureDirs, getDb, saveDb } from './store.ts';
import { applyAdditiveMigrations } from './migrations.ts';

function runMigrations() {
  ensureDirs();
  const db = getDb();
  const { appliedNow } = applyAdditiveMigrations(db);
  if (appliedNow.length > 0) {
    saveDb();
    console.log(`[migrate] Applied additive migrations: ${appliedNow.join(', ')}`);
  } else {
    console.log('[migrate] Database already up to date (additive migrations verified).');
  }
}

runMigrations();
