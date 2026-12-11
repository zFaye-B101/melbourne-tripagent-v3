# Melbourne TripAgent V3

墨尔本出游规划 Agent。把用户的要求、时刻表查询和行程修改拆开：先理解要查什么，查询并展示路线，让用户选择候选、查看变化，再确认是否保存。它还可以区分一次性预算和长期偏好，并在用户确认后把长期偏好保存在当前浏览器。

## 怎么试

项目需要 Node.js 24 或更新版本。

```sh
npm ci
npm test
npm run build
npm run preview
```

打开 [访客体验](http://127.0.0.1:47863/?guest=1)。本地预览默认使用规则和回放样本，不需要账号、密钥或联网查路。

1. 使用默认示例，输入「保留 Frankston，查上午 9 点出发」。线上演示查时刻表；本地预览使用既有记录。
2. 选择候选路线，查看去程前后的差异。确认后行程才会增加一个版本，第二天安排保留。
3. 在已保存行程中点击「撤销上次修改」，也可以在对话里输入同一句话。恢复的行程会保存为一个新版本，每份行程可撤销最近一次修改。
4. 输入「以后独自周末出游，每份主菜最多 30 澳元」。确认后，再问「只换第二天的午餐，ACMI 展览不动」。
5. 在「发现活动」查询出游日期。选择 ACMI 展出，查看时间、接驳和门票后确认。当前行程包含这一天时，可以加入原行程。其他日期可以从联邦广场步行前往 ACMI，并保存为当天的新行程。

默认示例为 **2026 年 12 月 19–20 日（墨尔本时间）**；午餐、展览和部分已查过的步行路线使用有限样本。生产配置查询真实的公交、电车及火车时刻表，覆盖项目已支持的起终点；超出服务日期或没有可核实路线时会提示。它不提供实时菜单、任意城市规划、回程规划或跨设备同步。访客模式刷新即清除；普通模式使用当前浏览器的本地存储。

## 云端配置

### 定时更新活动

Cloudflare 每天 16:00 UTC 读取 ACMI 官网活动列表，核实公开展期、免费标注、开放时间及闭馆日期，把结果写入同一个 SQLite-backed Durable Object。首次查询也会初始化目录。浏览器按墨尔本日期查询，活动卡片显示最近核实日期。一次更新失败时可用七天内最后一次成功核实的资料，过期后显示暂无法核实。

加入活动会再次读取目录并核对接驳。确认保存才生成新行程版本，保存后可以撤销。首版覆盖官网能核实的 ACMI 免费到场展出。挑选活动的功能不要求模型。普通本地预览使用同一个目录实现，按需读取 ACMI，云端定时触发器随 Worker 部署启用。

### 路线与发布

`src/cloud/wrangler.public.jsonc` 用 Cloudflare Worker 同时提供网页和接口。部署到自己的账号前，更新 `TRANSITOUS_CONTACT` 为可联系的项目地址并核对 [Transitous 使用规则](https://transitous.org/api/)。在 Workers Free 账号中做小规模非商业演示。要验证部署包，运行：

```sh
npm run build
npm run cf:dry-run
```

核实账号套餐及服务条款后，可以从已公开源码的仓库运行 `npx wrangler deploy --config src/cloud/wrangler.public.jsonc`。线上模型只帮助理解规则未能识别的去程时刻表达；它不提供路线，也不直接保存行程。相应的输入会发给 Workers AI 进行解析；服务不可用时会回到规则或请用户换一种说法。路由由 Transitous 查询，应用无需开发机在线。

项目源码和原创文档使用 [MIT](LICENSE)。样本和外部服务的署名、适用条款见 [DATA-SOURCES.md](DATA-SOURCES.md)。


### Cloudflare 自动部署

现有 Worker 的生产分支设为 `deploy-acmi-discovery`。Cloudflare Builds 在仓库根目录运行 `npm test && npm run build`，测试通过后运行 `npx wrangler deploy --config src/cloud/wrangler.public.jsonc`。
