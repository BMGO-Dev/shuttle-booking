// Installs the app as a Windows service: it starts with Windows, runs in the background and restarts itself if it stops.
// Run it in a Command Prompt opened as Administrator:   npm run service:install
// Settings are read from the environment of that window, so set them first (see README), for example:
//   set PUBLIC_URL=http://192.168.1.25:3000   set JWT_SECRET=a-long-random-text   set NODE_ENV=production
const path = require('path');
if (process.platform !== 'win32') { console.log('Windows services only work on Windows. On Linux, use systemd (see README).'); process.exit(0); }
const { Service } = require('node-windows');

const keep = ['NODE_ENV', 'JWT_SECRET', 'PUBLIC_URL', 'PORT', 'DB_PATH', 'ADMIN_USERNAME', 'ADMIN_PASSWORD', 'FORCE_HTTPS', 'OFFICE_NAME'];
const env = keep.filter(k => process.env[k]).map(k => ({ name: k, value: process.env[k] }));
if (!process.env.DB_PATH) env.push({ name: 'DB_PATH', value: path.join(__dirname, 'shuttle.db') });

const svc = new Service({
  name: 'Office Shuttle', description: 'Office shuttle booking system', script: path.join(__dirname, 'server.js'),
  workingDirectory: __dirname, env, wait: 2, grow: 0.5, maxRestarts: 10,
});
svc.on('install', () => { console.log('Service installed. Starting it...'); svc.start(); });
svc.on('start', () => console.log(`Service started. Open http://localhost:${process.env.PORT || 3000}\nIt now starts automatically with Windows. To remove it: npm run service:uninstall`));
svc.on('alreadyinstalled', () => console.log('The Office Shuttle service is already installed. To change its settings run "npm run service:uninstall", then install again.'));
svc.on('error', e => console.error('Could not install the service. Is this Command Prompt opened as Administrator?\n', e && e.message ? e.message : e));
svc.install();
