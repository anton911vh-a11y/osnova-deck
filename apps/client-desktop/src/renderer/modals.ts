import { qrSvg } from "@osnova-deck/protocol/qr";
import { esc, fmtDateTime, S } from "./state.ts";
import { gitModalHtml, guestModalHtml, handoffModalHtml, portsModalHtml } from "./devtools.ts";
import {
  createRoomModalHtml, roomInviteModalHtml, roomKnowledgeModalHtml, roomRenameModalHtml, roomTaskModalHtml, roomTeamModalHtml,
} from "./rooms.ts";

function safeQr(payload: string, label: string): string {
  try {
    return qrSvg(payload, { margin: 4, dark: "#0f172a", light: "#ffffff", label });
  } catch {
    return "";
  }
}

function pairingCommand(tab: string): { hint: string; value: string } {
  const modal = S.pairingModal;
  if (!modal) return { hint: "", value: "" };
  const origin = modal.origin;
  const code = modal.code;
  if (tab === "linux") {
    return {
      hint: "Выполните команду в терминале Debian/Ubuntu (Node.js и systemd настроятся автоматически):",
      value: `curl -fsSL ${origin}/download/install-linux.sh | bash -s -- --code ${code} --relay ${origin}`,
    };
  }
  if (tab === "windows") {
    return {
      hint: "Выполните команду в PowerShell на Windows (права администратора не нужны):",
      value: `irm ${origin}/download/install-windows.ps1 -OutFile $env:TEMP\\install-osnova-deck.ps1; powershell -ExecutionPolicy Bypass -File $env:TEMP\\install-osnova-deck.ps1 -Code ${code} -Relay ${origin}`,
    };
  }
  if (tab === "macoscli") {
    return {
      hint: "Если нужен CLI-режим на macOS из репозитория:",
      value: modal.hostCommandHint || `osnova-deck-host pair ${code} --relay ${origin}`,
    };
  }
  const deepLink = `osnova-deck://pair?relay=${encodeURIComponent(origin)}&code=${encodeURIComponent(code)}`;
  return {
    hint: "Скачайте OSnova-deck Host для macOS, Windows или Linux из GitHub Releases. Введите код в окне привязки или откройте ссылку ниже — приложение подставит Relay и код автоматически.",
    value: deepLink,
  };
}

function pairingModalHtml(): string {
  const modal = S.pairingModal;
  if (!modal) return "";
  const { hint, value } = pairingCommand(modal.tab);
  const deepLink = `osnova-deck://pair?relay=${encodeURIComponent(modal.origin)}&code=${encodeURIComponent(modal.code)}`;
  const qr = modal.tab === "app" ? safeQr(deepLink, `QR-код привязки ${modal.code}`) : "";
  const tabs: Array<[string, string]> = [
    ["app", "Приложение"], ["linux", "Linux"], ["windows", "Windows"], ["macoscli", "macOS CLI"],
  ];
  return `
    <div class="modal-backdrop">
      <div class="modal">
        <div class="modal-head">
          <div>
            <h2>Подключение компьютера</h2>
            <p>Введите код в OSnova-deck Host или выполните команду на компьютере, где установлены харнесы.</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        ${qr ? `<div class="qr-box-center"><div class="qr-frame">${qr}</div></div>` : ""}
        <div class="code-big">${esc(modal.code)}</div>
        <div class="row" style="justify-content:center;margin-bottom:12px">
          <span class="muted small">Действует до ${esc(fmtDateTime(modal.expiresAt))}</span>
          <button class="btn tiny" type="button" data-action="copy-text" data-copy-id="pairing-value">Копировать</button>
        </div>
        <div class="tabs" style="margin:0 auto 12px">
          ${tabs.map(([id, label]) => `<button type="button" class="${modal.tab === id ? "active" : ""}" data-action="pairing-tab" data-tab="${id}">${label}</button>`).join("")}
        </div>
        <div class="info-box" style="margin-bottom:10px">${esc(hint)}</div>
        <pre class="code-block" id="pairing-value">${esc(value)}</pre>
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="open-releases">Скачать OSnova-deck Host</button>
          <button class="btn small primary" type="button" data-action="close-modal">Готово</button>
        </div>
      </div>
    </div>`;
}

function connectHostModalHtml(): string {
  const modal = S.connectHostModal;
  if (!modal) return "";
  return `
    <div class="modal-backdrop">
      <form class="modal" data-form="connect-host">
        <div class="modal-head">
          <div>
            <h2>Подключиться к компьютеру по коду</h2>
            <p>Введите код с экрана OSnova-deck Host (или вставьте ссылку из QR-кода).</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <label class="field">
          <span>Код подключения или ссылка из QR</span>
          <input id="connect-host-input" type="text" placeholder="7K4M-9Q2P или https://relay.../connect?code=..." value="${esc(modal.input)}" spellcheck="false" autocomplete="off" autofocus>
        </label>
        <label class="row" style="gap:8px;margin-bottom:12px;cursor:pointer;font-size:12.5px">
          <input type="checkbox" data-change="connect-host-multi" ${modal.multiUser ? "checked" : ""}>
          <span>При привязке нового ПК сразу включить многопользовательский режим</span>
        </label>
        ${modal.error ? `<div class="error-box">${esc(modal.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal">Отмена</button>
          <button class="btn small primary" type="submit" ${modal.busy ? "disabled" : ""}>${modal.busy ? "Подключаем…" : "Подключиться"}</button>
        </div>
      </form>
    </div>`;
}

function hostAccessModalHtml(): string {
  const modal = S.hostAccessModal;
  if (!modal) return "";
  const access = modal.access;
  const connect = modal.connect;
  const multi = Boolean(access?.multiUser);
  const qr = connect ? safeQr(connect.connectUrl, `QR-код подключения ${connect.code}`) : "";
  const members = access?.members ?? [];
  const isAdmin = S.auth?.user?.role === "admin";
  const selfId = S.auth?.user?.id;
  const memberIds = new Set(members.map(member => member.userId));
  const q = modal.userQuery.trim().toLowerCase();
  const candidates = modal.serverUsers.filter(u => {
    if (u.id === selfId || u.id === access?.ownerId || memberIds.has(u.id)) return false;
    if (!q) return true;
    return (u.displayName || "").toLowerCase().includes(q) || (u.email || "").toLowerCase().includes(q);
  });
  const serverUsersHtml = isAdmin
    ? `<div style="margin-bottom:12px">
        <div class="row between" style="margin-bottom:6px"><span class="small"><b>Пользователи сервера</b></span><span class="muted small">${candidates.length}</span></div>
        <input id="host-access-user-search" type="text" value="${esc(modal.userQuery)}" placeholder="Поиск по имени или email…" spellcheck="false" autocomplete="off" style="margin-bottom:8px">
        ${modal.loadingUsers
          ? '<div class="muted small">Загружаем список пользователей…</div>'
          : modal.usersError
            ? `<div class="error-box" style="margin-bottom:8px">${esc(modal.usersError)}</div>`
            : candidates.length
              ? `<div class="workspaces-list" style="max-height:170px;overflow:auto">
                  ${candidates.map(u => `
                    <div class="ws-item">
                      <div style="min-width:0;flex:1">
                        <div style="font-weight:600;font-size:12.5px">${esc(u.displayName || u.email)}${u.role === "admin" ? ' <span class="pill blue">Админ</span>' : ""}</div>
                        <div class="muted small" style="overflow:hidden;text-overflow:ellipsis">${esc(u.email)}</div>
                      </div>
                      <button class="btn tiny primary" type="button" data-action="host-access-pick-user" data-user="${esc(u.id)}" data-label="${esc(u.displayName || u.email)}" ${modal.busy ? "disabled" : ""}>+ Добавить</button>
                    </div>`).join("")}
                </div>`
              : `<div class="muted small">${q ? "Никто не найден по запросу." : "Все зарегистрированные пользователи уже имеют доступ."}</div>`}
      </div>`
    : "";
  const membersHtml = members.length
    ? members.map(member => `
      <div class="ws-item">
        <div style="min-width:0;flex:1">
          <div style="font-weight:600;font-size:13px">${esc(member.displayName || member.email || member.userId)}</div>
          <div class="muted small">${esc([member.email, member.addedAt ? `с ${fmtDateTime(member.addedAt)}` : ""].filter(Boolean).join(" · "))}</div>
        </div>
        <button class="btn tiny danger" type="button" data-action="host-access-remove-member" data-user="${esc(member.userId)}" ${modal.busy ? "disabled" : ""}>Отключить</button>
      </div>`).join("")
    : '<div class="muted small" style="padding:6px 0">Пока подключён только владелец.</div>';
  return `
    <div class="modal-backdrop">
      <div class="modal wide">
        <div class="modal-head">
          <div>
            <h2>Доступ и QR-код · ${esc(modal.hostName)}</h2>
            <p>Управляйте многопользовательским доступом и показывайте QR-код для подключения с телефона.</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        ${modal.error ? `<div class="error-box">${esc(modal.error)}</div>` : ""}
        ${modal.loading ? '<div class="muted small" style="padding:8px 0">Загружаем настройки доступа…</div>' : `
          <div class="host-access-grid">
            <div class="host-access-qr">
              ${qr ? `<div class="qr-frame">${qr}</div>` : '<div class="muted small">QR-код недоступен</div>'}
              ${connect ? `
                <div class="code-big" style="font-size:18px;margin:10px 0 4px">${esc(connect.code)}</div>
                <div class="muted small" style="margin-bottom:8px">Действует до ${esc(fmtDateTime(connect.expiresAt))}</div>
                <div class="row" style="justify-content:center;gap:6px;flex-wrap:wrap">
                  <button class="btn tiny" type="button" data-action="host-access-copy-url">Копировать ссылку</button>
                  <button class="btn tiny" type="button" data-action="host-access-rotate-qr" ${modal.busy ? "disabled" : ""}>Обновить QR</button>
                </div>` : ""}
            </div>
            <div class="host-access-controls">
              <label class="row between" style="padding:10px 12px;border:1px solid var(--border);border-radius:10px;cursor:pointer;margin-bottom:12px">
                <div>
                  <b style="display:block;font-size:13px">Многопользовательский режим</b>
                  <span class="muted small">Разрешить другим пользователям подключаться к этому ПК со своими аккаунтами</span>
                </div>
                <input type="checkbox" data-change="host-access-multi" ${multi ? "checked" : ""} ${modal.busy ? "disabled" : ""}>
              </label>
              ${serverUsersHtml}
              <form class="row" style="gap:8px;margin-bottom:12px" data-form="host-access-add-member">
                <input id="host-access-member-input" class="grow" type="text" placeholder="Email или ID пользователя" value="${esc(modal.memberInput)}" spellcheck="false">
                <button class="btn small primary" type="submit" ${modal.busy ? "disabled" : ""}>Добавить</button>
              </form>
              <div class="muted small" style="margin-bottom:6px">Участники (${members.length})</div>
              <div class="workspaces-list">${membersHtml}</div>
            </div>
          </div>`}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="host-access-refresh" ${modal.loading || modal.busy ? "disabled" : ""}>Обновить</button>
          <button class="btn small primary" type="button" data-action="close-modal">Готово</button>
        </div>
      </div>
    </div>`;
}

function workspacesModalHtml(): string {
  const modal = S.workspacesModal;
  if (!modal) return "";
  const host = S.hosts.find(item => item.id === modal.hostId);
  const canEdit = host?.accessRole !== "collaborator";
  const items = modal.list.length
    ? modal.list.map(path => `
      <div class="ws-item">
        <span class="path" title="${esc(path)}">${esc(path)}</span>
        ${canEdit ? `<button class="icon-btn" type="button" data-action="ws-remove" data-path="${esc(path)}" title="Убрать папку" ${modal.list.length <= 1 || modal.busy ? "disabled" : ""}>×</button>` : ""}
      </div>`).join("")
    : '<div class="muted small">Нет разрешённых папок.</div>';
  const browse = modal.browse;
  const entries = browse?.entries?.length
    ? browse.entries.map(entry => `
      <div class="browse-item">
        <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(entry.name)}</span>
        <div class="row" style="gap:4px">
          <button class="btn tiny" type="button" data-action="ws-browse" data-path="${esc(entry.path)}">Открыть</button>
          ${canEdit ? `<button class="btn tiny" type="button" data-action="ws-add-path" data-path="${esc(entry.path)}" ${modal.busy ? "disabled" : ""}>+</button>` : ""}
        </div>
      </div>`).join("")
    : '<div class="muted small">Папок нет.</div>';
  return `
    <div class="modal-backdrop">
      <div class="modal wide">
        <div class="modal-head">
          <div>
            <h2>Разрешённые папки · ${esc(modal.hostName)}</h2>
            <p>${canEdit ? "Агенты на этом компьютере могут открывать только перечисленные каталоги." : "Только владелец компьютера может изменять список разрешённых каталогов."}</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        ${modal.error ? `<div class="error-box">${esc(modal.error)}</div>` : ""}
        ${modal.loading ? '<div class="muted small" style="padding:8px 0">Загружаем папки…</div>' : `
          <div class="card-head" style="margin-bottom:8px">
            <div><h2 style="font-size:13px">Текущие папки</h2></div>
            <button class="btn tiny" type="button" data-action="ws-refresh" ${modal.busy ? "disabled" : ""}>Обновить</button>
          </div>
          <div class="workspaces-list">${items}</div>
          ${canEdit ? `
          <div class="row" style="margin-top:10px">
            <input id="ws-manual" class="grow" type="text" placeholder="/абсолютный/путь/на/компьютере" value="${esc(modal.manual)}" spellcheck="false">
            <button class="btn small" type="button" data-action="ws-add-manual" ${modal.busy ? "disabled" : ""}>Добавить</button>
          </div>
          <div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--border)">
            <div class="row between" style="margin-bottom:8px">
              <b style="font-size:13px">Папки на компьютере</b>
              <div class="row">
                ${browse?.parent ? `<button class="btn tiny" type="button" data-action="ws-browse" data-path="${esc(browse.parent)}">↑ Наверх</button>` : ""}
                <button class="btn tiny" type="button" data-action="ws-browse" data-path="${esc(browse?.path || "")}" ${!browse ? "disabled" : ""}>↻</button>
              </div>
            </div>
            <div class="info-box mono" style="margin-bottom:8px;word-break:break-all">${esc(browse?.path || modal.list[0] || "—")}</div>
            ${browse ? `<button class="btn small" type="button" data-action="ws-add-current" ${modal.busy ? "disabled" : ""}>+ Добавить эту папку</button>` : ""}
            <div class="browse-list">${browse ? entries : '<div class="muted small">Не удалось загрузить список папок.</div>'}</div>
          </div>` : ""}`}
        <div class="modal-actions"><button class="btn small primary" type="button" data-action="close-modal">Готово</button></div>
      </div>
    </div>`;
}

function logsModalHtml(): string {
  const modal = S.logsModal;
  if (!modal) return "";
  const text = modal.data?.lines?.length ? modal.data.lines.join("\n") : "Журнал пуст или ещё не создан.";
  return `
    <div class="modal-backdrop">
      <div class="modal wide">
        <div class="modal-head">
          <div>
            <h2>Журнал · ${esc(modal.hostName)}</h2>
            <p>${modal.data?.path ? esc(modal.data.path) : "Файл logs/host.log на компьютере"}</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        ${modal.error ? `<div class="error-box">${esc(modal.error)}</div>` : ""}
        ${modal.loading ? '<div class="muted small" style="padding:8px 0">Загружаем журнал…</div>' : `<pre class="task-log" id="logs-modal-text">${esc(text)}</pre>`}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="logs-copy" ${!modal.data ? "disabled" : ""}>Копировать</button>
          <button class="btn small" type="button" data-action="logs-refresh" ${modal.loading ? "disabled" : ""}>Обновить</button>
          <button class="btn small primary" type="button" data-action="close-modal">Закрыть</button>
        </div>
      </div>
    </div>`;
}

function renameModalHtml(): string {
  const modal = S.renameModal;
  if (!modal) return "";
  return `
    <div class="modal-backdrop">
      <form class="modal" data-form="rename">
        <div class="modal-head">
          <div><h2>Переименовать компьютер</h2><p>Новое имя появится в списке хостов на всех устройствах.</p></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <label class="field">
          <span>Имя компьютера</span>
          <input id="rename-input" type="text" maxlength="120" value="${esc(modal.name)}" spellcheck="false">
        </label>
        ${modal.error ? `<div class="error-box">${esc(modal.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal">Отмена</button>
          <button class="btn small primary" type="submit" ${modal.busy ? "disabled" : ""}>${modal.busy ? "Сохраняем…" : "Сохранить"}</button>
        </div>
      </form>
    </div>`;
}

function deleteModalHtml(): string {
  const modal = S.deleteModal;
  if (!modal) return "";
  return `
    <div class="modal-backdrop">
      <div class="modal">
        <div class="modal-head">
          <div><h2>Удалить компьютер?</h2><p>Хост «${esc(modal.name)}» будет отвязан от аккаунта, туннель закроется.</p></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <div class="info-box">Чтобы снова подключить этот компьютер, понадобится новый код привязки. Локальные данные на компьютере не удаляются.</div>
        ${modal.error ? `<div class="error-box" style="margin-top:10px">${esc(modal.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal">Отмена</button>
          <button class="btn small danger" type="button" data-action="delete-confirm" ${modal.busy ? "disabled" : ""}>${modal.busy ? "Удаляем…" : "Удалить"}</button>
        </div>
      </div>
    </div>`;
}

function deleteAgentModalHtml(): string {
  const modal = S.deleteAgentModal;
  if (!modal) return "";
  return `
    <div class="modal-backdrop">
      <div class="modal">
        <div class="modal-head">
          <div><h2>Удалить агента?</h2><p>Агент «${esc(modal.name)}» будет удалён с компьютера в конфигурации OSnova-deck.</p></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        ${modal.error ? `<div class="error-box">${esc(modal.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal">Отмена</button>
          <button class="btn small danger" type="button" data-action="delete-agent-confirm" ${modal.busy ? "disabled" : ""}>${modal.busy ? "Удаляем…" : "Удалить"}</button>
        </div>
      </div>
    </div>`;
}

function newChatModalHtml(): string {
  const modal = S.newChatModal;
  if (!modal) return "";
  return `
    <div class="modal-backdrop">
      <form class="modal" data-form="newchat">
        <div class="modal-head">
          <div><h2>Новый чат</h2><p>Выберите рабочую папку на удалённом компьютере.</p></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <label class="field">
          <span>Папка проекта</span>
          <input id="newchat-cwd" type="text" list="newchat-cwd-list" placeholder="/путь/на/компьютере" value="${esc(modal.cwd)}" spellcheck="false">
          <datalist id="newchat-cwd-list">${modal.options.map(path => `<option value="${esc(path)}"></option>`).join("")}</datalist>
        </label>
        ${modal.options.length ? `<div class="row" style="margin-bottom:12px">${modal.options.slice(0, 8).map(path => `<button class="btn tiny" type="button" data-action="newchat-pick-cwd" data-path="${esc(path)}">${esc(path.length > 38 ? "…" + path.slice(-36) : path)}</button>`).join("")}</div>` : ""}
        ${modal.error ? `<div class="error-box">${esc(modal.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal">Отмена</button>
          <button class="btn small primary" type="submit" ${modal.busy ? "disabled" : ""}>${modal.busy ? "Создаём…" : "Создать чат"}</button>
        </div>
      </form>
    </div>`;
}

function addAgentModalHtml(): string {
  const modal = S.addAgentModal;
  if (!modal) return "";
  return `
    <div class="modal-backdrop">
      <form class="modal" data-form="add-agent">
        <div class="modal-head">
          <div><h2>Свой агент · ${esc(modal.hostName)}</h2><p>Добавьте произвольную команду как CLI-агента на этом компьютере.</p></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <label class="field"><span>Название</span><input id="agent-name" type="text" value="${esc(modal.name)}" placeholder="Например, Мой агент" spellcheck="false"></label>
        <div class="row" style="margin-bottom:14px">
          <label class="field grow" style="margin:0"><span>Тип</span>
            <select id="agent-kind">
              <option value="exec" ${modal.kind === "exec" ? "selected" : ""}>CLI-агент (задачи)</option>
              <option value="acp" ${modal.kind === "acp" ? "selected" : ""}>ACP-агент (чат)</option>
            </select>
          </label>
          <label class="field grow" style="margin:0"><span>Команда</span><input id="agent-command" type="text" value="${esc(modal.command)}" placeholder="например, codex" spellcheck="false"></label>
        </div>
        <label class="field"><span>Аргументы (по одному на строку)</span><textarea id="agent-args" rows="3" spellcheck="false">${esc(modal.args)}</textarea></label>
        <label class="field"><span>Рабочая папка (необязательно)</span><input id="agent-cwd" type="text" value="${esc(modal.cwd)}" placeholder="/путь/на/компьютере" spellcheck="false"></label>
        ${modal.error ? `<div class="error-box">${esc(modal.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal">Отмена</button>
          <button class="btn small primary" type="submit" ${modal.busy ? "disabled" : ""}>${modal.busy ? "Добавляем…" : "Добавить агента"}</button>
        </div>
      </form>
    </div>`;
}

function labelRenameModalHtml(): string {
  const modal = S.labelRenameModal;
  if (!modal) return "";
  const heading = modal.targetType === "project" ? "Переименовать проект" : "Переименовать чат";
  const hint = modal.targetType === "project"
    ? "Оставьте поле пустым, чтобы сбросить название к имени папки."
    : "Оставьте поле пустым, чтобы вернуть исходное название из харнеса.";
  return `
    <div class="modal-backdrop">
      <form class="modal" data-form="label-rename">
        <div class="modal-head">
          <div>
            <h2>${heading}</h2>
            <p>${hint}</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <label class="field"><span>Название</span><input id="label-rename-input" data-input="label-rename-input" type="text" value="${esc(modal.title)}" placeholder="Новое название" spellcheck="false" autofocus></label>
        ${modal.error ? `<div class="error-box">${esc(modal.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal">Отмена</button>
          <button class="btn small primary" type="submit" ${modal.busy ? "disabled" : ""}>${modal.busy ? "Сохраняем…" : "Сохранить"}</button>
        </div>
      </form>
    </div>`;
}

export function renderModal(): void {
  const root = document.getElementById("modal-root");
  if (!root) return;
  let html = "";
  if (S.pairingModal) html = pairingModalHtml();
  else if (S.connectHostModal) html = connectHostModalHtml();
  else if (S.hostAccessModal) html = hostAccessModalHtml();
  else if (S.workspacesModal) html = workspacesModalHtml();
  else if (S.logsModal) html = logsModalHtml();
  else if (S.renameModal) html = renameModalHtml();
  else if (S.deleteModal) html = deleteModalHtml();
  else if (S.deleteAgentModal) html = deleteAgentModalHtml();
  else if (S.newChatModal) html = newChatModalHtml();
  else if (S.addAgentModal) html = addAgentModalHtml();
  else if (S.labelRenameModal) html = labelRenameModalHtml();
  else if (S.createRoomModal) html = createRoomModalHtml();
  else if (S.roomInviteModal) html = roomInviteModalHtml();
  else if (S.roomTaskModal) html = roomTaskModalHtml();
  else if (S.roomRenameModal) html = roomRenameModalHtml();
  else if (S.roomKnowledgeModal) html = roomKnowledgeModalHtml();
  else if (S.roomTeamModal) html = roomTeamModalHtml();
  else if (S.portsModal) html = portsModalHtml();
  else if (S.gitModal) html = gitModalHtml();
  else if (S.handoffModal) html = handoffModalHtml();
  else if (S.guestModal) html = guestModalHtml();
  root.innerHTML = html;
}

export function closeModal(): void {
  S.pairingModal = null;
  S.connectHostModal = null;
  S.hostAccessModal = null;
  S.workspacesModal = null;
  S.logsModal = null;
  S.renameModal = null;
  S.deleteModal = null;
  S.deleteAgentModal = null;
  S.newChatModal = null;
  S.addAgentModal = null;
  S.labelRenameModal = null;
  S.createRoomModal = null;
  S.roomInviteModal = null;
  S.roomTaskModal = null;
  S.roomRenameModal = null;
  S.roomKnowledgeModal = null;
  S.roomTeamModal = null;
  S.portsModal = null;
  S.gitModal = null;
  S.handoffModal = null;
  S.guestModal = null;
  renderModal();
}
