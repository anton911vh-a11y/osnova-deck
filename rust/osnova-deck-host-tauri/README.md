# OSnova-deck Host (Tauri v2)

Лёгкая нативная оболочка для **OSnova-deck Host** на **Tauri v2** поверх Rust-ядра `rust/osnova-deck-host` (переиспользует готовый UI из `apps/host-desktop/dist/renderer`).

## Преимущество над Electron
- **Electron (`OSnova-deck-Host`):** ~117–124 МБ установщик, ~150+ МБ RAM.
- **Tauri v2 (`osnova-deck-host-tauri`):** ~8–15 МБ установщик, системный WebView, минимальное потребление RAM.

## Сборка
```bash
# 1. Собрать фронтенд (если ещё не собран)
npm run build -w @osnova-deck/host-desktop

# 2. Собрать Tauri release-бинарник
cd rust/osnova-deck-host-tauri
cargo build --release
```

## Что уже подключено
- Системный трей (`Открыть OSnova-deck Host`, `Выйти`) и сворачивание в трей при закрытии окна.
- Tauri-команды: `state_get`, `host_rename`, `workspace_remove`, `host_unpair`, `settings_update`, `logs_open_folder`, `app_quit`.
- Общий конфиг `~/.osnova-deck/config.json` (атомарная запись с правами `0600`).

## Демон и состояние туннеля

При запуске оболочка ищет бинарник `osnova-deck-host` рядом со своим исполняемым файлом. Для локальной разработки на macOS и Linux можно собрать демон командой `cargo build --release --manifest-path rust/osnova-deck-host/Cargo.toml` из корня проекта.

Статус «online» появляется после подтверждения соединения от Relay. Окно показывает последние 200 строк stderr текущего запуска демона. При переименовании хоста и удалении рабочей папки оболочка останавливает свой демон перед чтением и записью конфигурации.
