// Removes the Office Shuttle Windows service. Your data (shuttle.db) is NOT touched.
// Run it in a Command Prompt opened as Administrator:   npm run service:uninstall
const path = require('path');
if (process.platform !== 'win32') { console.log('Windows services only work on Windows.'); process.exit(0); }
const { Service } = require('node-windows');

const svc = new Service({ name: 'Office Shuttle', script: path.join(__dirname, 'server.js') });
svc.on('uninstall', () => console.log('The Office Shuttle service was stopped and removed. Your data was not touched.'));
svc.on('alreadyuninstalled', () => console.log('The Office Shuttle service is not installed.'));
svc.on('error', e => console.error('Could not remove the service. Is this Command Prompt opened as Administrator?\n', e && e.message ? e.message : e));
svc.uninstall();
