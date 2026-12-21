# 变更记录

遵循 [语义化版本](https://semver.org/lang/zh-CN/)。安装源固定到 commit，升级请在插件中心按仓库地址重装（或等宿主提示更新）。

## 1.4.11 — 修复账号/额度显示与实际账号不一致

- **现象**：反重力账号页/额度卡显示的 Google 账号和额度跟下拉里选的默认账号对不上。
- **根因**：全局 token 有两个文件名。宿主（Studio 账号面板）在 agy ≥ 1.5.30 时只读 `antigravity-oauth-token-unified`；插件过去只写 `antigravity-oauth-token`。两份内容不同（一份是旧账号、一份是另一个账号），于是「显示的是 A 和 A 的额度，实际用的是 B」。
- `syncGlobalToken()` 现在同时原子写入 `antigravity-oauth-token` 与 `antigravity-oauth-token-unified`，两份永远同源；全局目录里残留的旧 `-unified` 会被覆盖。
- agy 1.6.x 只要 HOME 里存在 `antigravity-oauth-token-unified-session` 就只认 `-unified` 文件（只留旧名直接报 `Please sign in`）；现在会话 HOME、内置智能体的每个会话目录也都会写齐/重指两个文件名。
- `findTokenIn()` 在多个候选同时存在时取「到期时间最新」的一份（agy 刷新只重写其中一个文件）。
- 新增 `healGlobalTokenMirrors()`：插件加载、设置页刷新、`accounts.sync-runs` 时发现两份不一致就写齐；两份属于不同账号时以「默认账号」为准，同一账号只是新旧不同时取到期时间最新的一份。
- 切换默认账号 / 同步会话时顺手预热一次（跑一次 `agy models`）：账号池里的 access token 往往已过期，不预热宿主面板会直接显示「已过期 / 额度不可用」，预热后 agy 换新 token 落盘并重新对齐镜像。
- 修复 `accounts.sync-runs` 与「同步到已有会话」的计数（此前每个会话目录的两个文件会被算两次）。

## 1.4.10 — 修复「授权成功但凭据读取失败：ENOENT」

- **根因**：agy 1.5.2x 的登录流程改写 `antigravity-oauth-token-unified`（多带一个 `unified:true` 标记），旧的 `antigravity-oauth-token` 不再生成。插件把 token 路径写死成旧名，于是授权成功后读文件直接 `ENOENT`。
- 新增 `findTokenIn()`：按 `antigravity-oauth-token` → `antigravity-oauth-token-unified` → `antigravity-oauth-token-unified-session` 依次尝试，跳过 0 字节与无法解析的文件。
- `oauth.complete` 用它读凭据；找不到时把该目录里实际存在的 token 文件名列进报错，不再只抛裸 ENOENT。
- 存入账号池与写回全局 token 前统一走 `canonicalTokenText()`：去掉 `unified` 标记，保持旧路径语义（实测 agy 以旧名优先）。
- `accounts.import-global` 与「同步到已有会话」的全局 token 读取同样支持两种文件名。
- 账号池落盘统一走 `canonicalTokenText()`，只做换行规范化并**保留 `unified` 标记**（去掉它 agy 会换回旧客户端身份，账号被判 `not eligible`）；标记与文件名无关，legacy 文件名 + `unified:true` 实测可用。

## 1.4.9 — 切 App 回来不再丢授权链接

- **现象**：生成授权链接后切到别的 App，再回来插件页面被重建，链接和授权会话都没了，只能重新点一遍。
- 页面挂载时自动调 `oauth.status` 找回当前授权会话，把链接和「在浏览器打开 / 复制链接」恢复出来。
- 服务端新增磁盘会话认领：插件重载或宿主重启后，只要授权进程还活着（`agy_pid` 存活且状态为 `url`/`starting`），就能把最新会话认回来，不再依赖内存里的单例变量。
- 若上次会话已经失败（例如链接作废），回来时直接提示原因并要求重新获取，而不是显示一个空输入框。
- `oauth_pty.py` 在 `status.json` 里写入 `driver_pid`；`oauth.status` 会同时校验驱动进程与 agy 进程存活，进程已死就返回 `expired`，不再把作废链接当作可用。

## 1.4.8 — 修复「添加账号」授权码兑换失败（Invalid code verifier）

- **根因**：OAuth 会话在插件里是单例，每点一次「获取授权链接」都会新起一个 agy 进程并覆盖单例。PKCE 的 `code_verifier` 只活在生成链接的那个进程内存里，把旧链接的授权码回填到新进程必然被 Google 判 `invalid_grant / Invalid code verifier`，表现就是「添加不了账号」。
- 每次授权生成独立 `sessionId`：`oauth.start` 返回它，`oauth.complete` / `oauth.status` 带上它即可定位到正确的 agy 进程。
- 启动新授权前先结束上一个 agy 进程，避免验证器打架与僵尸进程堆积。
- 单次 `oauth.start` 最多等 12 秒，未拿到链接就返回 `starting`，由页面轮询 `oauth.status` 补齐——不再让反代（Cloudflare / 1Panel / EdgeOne）因长请求回 5xx。
- 兑换失败时透出 agy 原始报错（如 `token exchange failed: invalid_grant`），命中验证器类错误时提示「重新点获取授权链接，用新链接重授权」。
- 失败后自动清空旧链接与输入框，避免拿已作废的链接反复重试。

## 1.4.7 — 会话目录统计去重

### 修复
- 同一份 web-ui 数据同时挂在 `~/.hermes-web-ui` 与 `~/.hermes/hermes-web-ui` 两个路径下（同 inode），此前按 realpath 去重会把会话目录算成两份，设置页提示「42 个会话目录」而实际只有 21 个。改为按 `(dev, ino)` 去重，统计与操作都只对真实目录做一次。

## 1.4.6 — 切换默认账号时同步内置反重力「已有会话」，修掉钉死旧账号

### 修复
- **切了账号但老会话仍用旧账号**：内置「反重力」智能体（agent id=`antigravity`）给每个原生会话一个独立 HOME（`…/antigravity/runs/<hash>/`），首次建会话时宿主把全局 token 以软链镜像进去。一旦这个条目变成实体文件（历史手工写入、agy 自身原子重写、宿主复制降级），宿主 `linkOrSkip` 见 EEXIST 直接返回，此后只改全局 token 对该会话永久无效——表现为「下拉能切、提示成功，但反重力仍用旧账号」。
  - 现在切换默认账号后，会把所有已存在的会话目录 token 条目重新指向全局 token；实体文件先备份（`.bak.<时间戳>`）再替换为软链，个别文件系统不允许软链时退化为写入实体文件。
  - 插件加载时也会做一次只重指、不覆盖全局 token 的自检修复。
- **写全局 token 失败不再静默**：`accounts.default` 失败时抛错并在设置页显示，不再只写一条 warn 日志后假装成功。
- **`HERMES_CODING_AGENT_GLOBAL_HOME`**：全局反重力目录改为跟随宿主的编码智能体全局 HOME，避免 token 写到宿主不读的位置。
- 新增 RPC `accounts.sync-runs` 与设置页「同步到已有会话」按钮，可手动强制重指；切换账号的提示会带上同步数量。

## 1.4.5 — 更新说明：全局切换反重力

- 更新插件描述与 README，明确「全局切换默认账号会同步内置反重力智能体的全局登录」这一能力。
- README 市场状态由「已提交审核」改为「已上架」。

## 1.4.4 — 切换默认账号时同步全局登录，让内置「反重力」智能体跟着切

### 修复
- **切默认账号对内置智能体不生效**：内置「反重力」智能体（agent id=`antigravity`）直接读 `~/.gemini/antigravity-cli/antigravity-oauth-token`，不读插件账号池；此前在插件里切默认账号只改插件自己的设置，内置智能体仍用旧账号，导致模型错配。现在切换默认账号（以及首个账号自动成为默认、网页 OAuth 首次导入）时，会原子写入全局 token，让内置智能体与插件账号池保持一致。

## 1.4.3 — 修复模型与账号错配导致的 invalid model selection

### 修复
- **模型未按「实际使用账号」校验**：此前模型目录来自默认账号，但会话可能绑定到其它账号（或默认账号切换后残留旧模型），导致把 A 账号的模型 ID 传给 B 账号的 agy，触发 `invalid model selection` 报错。现在每次运行前，用「实际使用的账号」校验模型是否存在；不存在则自动回退到该账号的默认模型并提示，不再报错。
- **切换默认账号后残留旧默认模型**：切换账号时若当前默认模型在新账号目录中不存在，自动清空默认模型，让 agy 用新账号自己的默认模型。
- **设置默认模型时校验目录**：`models.set-default` 会先校验模型是否在当前默认账号目录中，不在则拒绝，避免写入错误模型并同步到会话。

## 1.4.2 — 修复全局切换账号后界面不刷新

### 修复
- **切换默认账号后「默认模型」下拉不刷新**：模型目录依赖默认账号（`agy models` 用当前默认账号拉取），此前切换账号后模型下拉仍显示旧账号的模型，看起来像「没切换成功」。现在切换账号成功后自动刷新模型目录并恢复默认模型选中。
- **切换账号提示只显示 id**：提示文案补充邮箱，例如「默认账号已设为 <账号id> (<邮箱>)」，避免 id 与邮箱对不上造成误解。

### 新增
- 设置页「默认账号」旁新增「刷新」按钮：一键重拉账号列表与模型目录，任何陈旧界面状态都能手动恢复，无需整页刷新浏览器。

## 1.4.1 — 应用图标

### 新增
- 插件图标 `icon.png`（512×512 PNG，紫粉渐变底 + 上向箭头与倾斜轨道环），供插件中心、市场目录与设置导航展示。宿主会把相对路径读成 base64 data URL 注入 manifest，图标体积 33.6 KB，未超宿主的 256 KB 上限。

### 工程
- `scripts/check.mjs` 增加图标断言：路径合法、文件存在、体积上限、PNG 文件头校验、必须被 `package.json files` 白名单收录。
- 不再保留「禁止顶层 icon」的旧断言（该限制只针对命名图标，捆绑图片路径是合法的）。
- 图标由 `scripts/make-icon.py` 生成（纯标准库、无外部依赖），`python3 scripts/make-icon.py icon.png 512` 可逐字节复现。

## 1.4.0 — 面向公开分发

### 修复
- **缺 Python 3 时不再拖垮宿主进程**：`spawn('python3')` 的 `error` 事件此前无人监听，`ENOENT` 会以未处理事件抛出并终止整个 Studio 服务端进程。现在提前探测解释器、挂载 `error` 监听，并在失败时返回可读指引。
- **缺 `agy` 时不再空等 20 秒**：改为先跑 `agy --version` 预检，缺失时立即返回安装指引，而不是 20 秒后只说「请重试」。
- **Windows 原生宿主明确降级**：无 Unix PTY 时直接说明不可用，并指向「导入服务器上的登录」「粘贴 token」两条替代路径。

### 新增
- `engine.status` RPC：一次性回报 `agy` 版本与路径、Python 驱动（含 `pty` 模块可用性）、平台与无头授权可用性。
- 设置页顶部「运行环境」自检区，含「重新检测」按钮；无头授权不可用时会直接禁用「获取授权链接」，避免无意义点击。
- 环境变量：`AGY_OAUTH_PYTHON` 指定授权驱动解释器（`AGY_BIN` 此前已有）。
- `scripts/check.mjs` 静态校验 + GitHub Actions CI：manifest 字段、契约与注册一致性、语法、敏感信息扫描，外加 `npm pack` 安装冒烟。
- README 补齐前提条件、平台支持矩阵、三种加账号方式与故障排查表；新增英文摘要。
- 自测扩展到 21 项，覆盖「缺 Python 不崩溃」「缺 agy 有指引」两条回归。

## 1.3.3 — 首个公开版本

- 账号池：OAuth 网页内导入、粘贴 token、从服务器全局登录导入，单账号凭据验证。
- 模型目录来自 `agy models`，不硬编码；默认账号 / 默认模型全局生效，保存默认模型同步存量会话。
- 会话内 `/agy-accounts:account`、`/agy-accounts:model` 切换，跨家族换模型或换账号会重置原生上下文。
- 零 npm 依赖，可直接从 GitHub 仓库地址安装。
