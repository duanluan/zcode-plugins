// 远程连接管理面板：条目增删改、录密码、测试连接、开关功能。
// 数据经 remote-connections 服务的 rc_manage_* 工具读写（只给面板调用，不进模型工具表），
// 密码从面板表单直接进服务进程加密入库，不经过对话。

import type { App } from "@modelcontextprotocol/ext-apps";
import { callToolJson, connectPage, escapeHtml } from "../../../ui-common/zcode-page";

interface EntryView {
  alias: string; host: string; port: number; username: string;
  authType: string; systemType: string; note: string;
  confirmBeforeRun: boolean; hasSecret: boolean; privateKeyPath: string;
}
interface ListResult { settings: { enabled: boolean; injectionSource: string }; entries: EntryView[]; }

const DISCLAIMER = `开启前请读完，勾选“我已阅读并理解”后才会开启。

1. 存了什么：地址、端口、用户名、密码或私钥口令，加密后存在本机 ~/.zcode/remote-connections.json；解密密钥是同目录的 remote-connections.key，只有本人能读写。私钥文件不复制，只记路径。
2. 加密范围：防得住密码文件单独泄露，防不住同一账号下的其他程序读取，也防不住整个 ~/.zcode 被拷走。
3. 密码不进对话：AI 只知道别名、地址、端口、用户名和登录方式（会发给模型供应商），密码由本机交给 ssh；但命令的输出会回到对话并发给模型供应商。
4. 只存可让 AI 操作的机器：建议内网机和测试机，生产机和有敏感数据的机器不要存；AI 误操作可能删数据或让机器停机。
5. 主机指纹：第一次连接自动记录、不人工核对（存在被换指纹的可能），之后指纹变了拒绝连接。
6. 执行记录：每次执行在 ~/.zcode/remote-connections.log 记一行（时间、别名、命令、退出码），不含密码和输出。
7. 只装官方发布版：不收集不上传密码；被篡改的版本能直接读走密码，请从 GitHub 发布页、npm、PyPI、AUR 安装并确认发布者是 duanluan。
8. 怎么清掉：删除条目；关闭开关后命令拒绝执行；删除 remote-connections.key 后密码无法恢复。
9. 执行确认跟会话权限走：完全访问不确认；自主模式只对有风险的命令确认；变更前确认由 ZCode 正常询问。条目上开“严格执行前确认”后该机器每次执行都确认。`;

function el<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function setStatus(msg: string, err = false): void {
  const s = el<HTMLDivElement>("status");
  s.textContent = msg;
  s.className = err ? "status err" : "status";
}

let app: App | null = null;
let editing: string | null = null; // 正在编辑的别名，null = 新增

function renderRows(entries: EntryView[]): void {
  const tb = el<HTMLTableSectionElement>("rows");
  tb.innerHTML = entries.map((e) => `<tr>
    <td>${escapeHtml(e.alias)}</td>
    <td>${escapeHtml(e.username)}@${escapeHtml(e.host)}:${escapeHtml(String(e.port))}</td>
    <td><span class="tag">${e.authType === "key" ? "私钥" : "密码"}${e.hasSecret ? "" : "（未设置）"}</span></td>
    <td>${escapeHtml(e.systemType)}</td>
    <td>${e.confirmBeforeRun ? "开" : "关"}</td>
    <td>
      <button data-edit="${escapeHtml(e.alias)}">编辑</button>
      <button data-test="${escapeHtml(e.alias)}">测试</button>
      <button data-del="${escapeHtml(e.alias)}" class="danger">删除</button>
    </td>
  </tr>`).join("");
}

function openForm(entry?: EntryView): void {
  editing = entry?.alias ?? null;
  el<HTMLDivElement>("form").classList.add("open");
  el<HTMLHeadingElement>("formTitle").textContent = entry ? `编辑连接：${entry.alias}` : "新增连接";
  el<HTMLInputElement>("f_alias").value = entry?.alias ?? "";
  el<HTMLInputElement>("f_alias").disabled = !!entry; // 别名是主键，不允许改
  el<HTMLInputElement>("f_host").value = entry?.host ?? "";
  el<HTMLInputElement>("f_port").value = String(entry?.port ?? 22);
  el<HTMLInputElement>("f_username").value = entry?.username ?? "";
  el<HTMLSelectElement>("f_authType").value = entry?.authType ?? "password";
  el<HTMLSelectElement>("f_systemType").value = entry?.systemType ?? "Linux";
  el<HTMLInputElement>("f_note").value = entry?.note ?? "";
  // “严格执行前确认”默认关：默认跟随会话权限（完全访问不确认），敏感机器再单独打开
  el<HTMLInputElement>("f_confirm").checked = entry?.confirmBeforeRun === true;
  el<HTMLInputElement>("f_secret").value = "";
  el<HTMLInputElement>("f_secret2").value = "";
  el<HTMLInputElement>("f_privateKeyPath").value = entry?.privateKeyPath ?? "";
  syncAuthRows();
}

function syncAuthRows(): void {
  const key = el<HTMLSelectElement>("f_authType").value === "key";
  el<HTMLDivElement>("passwordRow").style.display = key ? "none" : "block";
  el<HTMLDivElement>("keyRow").style.display = key ? "block" : "none";
}

async function refresh(): Promise<void> {
  const data = await callToolJson<ListResult>(app!, "rc_manage_list");
  el<HTMLInputElement>("enabled").checked = data.settings.enabled === true;
  // 已启用视为此前已确认过声明，勾上“已阅读”；已勾着的不回清（勾了声明还没开开关的用户
  // 刷新或存一条连接后不该被清掉、重来一遍）
  el<HTMLInputElement>("ack").checked = el<HTMLInputElement>("ack").checked || data.settings.enabled === true;
  el<HTMLSelectElement>("injectionSource").value = data.settings.injectionSource;
  renderRows(data.entries);
  syncGate();
}

async function saveEntry(): Promise<void> {
  const alias = el<HTMLInputElement>("f_alias").value.trim();
  const host = el<HTMLInputElement>("f_host").value.trim();
  const username = el<HTMLInputElement>("f_username").value.trim();
  if (!alias || !host || !username) { setStatus("别名、地址和用户名不能为空", true); return; }
  const authType = el<HTMLSelectElement>("f_authType").value;
  await callToolJson(app!, "rc_manage_save", {
    alias,
    host,
    port: Number(el<HTMLInputElement>("f_port").value) || 22,
    username,
    authType,
    secret: authType === "key" ? el<HTMLInputElement>("f_secret2").value : el<HTMLInputElement>("f_secret").value,
    privateKeyPath: el<HTMLInputElement>("f_privateKeyPath").value.trim(),
    systemType: el<HTMLSelectElement>("f_systemType").value,
    note: el<HTMLInputElement>("f_note").value.trim(),
    confirmBeforeRun: el<HTMLInputElement>("f_confirm").checked,
  });
  el<HTMLDivElement>("form").classList.remove("open");
  setStatus(`已保存 ${alias}`);
  await refresh();
}

/** 设置立即落盘：勾选/下拉一改就保存，不等“保存设置”按钮（勾了不生效就是没保存）。 */
async function saveSettings(): Promise<void> {
  const enabled = el<HTMLInputElement>("enabled");
  const ack = el<HTMLInputElement>("ack");
  if (enabled.checked && !ack.checked) {
    setStatus("请先勾选“我已阅读并理解上述声明”", true);
    return;
  }
  await callToolJson(app!, "rc_manage_settings", {
    enabled: enabled.checked,
    injectionSource: el<HTMLSelectElement>("injectionSource").value,
  });
  setStatus("设置已保存");
}

/** 声明确认门：没勾“我已阅读并理解”时“启用”是灰的，勾了才放开（Q10）。 */
function syncGate(): void {
  const enabled = el<HTMLInputElement>("enabled");
  enabled.disabled = !el<HTMLInputElement>("ack").checked;
  enabled.title = enabled.disabled ? "先勾选“我已阅读并理解上述声明”" : "";
}

async function main(): Promise<void> {
  el<HTMLDivElement>("disclaimer").textContent = DISCLAIMER;
  app = await connectPage("remote-connections", "1.0.0");
  await refresh();
  syncGate();

  el<HTMLInputElement>("ack").addEventListener("change", () => {
    syncGate();
    if (!el<HTMLInputElement>("ack").checked) el<HTMLInputElement>("enabled").checked = false;
    void saveSettings().catch((e) => setStatus(String(e), true));
  });
  el<HTMLInputElement>("enabled").addEventListener("change", () => {
    void saveSettings().catch((e) => setStatus(String(e), true));
  });
  el<HTMLSelectElement>("injectionSource").addEventListener("change", () => {
    void saveSettings().catch((e) => setStatus(String(e), true));
  });

  el<HTMLSelectElement>("f_authType").addEventListener("change", syncAuthRows);
  el<HTMLButtonElement>("addBtn").addEventListener("click", () => openForm());
  el<HTMLButtonElement>("cancelForm").addEventListener("click", () => el<HTMLDivElement>("form").classList.remove("open"));
  el<HTMLButtonElement>("saveEntry").addEventListener("click", () => void saveEntry().catch((e) => setStatus(String(e), true)));
  el<HTMLButtonElement>("saveSettings").addEventListener("click", () => {
    void saveSettings().catch((e) => setStatus(String(e), true));
  });

  el<HTMLTableSectionElement>("rows").addEventListener("click", (ev) => {
    const t = (ev.target as HTMLElement).dataset;
    void (async () => {
      try {
        if (t.edit) {
          const data = await callToolJson<ListResult>(app!, "rc_manage_list");
          openForm(data.entries.find((e) => e.alias === t.edit));
        } else if (t.test) {
          setStatus(`正在测试 ${t.test}…`);
          const r = await callToolJson<{ ok: boolean; output: string }>(app!, "rc_manage_test", { alias: t.test });
          setStatus(r.ok ? `${t.test} 连接正常` : `${t.test} 连接失败：${r.output}`, !r.ok);
        } else if (t.del) {
          if (!window.confirm(`删除连接 ${t.del}？`)) return;
          await callToolJson(app!, "rc_manage_delete", { alias: t.del });
          setStatus(`已删除 ${t.del}`);
          await refresh();
        }
      } catch (e) {
        setStatus(String(e), true);
      }
    })();
  });
}

void main().catch((e) => setStatus(String(e), true));
