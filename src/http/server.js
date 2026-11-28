import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { AppError, badRequest, notFound } from '../domain/errors.js';

const JSON_LIMIT = 1024 * 1024;

function send(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload ?? null);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

async function readJson(req) {
  const contentType = req.headers['content-type'] ?? '';
  if (!contentType.includes('application/json')) throw badRequest('请求必须使用 application/json');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > JSON_LIMIT) throw new AppError(413, 'payload_too_large', '请求体过大');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object');
    return parsed;
  } catch {
    throw badRequest('请求体必须是 JSON 对象');
  }
}

function queryOptions(url) {
  const asOf = url.searchParams.get('asOf');
  return asOf ? { asOf } : {};
}

const ROUTES = [
  ['GET', /^\/health$/, async () => ({ ok: true })],

  // 动物与监护总览
  ['GET', /^\/animals$/, async ({ service, url }) => service.listAnimals(queryOptions(url))],
  ['GET', /^\/animals\/([^/]+)$/, async ({ service, params, url }) => service.getAnimal(params[0], queryOptions(url))],
  ['GET', /^\/animals\/([^/]+)\/responsibility$/, async ({ service, params, url }) => service.responsibilityAt(params[0], queryOptions(url))],
  ['GET', /^\/animals\/([^/]+)\/evidence$/, async ({ service, params, url }) => service.evidenceTrail(params[0], queryOptions(url))],
  ['GET', /^\/animals\/([^/]+)\/reminder$/, async ({ service, params, url }) => service.reminder(params[0], queryOptions(url))],
  ['POST', /^\/animals\/([^/]+)\/reviews$/, async ({ service, params, body, options }) => {
    service.resolveReview({ ...body, animal: params[0] }, options);
    return service.getAnimal(params[0], options);
  }, 201],
  ['GET', /^\/reminders$/, async ({ service, url }) => service.reminders(queryOptions(url))],
  ['GET', /^\/zones\/([^/]+)\/duty$/, async ({ service, params, url }) => service.dutyForZone(params[0], queryOptions(url))],

  // 放归、重捕、换绑
  ['POST', /^\/releases$/, async ({ service, body, options }) => service.registerRelease(body, options), 201],
  ['POST', /^\/recaptures$/, async ({ service, body, options }) => service.registerRecapture(body, options), 201],
  ['POST', /^\/bindings$/, async ({ service, body, options }) => service.changeBinding(body, options), 201],

  // 设备信号
  ['POST', /^\/signals$/, async ({ service, body, options }) => service.ingestSignal(body, options), 201],
  ['GET', /^\/samples$/, async ({ service, url }) => service.listSamples(queryOptions(url))],
  ['GET', /^\/samples\/([^/]+)$/, async ({ service, params, url }) => service.explainSample(params[0], queryOptions(url))],
  ['GET', /^\/signals\/([^/]+)$/, async ({ service, params, url }) => service.explainSignal(params[0], queryOptions(url))],
  ['POST', /^\/signal-revocations$/, async ({ service, body, options }) => service.revokeSignal(body, options), 201],

  // 观察
  ['GET', /^\/sightings$/, async ({ service, url }) => service.listSightings(queryOptions(url))],
  ['POST', /^\/sightings$/, async ({ service, body, options }) => service.recordSighting(body, options), 201],
  ['GET', /^\/sightings\/pending$/, async ({ service, url }) => service.listPendingSightings(queryOptions(url))],
  ['POST', /^\/sightings\/([^/]+)\/confirm$/, async ({ service, params, body, options }) => service.confirmSighting(params[0], body, options), 201],

  // 交接与支援
  ['GET', /^\/handovers$/, async ({ service, url }) => service.handoverLedger(Object.fromEntries(url.searchParams))],
  ['POST', /^\/handovers$/, async ({ service, body, options }) => service.requestHandover(body, options), 201],
  ['POST', /^\/handovers\/([^/]+)\/accept$/, async ({ service, params, body, options }) => service.acceptHandover(params[0], body, options)],
  ['POST', /^\/handovers\/([^/]+)\/void$/, async ({ service, params, body, options }) => service.voidHandover(params[0], body, options)],
  ['POST', /^\/support-requests$/, async ({ service, body, options }) => service.requestSupport(body, options), 201],

  // 巡护工单
  ['GET', /^\/patrol-tasks$/, async ({ service, url }) => service.patrolQueue(Object.fromEntries(url.searchParams))],
  ['POST', /^\/patrol-tasks$/, async ({ service, body, options }) => service.createPatrolTask(body, options), 201],
  ['POST', /^\/patrol-tasks\/([^/]+)\/dispatch$/, async ({ service, params, body, options }) => service.dispatchPatrolTask(params[0], body, options)],
  ['POST', /^\/patrol-tasks\/([^/]+)\/claim$/, async ({ service, params, body, options }) => service.claimPatrolTask(params[0], body, options)],
  ['POST', /^\/patrol-tasks\/([^/]+)\/complete$/, async ({ service, params, body, options }) => service.completePatrolTask(params[0], body, options)],
  ['POST', /^\/patrol-tasks\/([^/]+)\/decide$/, async ({ service, params, body, options }) => {
    if (!body.decision) throw badRequest('decision 必须是 return 或 complete_by_original');
    return service.decidePatrolTask(params[0], body.decision, body, options);
  }],
  ['GET', /^\/patrol-notes$/, async ({ service, url }) => service.listPatrolNotes(Object.fromEntries(url.searchParams))],

  // 管理查询
  ['GET', /^\/reports\/daily$/, async ({ service, url }) => service.dailyReport(Object.fromEntries(url.searchParams))],
  ['GET', /^\/audit$/, async ({ service, url }) => service.auditLog(Object.fromEntries(url.searchParams))],

  // 公众窗口（严格裁剪）
  ['GET', /^\/public\/observations$/, async ({ service, url }) => service.publicObservations(queryOptions(url))]
];

export function createApp(service) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const method = req.method ?? 'GET';
      const route = ROUTES.find(([routeMethod, pattern]) => routeMethod === method && pattern.test(url.pathname));
      if (!route) throw notFound(`接口 ${method} ${url.pathname}`);
      const match = url.pathname.match(route[1]);
      const body = method === 'GET' || method === 'HEAD' ? {} : await readJson(req);
      const options = queryOptions(url);
      const result = await route[2]({ service, params: match.slice(1).map(decodeURIComponent), body, url, options });
      send(res, route[3] ?? 200, result);
    } catch (error) {
      if (error instanceof AppError) {
        send(res, error.status, { error: { code: error.code, message: error.message, details: error.details ?? null } });
      } else if (error?.code === 'not_found') {
        send(res, 404, { error: { code: 'not_found', message: error.message } });
      } else if (error?.status) {
        send(res, error.status, { error: { code: error.code ?? 'error', message: error.message } });
      } else {
        send(res, 500, { error: { code: 'internal_error', message: '服务器内部错误' } });
      }
    }
  });
}

export async function loadData(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function startServer({ dataPath, port = 0, host = '127.0.0.1' } = {}, MonitoringServiceClass) {
  const data = dataPath ? await loadData(dataPath) : {};
  const service = new MonitoringServiceClass(data);
  const server = createApp(service);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return { server, service, port: server.address().port };
}
