# dsh-context-switch

**换模型、开新会话，进度不丢。**

DSH 换个模型，或者第二天接着聊，AI 就得从头解释一遍「我刚才在做什么」——它不记得。
这个插件把 **正在做 / 没做完 / 做完了 / 上次聊到哪** 做成一张卡，跟着上下文走。
切过去，模型自己就知道接着干什么。

人格不变，只是记得。

> **English:** Keeps a progress card (doing / todo / done / last session tail) in the system prompt, so a new model or session continues where the last one stopped. Persona untouched.

---

## 安装

```powershell
dsh plugin add dsh-context-switch
```

> 还没发 npm？用 GitHub 直装：`dsh plugin add github:ZhuMo-xiaomo/dsh-context-switch`

在 profile 的 `cordis.patch.yml` 里挂上（`contextDir` 必填；想让「固定当前」能保存，才填 `profilePatch`）：

```yaml
- id: dsh-context-switch
  name: dsh-context-switch
  config:
    contextDir: 'C:\Users\you\.dsh\contexts'
    active: work
    profilePatch: 'C:\Users\you\.dsh\profiles\<profile>\cordis.patch.yml'
  disabled: false
```

重启 DSH，输入框下面那排会多一个带小绿点的按钮。

## 它解决什么

不是「换说话风格」，是**保持连续性**。

```text
你：改一下那个插件的错误处理
AI：（改了）好了
你：（换了模型 / 关掉重开）
AI：你好，有什么可以帮你？
你：……我刚才在改插件啊
```

有了这个插件：

```text
你：（换了模型 / 开新会话）
AI：（看到进度卡）接着改 dsh-context-switch 的错误处理？
```

**就这一下。** 不多不少。

## 它管什么、不管什么

| 管 | 不管 |
|---|---|
| NOW.md —— 我在干什么 | **人格（SOUL）** —— 一个字都不碰 |
| TODO.md —— 手头悬着的活 | 会话历史本身 |
| index.md —— 目录 | 别的插件的记忆 |
| RULES.md —— 这套上下文里的硬规矩 | |
| **进度卡** —— 正在做 / 未做完 / 已做完 / 上次聊到哪 | |

> **人格不动是设计红线，不是配置项。** 换场合不该换来换去换了个人。

## 怎么用

**一个按钮，没有别的入口。**

按钮住在输入框下面那一排：`+` 的右边，跟「工作区内修改」「记忆开」当邻居。28×28、右下角一个小绿点（绿 = 有上下文在注入，灰 = 关着）。

点开是这样：

```text
上下文                          2 套
  demo
  work                     ← 当前
─────────────────────────────────
  关闭注入
  💾 固定当前（写回配置）
─────────────────────────────────
↻ 已换 9 轮
📁 文件在 C:\Users\you\.dsh\contexts
─────────────────────────────────
记忆卡[连续会话记忆不断片]
正在做
  给插件加进度卡
未做完                       2
  ☐ 深色模式再看一遍
  ☐ 尾巴条数调优
已做完                       1
  ☑ 四层上下文切换
上个会话的尾巴
  11-26 22:30 · 6 条
  你  帮我把那个错误处理改一下
  我  改好了，三处都换成 try/catch 了
```

点名字切过去、点「固定当前」写回配置、点「关闭注入」清空。

面板底部那两行是自査：**换了几轮**（记在 `<contextDir>/.switch-count.json`，重启不丢；只在你真的换了套时 +1）和**这套从哪个目录读**。

> 早先有过 AI 工具（`context_switch`）和 `/context` 斜杠命令，2026-11-26 全砍了。
> 理由：切上下文是「人想切」，不是「模型想切」。

## 配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `contextDir` | `~/.dsh/contexts` | 上下文根目录；每个子目录是一套 |
| `active` | `''` | 当前激活的名字；空 = 不注入。**⚠️ 只是初值**——自动挡开着时，启动第一拍就被时段覆盖，见下 |
| `lockActive` | `false` | **跨重启锁**：`true` → 启动就把 `active` 锁死、自动挡闭嘴。面板「固定当前」会自动写它 |
| `order` | `-300` | 注入顺序（数字越小越靠前） |
| `maxChars` | `6000` | 四层合计上限；超了从 RULES 往外砍 |
| `applyToActiveSession` | `true` | 只对激活中的会话生效 |
| `profilePatch` | `''` | 「固定当前」写回的 yml 路径；不给则只能切、不能存 |
| `injectNowCard` | `true` | 往 prompt 里塞进度卡摘要 |
| `nowCardMaxChars` | `1200` | 上面那段摘要的字符上限 |
| `injectTailInFreshSession` | `true` | **新会话第一轮注入「上次会话的结尾」** |
| `tailMessages` | `6` | 面板里列几条尾巴；设 0 关掉 |
| `sessionTailMaxBytes` | `262144` | 尾读会话文件的字节上限 |
| `workspaceCwd` | `''` | 工作目录，用来找会话历史；空 = `process.cwd()` |
| `autoSwitch` | `false` | 打开自动挡（见下） |
| `autoSwitchIntervalMs` | `60000` | 多久检查一次，最小 5000 |

## 自动挡：到点自己换

给每套上下文目录放一个 `WHEN.md`，声明它什么时候该上场：

```markdown
# WHEN — 什么时候用我

## 时段
22:00-06:00
```

| 想表达 | 怎么写 |
|---|---|
| 一条 | `22:00-06:00` |
| 多条 | `22:00-06:00, 12:00-13:00`（逗号或换行都行）|
| 跨午夜 | `22:00-06:00` = 22 点到次日 6 点 |
| 全天 | `00:00-24:00` |

优先级：`config（启动读的）` → `auto（时间表切的）` → `manual（你点的）`。

**面板上亲手点过 = `manual`，自动挡立刻闭嘴**，直到你点「恢复自动」——不然刚切过去、下一分钟又被切回来，这种插件没人用得下去。

⚠️ **`config` 这层只是「初值」，不是锁**：启动时 `active` 读进来，`autoTick()` 第一拍就按时间表把它覆盖掉。想让它**跨重启**真正固定住，有两条路：

1. 配置里写 `lockActive: true`（`active` 配什么就锁什么，包括锁空 = 永远不注入）
2. 用面板的「固定当前」——它会把 `active` 和 `lockActive: true` 一起写回；点「恢复自动」再把 `lockActive` 清掉

只配 `active` 不配 `lockActive`，行为跟以前完全一样，重启后照样交给时间表。

**没命中任何时段 = 不动。** 只给夜间那套写了时段，白天就该留在原地。

## 进度卡怎么写

切换本身没有价值——**切过去还记得之前干嘛，才有价值**。所以 `NOW.md` 值得好好写：

```markdown
# NOW — 当前进度

## 正在做
给插件加进度卡。

## 未做完
- [ ] 深色模式再看一遍

## 已做完
- [x] 四层上下文切换

## 黑板
随便写点提醒。
```

**只认四个二级标题**，别名也认（`进行中` / `待办` / `已完成` / `board`）。

容错是设计重点：没写的分区不显示；不认识的标题原样保留、**不丢内容**；**完全没标记**就整篇当「正在做」；空文件则进度卡不出现，切换照常。

新会话的**第一轮**，插件还会从本工作区上一次会话的尾部捞最后一进一出，压缩成两行塞进去：

```text
## 当前进度（上下文：work）

**正在做**
给插件加进度卡。

**未做完**（1）
- 深色模式再看一遍

**上次会话的结尾**（11-26 22:30）
- 你：帮我把那个错误处理改一下
- 我：改好了，三处都换成 try/catch 了
```

**只在第一轮注入一次**——之后自动停止，不会每轮重复塞。

## 上下文目录长什么样

```text
~/.dsh/contexts/
├── demo/
│   ├── NOW.md      # 进度卡（正在做 / 未做完 / 已做完 / 黑板）
│   ├── TODO.md     # 手头悬着的
│   ├── index.md    # 去哪翻（可选）
│   └── RULES.md    # 这套上下文里的硬规矩
└── work/
    ├── NOW.md
    ├── TODO.md
    └── RULES.md
```

四个文件都不是必需的——没有就不注入那一层。

## 踩过的坑（给别人省时间）

这几条都会让插件**静默挂掉或静默失效**，`--dump-config` 全看不出来，只有真启动看 stderr 才现形：

1. `ctx.set('x', ...)` 之前必须先 `ctx.provide('x')`，否则整个插件加载失败。
2. `inject` 里没声明的服务，`ctx.get` 会抛 `cannot get property "X" without inject`。
3. Web 服务的**服务键是 `webServer`**（驼峰），和配置树里的 entry id `webserver`（小写）不是一回事。
4. `ctx.inject([a, b], cb)` 是「全部就绪」语义，写两个名字会永远等不齐，静默不触发。
5. `link:` 装出来的 `node_modules` 是实体副本，改源码不会同步——必须手动重新复制。
6. 会话文件是**多帧** zstd 追加写的，不能一把 `zstdDecompressSync`，只能尾读 + 切帧。

## License

MIT
