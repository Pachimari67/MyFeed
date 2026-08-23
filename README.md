<p align="center">
  <img src="logo.png" alt="My Feed logo" width="96">
</p>

![My Feed preview](preview.png)

## English

My Feed is a local feed for public Telegram channels with posts, media, reactions, and comments. The interface supports English and Russian, as well as dark and light themes.

### Requirements

- Windows 10 or Windows 11
- Python 3.10 or newer
- Internet connection

When installing Python, enable **Add Python to PATH**.

### Quick start

1. Download and extract the project folder.
2. Double-click `start.bat`.
3. On the first launch, wait while the local environment and required libraries are installed.
4. Find the My Feed icon in the Windows system tray.
5. Double-click the icon or open <http://myfeed.local:8000>.

If the local address does not open, use <http://localhost:8000>.

The application creates its database and cache automatically. Add public channels through the website settings using links such as `https://t.me/channel_name`.

### Optional Telegram account

Public channels can be read without signing in. A Telegram account is required for additional features such as posting comments and accessing some media.

1. Obtain your own `api_id` and `api_hash` from Telegram.
2. Copy `telegram_api.example.json` and rename the copy to `telegram_api.json`.
3. Replace the example values with your credentials.
4. Start My Feed and sign in to Telegram from the website settings.

### Closing the application

Right-click the My Feed icon in the system tray and select **Quit**.

---

## Русский

«Моя лента» — локальная лента публичных Telegram-каналов с постами, медиа, реакциями и комментариями. Интерфейс поддерживает русский и английский языки, а также тёмную и светлую темы.

### Требования

- Windows 10 или Windows 11
- Python 3.10 или новее
- Подключение к интернету

При установке Python включите пункт **Add Python to PATH**.

### Быстрый запуск

1. Скачайте и распакуйте папку проекта.
2. Дважды нажмите `start.bat`.
3. При первом запуске дождитесь создания локального окружения и установки библиотек.
4. Найдите значок «Моя лента» в системном трее Windows.
5. Дважды нажмите значок либо откройте <http://myfeed.local:8000>.

Если локальный адрес не открылся, используйте <http://localhost:8000>.

Программа автоматически создаёт базу и кэш. Добавляйте публичные каналы через настройки сайта ссылками вида `https://t.me/channel_name`.

### Необязательный вход в Telegram

Публичные каналы можно читать без входа. Telegram-аккаунт понадобится для дополнительных возможностей, включая отправку комментариев и доступ к некоторым медиа.

1. Получите собственные `api_id` и `api_hash` в Telegram.
2. Создайте копию `telegram_api.example.json` с именем `telegram_api.json`.
3. Замените пример своими данными.
4. Запустите «Мою ленту» и войдите в Telegram через настройки сайта.

### Завершение работы

Нажмите правой кнопкой мыши значок «Моя лента» в системном трее и выберите **«Завершить»**.
