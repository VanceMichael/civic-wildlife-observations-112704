# 放归候鸟监护的追踪器交接与观察责任

一套仅依赖 Node.js 标准库的监护服务：接收厂商转发的设备采样，按采样时刻解析环志归属，管理巡护观察、辖区责任、交接与巡护提醒，并为救护人员、巡护值班组、负责人和公众分别提供接口。

`data/records.json` 是用于业务联调的虚构资料，字段与规则见[资料协议](docs/资料协议.md)。运行环境 Node.js 22.23.4。

## 运行

```bash
npm test          # 全部单元 / 接口测试
npm start         # 载入 data/records.json，监听 127.0.0.1:3000
PORT=8080 HOST=0.0.0.0 npm start
```

服务状态保存在内存中；重启后回到 `data/records.json` 的初始资料。所有查询都可以加 `?asOf=<UTC ISO 时间>` 回看某个业务时刻；写入接口也可在请求体放 `asOf`，用于联调补录与迟到校正。

## 判定规则

### 1. 采样归属

- 同一 `sample` 只认 `rev` 最大的版本；更高 `rev` 到达后旧版永久作废，不会回退。
- 同 `sample`、同 `rev` 却出现内容不同的两份传输时，状态为 `ambiguous_revision`，不给出确定归属。
- 归属只按**采样时刻** `at` 落在哪段设备绑定判断，绝不用 `receivedAt` 猜。落在区间外、落在两段绑定内或绑定指向未登记动物时，都会在 `reasons` 中说明为什么不能归属。
- 晚到的旧记录按自己的采样时刻归属到当季的鸟；已经换绑/复用的设备不会被旧记录占用。
- 厂商撤销（`POST /signal-revocations`）可以指向 `signal`、`sample`、`tracker` 或采样时间范围。撤销后不回退到更旧版本；`revokedAt` 之前的查询仍能看到当时有效的版本。
- 未写明 `receivedAt` 的联调资料把采样时刻视为已知时刻；仅用于判断“当时是否已收到”，不参与归属。

### 2. 观察身份

- `ring`（读出环志）可直接归属；未登记环志保留为待核线索。
- `species`（仅识别同种）不能归属个体，只能待核；救护人员通过 `POST /sightings/:id/confirm` 确认是同一只鸟后，才成为可补强位置或状态的直接观察。
- `not-seen`（未见）不构成位置或状态证据。
- 确认发生的时刻晚于查询时刻时，历史查询仍显示为待核。

### 3. 辖区冲突与裁定

- 同一只鸟最近 15 分钟内，若**设备信号**与**已确认个体的直接实见**分属没有共同负责组的辖区，当前状态为 `disputed`，返回 `group: null`，不给出确定去向。巡护端看到的是待裁定，不是结论。
- RG 这类同时属于两个组范围的网格、以及同属一组的相邻网格，不算冲突。
- 救护人员可用 `POST /animals/:id/reviews` 记录裁定（`zoneCode`、`responsibleGroup`），裁定发生在冲突证据之后才生效。

### 4. 责任、交接与支援

- 责任具有粘性：一旦某组建立了观察责任，位置证据变化本身不会自动把责任转给新网格的组。
- 交接请求（`POST /handovers`）只是请求；**旧组持续负责，直到新组明确接手**。新组通过 `POST /handovers/:id/accept` 才完成责任转移。
- 负责组只能有一个。同鸟的多个争接请求中，第一个被接受的请求生效，其余自动失效；接受前发现已有其他组接手会返回 409。
- 没有可信当前区域时不能发起辖区交接，但可以 `POST /support-requests` 请求相邻区支援；支援响应明确标注 `doesNotTransferResponsibility: true`，不构成对外责任。
- 尚未接手的交接依据被撤销时，请求自动撤回（`voided`），原组继续观察。
- 已接手的交接保留历史。迟到校正若动摇依据，只设置 `reconfirmation.required`，要求重新确认当前去向，不会把已经派出的历史任务改成从未发生。
- 交接接手时，原组在途工单标记为 `returned` 并写明接手组；可由 `POST /patrol-tasks/:id/decide` 明确改由原组完成，避免两组都以为对方在做。已完成工单不受影响。

### 5. 巡护提醒

`kind` 与 `actions` 由三项共同决定：最近可信信号的新鲜度、放归后阶段对应策略门槛、最后一次确认个体的直接观察。

- `device_check`：设备长期静默或从未有可信信号，先检查设备；
- `field_observation`：设备新鲜但久无直接观察，安排现场观察；
- `recapture_confirmed`：已有明确重捕，不得推断死亡或失踪；
- 任何情况下 `presumedDead` / `presumedMissing` 都为 `false`，设备静默不会自动定罪。

### 6. 工单与公开窗口

- `patrolNotes` 的领用只表示人员接下现场工作，**不转移辖区责任**；辖区转移只由已接受的交接产生。
- 下一季新登记放归与换绑后，新工单照常进入 `/patrol-tasks` 队列，值班组可在线领取。
- `/public/observations` 只返回观察阶段、阶段与时间等，不含网格位置、设备编号、采样编号、环志或内部标识。

## HTTP 接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/health` | 健康检查 |
| GET | `/animals`、`/animals/:id` | 动物列表 / 个体总览（当前证据、责任、提醒、证据链） |
| GET | `/animals/:id/responsibility` | 某时刻承担观察的组及原因 |
| GET | `/animals/:id/evidence` | 影响监护结论的证据与排除原因 |
| GET | `/animals/:id/reminder`、`/reminders` | 巡护提醒 |
| POST | `/animals/:id/reviews` | 救护人员裁定辖区冲突 |
| POST | `/releases`、`/recaptures`、`/bindings` | 放归、重捕、设备换绑 |
| POST | `/signals` | 接收设备采样（含校正版本） |
| GET | `/samples`、`/samples/:sample` | 采样解析与归属解释 |
| GET | `/signals/:id` | 单条传输记录能否作为证据 |
| POST | `/signal-revocations` | 厂商撤销错误数据 |
| GET/POST | `/sightings`、`/sightings/pending`、`/sightings/:id/confirm` | 巡护观察、待核、身份确认 |
| GET/POST | `/handovers`、`/handovers/:id/accept`、`/handovers/:id/void` | 交接台账、接手、撤回 |
| POST | `/support-requests` | 请求相邻区支援观察 |
| GET/POST | `/patrol-tasks`、`/patrol-tasks/:id/{dispatch,claim,complete,decide}` | 巡护工单 |
| GET | `/patrol-notes` | 巡护站派发与领用记录 |
| GET | `/reports/daily?date=YYYY-MM-DD` | 当日承担组、交接动作与提醒 |
| GET | `/audit?animal=&type=` | 审计事件 |
| GET | `/public/observations` | 公众窗口（已裁剪） |
| GET | `/zones/:id/duty` | 保护区负责范围与当班时段 |

错误统一返回 `{ "error": { "code", "message", "details" } }`，状态码 400（参数）、404（不存在）、409（状态冲突）、422（业务上不能执行）。

## 目录

```
src/
  index.js            服务入口
  service.js          业务服务：写入编排、重算、管理查询
  domain/
    signals.js        采样版本、撤销、绑定归属
    observations.js   观察分类与身份确认
    monitoring.js     证据、责任、交接、提醒
    patrols.js        巡护工单状态机
    zones.js          辖区范围、支援关系、当班时段
    data.js           资料集合、时钟、审计事件
    errors.js         统一错误
    time.js           时间校验
  http/server.js      路由与 JSON 处理
test/
  records.test.mjs    联调资料完整性
  service.test.mjs    业务规则
  http.test.mjs       接口集成
```
