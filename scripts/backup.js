'use strict';
/*
 * Backup / restore for world.json. Zero-dependency.
 *
 *   node scripts/backup.js backup [keepN]   timestamped copy into backups/
 *   node scripts/backup.js list             list backups
 *   node scripts/backup.js restore <file>   restore (STOP THE SERVER FIRST)
 *
 * World file resolution matches server.js:
 *   WORLD_FILE > DATA_FILE > DATA_DIR/world.json > ./data/world.json
 * Backup dir: BACKUP_DIR env or data/backups (same place the server's
 * automatic hourly/daily rotation writes; list shows those too).
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const WORLD_FILE = process.env.WORLD_FILE || process.env.DATA_FILE ||
  (process.env.DATA_DIR ? path.join(process.env.DATA_DIR, 'world.json')
                        : path.join(ROOT, 'data', 'world.json'));
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(path.dirname(WORLD_FILE), 'backups');

function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
         p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}
function listBackups() {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR)
    .filter(f => /^world-(\d{8}-\d{6}|(hourly|daily)-\d{8}-\d{6}-t\d+)\.json$/.test(f)).sort();
}
function validateWorld(file) {
  const w = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!w || typeof w !== 'object' || typeof w.tick !== 'number' || !w.agents || !w.chunks)
    throw new Error(file + ' does not look like a world.json');
  return w;
}

const cmd = process.argv[2] || 'backup';
try {
  if (cmd === 'backup') {
    const w = validateWorld(WORLD_FILE);
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const dest = path.join(BACKUP_DIR, 'world-' + stamp() + '.json');
    fs.copyFileSync(WORLD_FILE, dest);
    console.log('backed up tick=' + w.tick + ' agents=' + Object.keys(w.agents).length + ' -> ' + dest);
    const keep = parseInt(process.argv[3] || '14', 10);
    const all = listBackups();
    for (const old of all.slice(0, Math.max(0, all.length - keep))) {
      fs.unlinkSync(path.join(BACKUP_DIR, old));
      console.log('pruned old backup ' + old);
    }
  } else if (cmd === 'list') {
    const all = listBackups();
    if (!all.length) console.log('no backups in ' + BACKUP_DIR);
    for (const f of all) {
      const st = fs.statSync(path.join(BACKUP_DIR, f));
      console.log(f + '  ' + st.size + ' bytes  ' + st.mtime.toISOString());
    }
  } else if (cmd === 'restore') {
    const src = process.argv[3];
    if (!src) throw new Error('usage: node scripts/backup.js restore <backup-file>');
    const w = validateWorld(src);
    console.log('WARNING: stop the server before restoring, or it will overwrite this on next save.');
    if (fs.existsSync(WORLD_FILE)) {
      fs.mkdirSync(BACKUP_DIR, { recursive: true });
      const safety = path.join(BACKUP_DIR, 'world-' + stamp() + '-pre-restore.json');
      fs.copyFileSync(WORLD_FILE, safety);
      console.log('current world saved to ' + safety);
    }
    fs.mkdirSync(path.dirname(WORLD_FILE), { recursive: true });
    const tmp = WORLD_FILE + '.tmp';
    fs.copyFileSync(src, tmp);
    fs.renameSync(tmp, WORLD_FILE);
    console.log('restored tick=' + w.tick + ' agents=' + Object.keys(w.agents).length + ' -> ' + WORLD_FILE);
  } else {
    throw new Error('unknown command: ' + cmd + ' (backup|list|restore)');
  }
} catch (e) {
  console.error('backup.js: ' + e.message);
  process.exit(1);
}
