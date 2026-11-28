import { fileURLToPath } from 'node:url';
import { startServer } from './http/server.js';
import { MonitoringService } from './service.js';

const dataUrl = new URL('../data/records.json', import.meta.url);
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';

const { port: actual } = await startServer(
  { dataPath: fileURLToPath(dataUrl), port, host },
  MonitoringService
);
console.log(`监护服务已启动: http://${host}:${actual}`);
