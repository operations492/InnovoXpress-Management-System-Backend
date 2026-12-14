import app from './app.js';
import { env } from './config/env.js';
import { startAlertChecker } from './modules/alerts/alerts.checker.js';

const server = app.listen(env.PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`🚚 Innovo TMS API listening on http://localhost:${env.PORT} (${env.NODE_ENV})`);
});

// Operator alerts: a 30 s sweep in this process. Started here rather than in
// app.ts so importing the app (every test does) never starts a timer.
const stopAlerts = env.ALERTS_ENABLED === 'true' ? startAlertChecker() : () => {};

process.on('SIGTERM', () => {
  stopAlerts();
  server.close();
});
process.on('SIGINT', () => {
  stopAlerts();
  server.close();
});
