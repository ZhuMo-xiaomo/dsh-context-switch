# 1.2.3 的改动说明

这些改动先在隔离副本里做、验过 97 条测试，再合并回本仓库。
基线：1.2.2；合并后版本：1.2.3。

## 1. 端点准入（CSRF 闸）

问题：插件的 6 个 exact 路由走 `webServer.register`，不经过 DSH `/api` 的 token 围栏
（实测核心端点不带 token 回 401，插件端点回 200）。浏览器里任意网页可以对本机端口发
`text/plain` 的简单 POST，切上下文，或带 `persist: true` 改写 profile 的
`cordis.patch.yml`。

改法：`/api/switch` 与 `/api/budget` 两个**写**端点先过 `mutatingRequestOk()`：

- `Origin` 必须与 `Host` 同源（跨站 POST 一定带 Origin，伪造不了）；`Origin: null` 拒绝
- `Content-Type` 必须是 `application/json`（非简单请求，跨站要预检，而本插件不回 CORS 头）

不带 `Origin` 的本机进程（curl 等）仍放行——同一用户权限，挡不住也不假装挡得住。
新增 `tests/auth.test.mjs` 11 条锁这条。

## 2. 独立 home 不再读真实 `~/.dsh`

问题：`readLastSessionTail` 把 sessions 根写死成 `homedir()/.dsh`，
`index.js` 也不传 `dshHome`。镜像 / 便携 / 多 home 环境下会跨 home 读真实历史。

改法：新增配置项 `dshHome`，优先级 `配置 > $DSH_HOME > ~/.dsh`；
`now-card.mjs` 的默认值也认 `$DSH_HOME`；`/api/now` 与 prompt 里的尾巴都显式传。
新增 `tests/dsh-home.test.mjs` 3 条。

## 3. `clamped` 不再误报

问题：`clamped: next !== Number(args.maxChars)`，请求没带 `maxChars` 时
`Number(undefined)` 是 `NaN`，恒为 true，面板把「没改」显示成「被钳了」。

改法：只有真的给了合法数字才比较。

## 4. 切换计数只在成功后 +1

问题：`switchCount += 1` 与写盘在 persist 之前，持久化失败回滚了 `active`，
计数却已经 +1 且落盘。

改法：计数移到 persist 成功之后。

## 5. 轮询不再每 5 秒拉一次 tail

问题：`ui.js` 每 5 秒无条件拉 `/api/state` + `/api/now`；后者在宿主主线程上做
同步 `readSync` + zstd 解压。每个开着的标签页都在白跑。

改法：`/api/now` 只在面板打开时拉；轮询间隔 5s → 12s，只拉 `/api/state`。

## 6. 诊断与清理

- `workspaceCwd` 留空时启动打一行 info：尾读按进程 cwd 找会话，通常不是会话工作区
- `parseNow` 里 todo 分支三层重复逻辑收敛成两行（行为不变，原有 16 条测试守着）
- 删掉重复粘贴的注释段

## 没改的

- 不改 `persistActive` / `persistConfigValue` 的文件重写逻辑（要动就得上真正的 YAML 库，
  风险大于收益）
- 不迁移到 Client Module 体系（那是重写，不是修）
- 不动 `applyToActiveSession` 的反向命名（改名等于翻语义，得进大版本）
