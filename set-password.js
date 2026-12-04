#!/usr/bin/env node
// Reset any account's password straight in the database (for example when the super admin forgets theirs).
// Usage:  npm run set-password -- <username> [new-password] [--force-change]
//   - Leave out the password to be asked for it (typed as ****, safest).
//   - --force-change makes the user pick their own new password at next sign-in.
// Run it in the project folder. It uses the same DB_PATH as the app (default: shuttle.db). Safe to run while the app is running.
const Database = require('better-sqlite3'), bcrypt = require('bcryptjs'), readline = require('readline'), path = require('path');

const args = process.argv.slice(2), force = args.includes('--force-change');
const [username, given] = args.filter(a => !a.startsWith('--'));
if (!username) { console.log('Usage: npm run set-password -- <username> [new-password] [--force-change]'); process.exit(1); }

let db;
try { db = new Database(process.env.DB_PATH || path.join(__dirname, 'shuttle.db'), { fileMustExist: true }); }
catch { console.error('Could not find the database. Run this inside the project folder (where shuttle.db is), and start the app once first.'); process.exit(1); }

const ask = (q, hidden) => new Promise(res => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) rl._writeToOutput = s => process.stdout.write(s.includes(q) ? s : '*');
  rl.question(q, a => { rl.close(); if (hidden) process.stdout.write('\n'); res(a); });
});

(async () => {
  const u = db.prepare('SELECT id, name, username, role FROM users WHERE username = ?').get(username.trim());
  if (!u) {
    console.error(`No user with the username "${username}". Accounts found:`);
    db.prepare('SELECT username, role FROM users ORDER BY role, username LIMIT 30').all().forEach(r => console.error(`  ${r.username} (${r.role})`));
    process.exit(1);
  }
  let pw = given;
  if (!pw) {
    pw = await ask('New password: ', true);
    if (pw !== await ask('Repeat password: ', true)) { console.error('The passwords do not match. Nothing was changed.'); process.exit(1); }
  }
  if (pw.length < 8) { console.error('The password needs at least 8 characters. Nothing was changed.'); process.exit(1); }
  db.prepare('UPDATE users SET password_hash = ?, must_change = ? WHERE id = ?').run(bcrypt.hashSync(pw, 12), force ? 1 : 0, u.id);
  try { db.prepare("UPDATE sessions SET ended_at = ?, ended_reason = 'password' WHERE user_id = ? AND ended_at IS NULL").run(new Date().toISOString(), u.id); } catch {} // sign them out everywhere
  console.log(`Password updated for ${u.name} (${u.username}, ${u.role}).${force ? ' They must set a new password when they next sign in.' : ''}`);
})();
