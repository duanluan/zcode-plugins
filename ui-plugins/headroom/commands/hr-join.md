---
description: 多供应商压缩路由管理：把任意自定义供应商（中转站/官方）接入 headroom 压缩，统一 baseUrl 为 127.0.0.1:8787，按 API key 自动路由。示例：/hr-join ｜ /hr-join list ｜ /hr-join off <供应商名>
argument-hint: [list | off <供应商名>]
allowed-tools: Bash(node:*), Bash(python3:*), Bash(curl:*), Read(~/.zcode/*), Read(~/.headroom/*)
---

管理 headroom 多供应商压缩路由（ZCode ≥ 3.15 桌面端与本命令无关联，纯配置层）。

**架构**：所有接入的供应商 baseUrl 统一改成 `http://127.0.0.1:8787`（本地路由器）。路由器按请求头里的 API key 哈希识别供应商 → 转给该供应商对应的 headroom 实例（内部按"格式+上游"分组共享）→ headroom 压缩后把鉴权**原样透传**给真实上游。key 明文不落插件配置，只存 sha256。

**兼容性约束（先读再动）**：
- `format=anthropic` 的上游：任意 URL 形态都兼容（请求打到 `<上游>/v1/messages`）
- `format=openai` 的上游：必须是 **/v1 形态**（请求打到 `<上游>/v1/chat/completions`，baseURL 以 `/v1` 结尾或等价）。GLM 官方 openai 接口是 `/api/paas/v4`（/v4 形态）**不兼容**——GLM 供应商请用其 anthropic 地址 `https://open.bigmodel.cn/api/anthropic` 接入
- 同一 API key 不能接入两个不同上游（路由按 key 区分），命令会做冲突检查

## /hr-join（无参）：列出可接入的供应商并引导接入

1. **读当前状态**：

```bash
node <插件目录>/hooks/hr-multi.mjs status
```
（`<插件目录>` 指本命令文件所在目录的上一级，即插件缓存目录里当前版本那一层，例如 `~/.zcode/cli/plugins/cache/duanluan-zcode-plugins/headroom/<版本>`，下文所有 `<插件目录>` 同义。不要写成 `headroom/*/`：旧版本会留在缓存里，通配符会同时匹配到好几份 hr-multi.mjs（本机实测 12 个缓存版本、9 份脚本），实际跑的是哪一份不确定。输出 `legacy` = 还没接入过任何供应商，走旧单实例代理。）

2. **读 ZCode 供应商配置（两个文件都要读）**：
   - `~/.zcode/v2/config.json` 的 `provider` 映射：普通自定义供应商（id 不以 `builtin:` 开头）的定义——名称、`options.baseURL`、`options.apiKey`、models
   - `~/.zcode/v2/provider_config.json`：`config.providerOrder` 是**界面上实际可见的供应商 id 名单**；`config.providerConfigRules.providerRules` 是各供应商的密钥与地址覆盖。**模板供应商（带 templateId，如 Xiaomi MiMo）只在这里有定义，config.json 的 provider 映射里没有**
   - **供应商是否还活着以 providerOrder 为准**：id 不在 providerOrder 里的（界面早已删除、定义残留在 config.json）不列入接入清单、不做任何改动，汇报时提一句"发现 N 个残留定义，要清理可删 config.json 对应键"即可
   - key 与真实 baseUrl 优先取 providerRules 里该供应商的 `config.access.apiKey` / `config.api.baseUrl`，取不到再回退 config.json 的 options
   - 逐个列出可接入供应商：名称、id、真实 baseUrl、key 长度（不显示明文）、模型数。跳过已接入的（id 出现在 ~/.zcode/headroom.json 的 providers 里）

3. **判定每个供应商的接入格式**（展示给用户）：
   - baseURL 含 `anthropic` → `anthropic`
   - baseURL 以 `/v1` 结尾（标准中转站）→ `openai`
   - GLM 官方 `/api/paas/v4` → 标注"openai 不兼容，建议用 anthropic 地址接入"，需用户确认
   - 拿不准 → 问用户该上游是 Anthropic Messages 还是 OpenAI Chat Completions 协议

4. **接入前预检**（写任何配置之前必须做）：2026-12-05 实测，上游地址手滑多打一个字母的供应商照样被接入，还被报成“已到达上游”——压缩实例自己连不上上游时回的 502 被当成了上游的应答。先让命令不带 key 检查一遍上游：

```bash
node <插件目录>/hooks/hr-multi.mjs preflight <供应商id>
```
   （上游还没有对应供应商时直接传地址：`preflight https://xxx/v1`；地址本身看不出格式时加第二个参数 `anthropic` 或 `openai`。不带 key 是有意的——写错的域名万一被别人注册，带着 key 去验证就把 key 送出去了。）
   - 退出码 0：域名解析得到、接口有正常的 HTTP 应答（401、403 都说明地址活着），继续下一步；输出里的状态码照实告诉用户
   - 退出码 1：域名不存在、域名解析超时，或地址不是合法的 URL。停下，把预检输出原文告诉用户，请对方核对上游地址；拿到新地址后重新预检，通过之前不写任何配置。写的是“解析超时”时，地址确认没写错就过一会儿再预检一次
   - 退出码 2：有警告或没法判断——本机 DNS 或网络不通、接口连不上、上游自己回 5xx（地址活着但服务在报错）、接口回的是网页或跳转（域名可能被别人注册或停放）、路径回 404 或 405、找不到这个供应商（输出里会说明是登记文件读不出来、不是合法 JSON，还是登记里有这条但没写 upstream）、地址指向路由器自己；预检自己出错时也是 2，输出里写明“预检自己出错了”。停下，把输出原文告诉用户，由用户决定是否继续
   - 输出里写明“经代理能连上”：本地直连不通，是经环境里的 HTTP(S)_PROXY 连上的，实例要经同一个代理出网才连得上，接入后第 7 步的实测必须做
   - 登记里带 `chainTarget`（经 zcode-pro 代理链出网）的供应商，预检只能查到上游地址本身，查不到代理链的实际出口，同样以第 7 步的实测为准

5. **用户选定后**，用 python3 做三件事（对每个选中的供应商）：
   - 冲突检查：`sha256(apiKey)` 不得与 `~/.zcode/headroom.json` providers 里已有的 keyHash 重复，重复则停止并说明
   - 改动前备份到**被改文件的同目录**：`~/.zcode/v2/config.json.hr-join.bak`、`~/.zcode/v2/provider_config.json.hr-join.bak`（每次接入刷新；改哪个文件就必须有哪个文件的备份，改完用 `ls` 确认备份真的写出来了）
   - `~/.zcode/headroom.json` 追加：`{"id": 供应商id, "name": 名称, "upstream": 原 baseURL, "format": 判定格式, "keyHash": sha256(apiKey), "origBaseURL": 原 baseURL}`（保留该文件其他键。写入必须先写 `~/.zcode/headroom.json.<pid>.tmp` 临时文件再 `os.replace` 改名，不能 `open('w')` 直接截断重写——这文件同时被插件钩子与 zcode-pro 面板读改写，写一半被中断会把 providers 路由表整个弄丢）
     （providers 的字段结构被 zcode-pro 的 helper.mjs 与 zcode-vision 的 vision-lib.mjs（各有一份 headroomFormatOf）按本表读取来判定协议，改结构时三处同改）
   - 把该供应商的 baseUrl 改为 `http://127.0.0.1:8787`，**落点按类型**：普通自定义供应商改 config.json 的 `options.baseURL`；模板供应商改 provider_config.json 里对应 providerRules 条目的 `config.api.baseUrl`（其余字段一律不动）
   - 模板供应商的 providerRules 条目**同时补写 `config.api.type`**（format 为 anthropic → anthropic-messages，format 为 openai → openai-chat-completions）：地址改成 127.0.0.1:8787 后不再带协议线索，下游按地址推断协议的代码（zcode-pro 面板的供应商列表、视觉代理的请求端点等）会失效，必须有显式类型

6. **若是首次接入（此前 status 输出 legacy）**：先停旧单实例再让路由器接管 8787：

```bash
node <插件目录>/hooks/ensure-proxy.mjs stop
node <插件目录>/hooks/hr-multi.mjs ensure
```

（非首次直接 `hr-multi.mjs ensure`：路由器按请求读配置，追加供应商无需重启即可路由。）

7. **验证**（key 用该供应商的真实 key，证明"路由 → 实例 → 真实上游"全通）。key 不要写进命令行参数（ps 可见），也不要 echo/cat 回显出来：由 python3 从配置读 key、经 stdin 的 config 行喂给 `curl --config -`，全程不打印：
   - anthropic 格式（`<供应商id>` 换成实际 id）：

```bash
set -o pipefail
python3 - <<'PY' | curl -sS -m 30 --config - -X POST http://127.0.0.1:8787/v1/messages -H "Content-Type: application/json" -d '{"model":"<该供应商任一模型>","messages":[{"role":"user","content":"hi"}],"max_tokens":8}' || exit 1
import json, os, sys
p = os.path.expanduser
pid = '<供应商id>'
key = ''
try:
    rules = json.load(open(p('~/.zcode/v2/provider_config.json')))['config']['providerConfigRules']['providerRules']
    key = next((r['config']['access']['apiKey'] for r in rules if r.get('providerId') == pid and r.get('config', {}).get('access', {}).get('apiKey')), '')
except Exception:
    pass
if not key:
    try:
        key = json.load(open(p('~/.zcode/v2/config.json')))['provider'][pid]['options']['apiKey']
    except Exception:
        sys.exit(1)  # 取不到 key 就整体失败：别让 curl 发出无鉴权的请求、把结论下错
if not key:
    sys.exit(1)
print('header = "x-api-key: %s"' % key.replace('\\', r'\\\\').replace('"', r'\"'))  # 反斜杠与引号都转义，防止 key 截断 config 行
PY
```

   - openai 格式：同上打 `/v1/chat/completions`，python3 最后一行换成 `print('header = "Authorization: Bearer %s"' % key.replace('\\', r'\\\\').replace('"', r'\"'))`（同样要做转义）
   - 怎么读结果（分两层）：
     - 200，或上游自己返回的 4xx/5xx（应答体是上游的报错，例如 key 无效、余额不足、模型不存在）= 已到达上游，接入成功。上游侧的防护拦掉的 403 也说明地址是活的
     - 502 一律不算到达上游：压缩实例自己连不上上游时回的也是 502，应答体是固定的通用报错（`An error occurred while processing your request`），和上游网关的 502 光看应答分不出来——2026-12-05 就是这样把一个域名不存在的供应商报成了“已接通”。拿到 502 先看应答体：
       - 是路由器的 JSON：`该 API key 未接入 headroom 压缩路由` = key 路由没配上，检查 keyHash；`压缩实例（127.0.0.1:端口）不可达` = 实例没起来，跑 `hr-multi.mjs ensure`
       - 不是路由器的 JSON：去实例日志里看刚才这条请求停在哪一步（`<实例端口>` 取自 `hr-multi.mjs status` 输出里的 instance 行）：

```bash
python3 - <<'PY'
import os
port = <实例端口>
path = os.path.expanduser('~/.headroom/logs/proxy-%d.log' % port)
with open(path, errors='replace') as fh:
    tail = fh.readlines()[-80:]
for ln in tail:
    if 'headers=' in ln:
        continue  # 请求头那行带着 key 的片段，不打印
    if any(k in ln for k in ('UPSTREAM_ERROR', 'Request failed', 'Name or service not known', 'ConnectError', 'Connection refused', 'proxy_inbound_response')):
        print(ln.rstrip()[:400])
PY
```

         - 出现 `UPSTREAM_ERROR status=…` = 上游给了应答（哪怕上游网关自己回的也是 502，也算到达）
         - 出现 `Request failed`、`Name or service not known`、`ConnectError`、`Connection refused`，后面跟着 `proxy_inbound_response … status=502` = 根本没连上上游，接入失败。向用户报告“未到达上游”并附上这几行日志，不要报成已接通
8. **告知用户**：重启 ZCode（或新开会话）后该供应商走压缩；`/hr-join off <名称>` 随时还原。

## 自动创建供应商（想接入的上游还没有对应供应商时）

适用：从未建过 bigmodel 自定义供应商、或想为某个上游新建一个走压缩的供应商。结构模板（与真实自定义供应商逐字段一致）：

```json
{ "name": "<显示名>", "kind": "anthropic|openai-compatible（按 format 映射：anthropic→anthropic、openai→openai-compatible；kind=openai 是 Responses 协议，chat/completions 上游必须 openai-compatible）", "source": "custom",
  "options": { "apiKey": "<key>", "baseURL": "http://127.0.0.1:8787", "apiKeyRequired": true },
  "models": { "<模型id>": { "name": "<显示名>" } } }
```

步骤（python3 改 `~/.zcode/v2/config.json`，先备份为 config.json.hr-join.bak，id 用 uuid4）：
1. 向用户确认：显示名、上游 URL、协议格式、API key、要添加的模型 id 清单
2. 写任何配置之前先预检上游地址：`node <插件目录>/hooks/hr-multi.mjs preflight <上游 URL> <协议格式>`（协议格式就是上一步确认的 anthropic 或 openai）。退出码不是 0 就停下，把预检输出原文告诉用户，用户核对并给出新地址后重新预检；退出码含义见无参流程第 4 步
3. **GLM 一键场景**（用户说"接 GLM/智谱压缩"）：上游 `https://open.bigmodel.cn/api/anthropic`、kind=anthropic、模型清单**整体复制 `provider["builtin:bigmodel"].models`**（自带 reasoning/limit 卡片），只让用户给 key 和名称
4. 其他上游：模型按用户给的 id 清单建最小卡 `{ "name": id }`（limits 等卡片可后续界面补全）
5. 注册映射到 ~/.zcode/headroom.json：`upstream` = 真实上游、`origBaseURL` = 真实上游（这样 `/hr-join off` 会把它还原成**直连供应商**而不是删除；用户想删供应商去界面删）
6. 让新供应商在界面可见（改 `~/.zcode/v2/provider_config.json`，先备份）：把新 id 追加进 `config.providerOrder`，并在 `providerConfigRules.providerRules` 补一条——providerId、providerName、`config.access.apiKey`、`config.api.baseUrl` = http://127.0.0.1:8787、`config.api.type` 按 kind 映射（anthropic → anthropic-messages，openai-compatible → openai-chat-completions）、personalModelIds / modelOrder 填模型清单。改完用户界面仍看不到的话，回退界面手建
7. `hr-multi.mjs ensure`（首次接入先 `ensure-proxy.mjs stop`）→ 按无参流程第 7 步的验证方式实测一条消息 → 告知重启 ZCode 生效

## /hr-join list

`hr-multi.mjs status` + headroom.json providers 汇总成表：供应商、上游（截断）、格式、实例端口、运行状态。

## /hr-join off <供应商名>

1. python3：从 headroom.json providers 移除该条目；把该供应商的 baseUrl 还原为 `origBaseURL`——普通自定义供应商改 config.json 的 `options.baseURL`，模板供应商改 provider_config.json 里对应 providerRules 条目的 `config.api.baseUrl`
2. `hr-multi.mjs restart`（释放对应实例；仍被其他供应商共享的实例不受影响）
3. 若移除后 providers 为空：`hr-multi.mjs stop` + `ensure-proxy.mjs ensure` 回到旧单实例代理
4. 告知用户重启 ZCode 生效

## 旧 GLM 单实例迁移（首次使用时必须一次做全）

检测 config.json 中 `baseURL` 含 `127.0.0.1:8787` 但不在 headroom.json providers 里的供应商（旧代理时代：baseUrl 指 8787、上游固定 GLM anthropic）。

**硬性约束：指 8787 的供应商必须一次性全部注册映射，路由器才能接管 8787。** 漏掉任何一个，它的 key 路由器不认识，所有请求 502 断流（用户会看到"该 API key 未接入 headroom 压缩路由"）。步骤：

1. 列出**全部**指 8787 的未注册供应商，向用户展示清单并确认（默认 upstream=`https://open.bigmodel.cn/api/anthropic`、format=anthropic；若某个的 key 其实是别家中转的，向用户核实真实上游）
2. 一次性把清单全部写入 headroom.json（此时路由器尚未接管，旧实例继续服务，无中断）
3. 切换前若旧实例由 systemd 单元托管（hr-setup 曾建过 headroom-proxy.service）：先
   `systemctl --user disable --now headroom-proxy`——多实例模式下 8787 由路由器接管，
   单元的自动重启会反复抢端口；插座机自启的旧单元同理
4. 然后才执行 `ensure-proxy.mjs stop` → `hr-multi.mjs ensure` 完成切换
5. 提醒两点：切换瞬间正在流式输出的回答会断一次（旧实例被停）；挑空闲时刻做
6. 之后用户再把厂商 URL 直连的供应商逐个接入即可（互不影响）
