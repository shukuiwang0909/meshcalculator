# /go/ 追踪跳转 Worker（ISSUE #8）

工厂目录（#10）上线前必须就位。所有外跳工厂链接经 `/go/<key>` 302 跳转，
用于统计点击——这是向工厂证明价值（收费依据）的数据来源。

## 文件

- `go-redirect.js` — Worker 代码。白名单制：只有 `ALLOWLIST` 里的 key 能跳转，其余 404。
- 每个 key 对应 `src/data/factories.json`（#10 数据层）里的一家工厂 `slug`。
- **录入/下架工厂时必须同步这里**：改 `ALLOWLIST` 后重新 `wrangler deploy`，否则详情页"访问官网"按钮 404。
- 数据 schema 和录入 checklist 见 `src/data/README.md`。

## 部署步骤

1. 安装/登录 wrangler（项目已部署在 Cloudflare）：
   ```bash
   npm i -g wrangler
   wrangler login
   ```
2. 部署到 workers.dev（最快验证）：
   ```bash
   cd worker
   wrangler deploy go-redirect.js --name meshcalculator-go --compatibility-date 2026-09-13
   ```
3. 绑定正式路由（二选一）：
   - **子域名**：`wrangler.toml` 加 `routes = [{ pattern = "go.meshcalculator.com/*", zone_name = "meshcalculator.com" }]`，并在 DNS 加 `go` CNAME 记录；
   - **同域路径**：路由 `meshcalculator.com/go/*` 指向本 Worker（Dashboard → Workers → Add route）。
   - 站点统计走同域：再加一条 `meshcalculator.com/api/_site/*` 路由指向同一个 Worker，
     否则 `POST /api/_site/events` 到不了本 Worker（首页的 `page_view` 也就写不进库）。
4. （可选）GA4 服务端 `factory_click` 事件：GA4 后台创建 Measurement Protocol API Secret，然后：
   ```bash
   wrangler secret put GA4_MEASUREMENT_ID   # G-RSYRN427KH
   wrangler secret put GA4_API_SECRET       # 生成的 secret
   ```
   不配置也能正常跳转，只是没有服务端埋点（前端事件仍归 #13 处理）。

## 使用方式

页面里的外跳链接写成：

```html
<a href="https://meshcalculator.com/go/anping-example/">factory website</a>
```

Worker 会自动附加 UTM 参数（`utm_source=meshcalculator.com&utm_medium=factory_click&utm_campaign=directory`），
工厂侧用自己的 GA 就能看到来源。

## 注意

- **永不**把用户提交的原始 URL 直接交给这个 Worker 跳转（开放重定向风险），只加白名单 key。
- 跳转响应带 `X-Robots-Tag: noindex`，不会被 Google 索引。
- 换工厂网址只改 `ALLOWLIST`，不用动页面。

## 站点统计：POST /api/_site/events（表 `shipsite_events`）

站点的测量组件在事件发生的那一刻 POST 到这里，一行一条写进 D1 表
`shipsite_events`（schema 见仓库根的 `migrations/0001_shipsite_events.sql`）。

- 路由：`POST /api/_site/events`，body 为 `{name, path, props, sid}`。成功回 `200`
  JSON：`{"ok":true,"id":"evt_…"}`（id 即落库那一行的 id）；body 不合法回 `400`，
  超过 8KB 回 `413`，请求过密回 `429`，D1 写入失败回 `503`，错误体都是 `{"error":"…"}`；
  从不回 `404`。
- `purchase` / `refund` / `checkout_started` / `checkout_completed` 只由 Worker
  自己的支付代码写（id 前缀 `evs_`）；浏览器发来这四个名字一律 `400`，不落库。
- 数据库：用本 Worker 已经绑定的那个 D1（`env.DB`，或唯一的 D1 类型绑定，代码按
  名字自动找），不另建库。若还没有绑定：

  ```bash
  wrangler d1 create meshcalculator-events   # 记下返回的 database_id
  ```

  然后在 wrangler.toml（与 `migrations/` 同级）里加：

  ```toml
  [[d1_databases]]
  binding = "DB"
  database_name = "meshcalculator-events"
  database_id = "<上一步返回的 database_id>"
  ```

- 迁移（预发和正式都要跑，只新增、不改已应用的迁移）：

  ```bash
  wrangler d1 migrations apply meshcalculator-events --remote            # 正式
  wrangler d1 migrations apply meshcalculator-events --remote --preview  # 预发
  ```

- 写入按访客限速（QA 的 `x-shipsite-qa-visit` 头算一个访客），`occurred_at`
  有索引，超过 90 天的行会被顺手清掉；`/go/<key>` 跳转行为不变。
