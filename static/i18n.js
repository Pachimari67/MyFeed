(() => {
  const LANGUAGE_KEY = "telegram-feed-ui-language-v1";
  const THEME_KEY = "telegram-feed-ui-theme-v1";

  const ruEn = {
    "Моя лента": "My Feed",
    "Telegram-лента": "Telegram feed",
    "Добавленные каналы": "Added channels",
    "К началу списка каналов": "To the start of the channel list",
    "К концу списка каналов": "To the end of the channel list",
    "К началу": "To start",
    "К концу": "To end",
    "Разделы ленты": "Feed sections",
    "Режим ленты": "Feed mode",
    "Вся лента": "Full Feed",
    "Прочее": "More",
    "Найти": "Search",
    "Выполнить поиск": "Search",
    "Поиск": "Search",
    "Поиск по тексту постов": "Search post text",
    "Сбросить фильтры": "Reset filters",
    "Сбросить фильтры и поиск": "Reset filters and search",
    "Нет фильтров для сброса": "No filters to reset",
    "Фильтр и настройки": "Filter and settings",
    "Фильтры": "Filters",
    "Открыть фильтры": "Open filters",
    "Настройки": "Settings",
    "Открыть настройки": "Open settings",
    "Избранное": "Favorites",
    "Посты избранных каналов": "Posts from favorite channels",
    "Новые посты": "New posts",
    "Непрочитанные посты из всех каналов": "Unread posts from all channels",
    "Сохранённые посты": "Saved posts",
    "Публикации в закладках": "Bookmarked posts",
    "Сохранённые комментарии": "Saved comments",
    "Отмеченные ответы": "Marked replies",
    "Мои комментарии": "My comments",
    "Комментарии, которые вы отправили": "Comments you sent",
    "Лента и аккаунт": "Feed and account",
    "Добавить канал": "Add channel",
    "Подключить новые публикации": "Connect new posts",
    "Бан слов": "Blocked words",
    "Бан по словам": "Block words",
    "Скрывать посты с выбранными словами": "Hide posts containing selected words",
    "Telegram аккаунт": "Telegram account",
    "Телеграмм аккаунт": "Telegram account",
    "Вход и управление профилем": "Sign in and manage profile",
    "Кеш": "Cache",
    "Кэш": "Cache",
    "Просмотр и очистка файлов": "View and clear files",
    "Язык и тема": "Language and theme",
    "Выбрать язык": "Choose language",
    "Язык": "Language",
    "Язык интерфейса": "Interface language",
    "Включить светлую тему": "Enable light theme",
    "Включить тёмную тему": "Enable dark theme",
    "Светлая тема": "Light theme",
    "Тёмная тема": "Dark theme",
    "Фильтры ленты": "Feed filters",
    "Фильтр ленты": "Feed filter",
    "Оставьте только нужные публикации": "Keep only the posts you need",
    "Каналы": "Channels",
    "Тип поста": "Post type",
    "Картинки": "Images",
    "Музыка": "Music",
    "Голосовые": "Voice messages",
    "Голос": "Voice",
    "Файлы": "Files",
    "Опросы": "Polls",
    "Применить фильтры": "Apply filters",
    "Войти в Telegram": "Sign in to Telegram",
    "Авторизоваться в Telegram": "Sign in to Telegram",
    "Введи номер — Telegram пришлёт код в приложение.": "Enter your number and Telegram will send a code to the app.",
    "Номер Telegram": "Telegram number",
    "Получить код": "Get code",
    "Код из Telegram": "Telegram code",
    "Пароль двухэтапной проверки": "Two-step verification password",
    "Подтвердить вход": "Confirm sign in",
    "Выйти из Telegram": "Sign out of Telegram",
    "Ссылки на каналы": "Channel links",
    "Добавить в ленту": "Add to feed",
    "Добавление канала": "Add channel",
    "Слова и фразы через запятую": "Words and phrases separated by commas",
    "Не показывать посты с этими словами и фразами": "Do not show posts containing these words and phrases",
    "Сохранить": "Save",
    "Каналы обработаны": "Channels processed",
    "Добавлено": "Added",
    "Повторные": "Duplicates",
    "Не удалось добавить": "Failed to add",
    "Готово": "Done",
    "Очистить кэш": "Clear cache",
    "Считаем размер…": "Calculating size…",
    "Удалить выбранное": "Delete selected",
    "Видео и GIF": "Videos and GIFs",
    "Остальные файлы": "Other files",
    "Размер не определён": "Size unavailable",
    "Подсчёт не ответил — очистка всё равно доступна.": "Size check did not respond — cleanup is still available.",
    "Вход в Telegram, каналы и закладки удалены не будут.": "Telegram login, channels and bookmarks will not be removed.",
    "Нет": "No",
    "Удалить": "Delete",
    "Сообщение": "Message",
    "Закрыть": "Close",
    "Показать сообщение в ленте": "Show message in feed",
    "Назад к ленте": "Back to feed",
    "Поиск в комментариях": "Search comments",
    "Загружаем комментарии…": "Loading comments…",
    "Загружаем панель комментария": "Loading comment composer",
    "Отменить ответ": "Cancel reply",
    "Выбрать эмодзи": "Choose emoji",
    "Написать сообщение…": "Write a message…",
    "Комментарий": "Comment",
    "Прикрепить файл": "Attach file",
    "Отправить комментарий": "Send comment",
    "Отправить": "Send",
    "Фото или видео": "Photo or video",
    "Документ": "Document",
    "Классические эмодзи": "Classic emoji",
    "Наверх по комментариям": "Scroll to top of comments",
    "Наверх": "Scroll to top",
    "Вернуться к исходному посту": "Return to source post",
    "Просмотр медиа": "Media viewer",
    "Предыдущая фотография": "Previous photo",
    "Следующая фотография": "Next photo",
    "Увеличенная фотография": "Enlarged photo",
    "Загружаем видео": "Loading video",
    "Уменьшить": "Zoom out",
    "Сбросить масштаб": "Reset zoom",
    "Увеличить": "Zoom in",
    "Выключить звук": "Mute",
    "Включить звук": "Unmute",
    "Громкость": "Volume",
    "Воспроизвести": "Play",
    "Пауза": "Pause",
    "Полный экран": "Fullscreen",
    "Скорость воспроизведения": "Playback speed",
    "Точная скорость воспроизведения": "Precise playback speed",
    "Перемотка видео": "Seek video",
    "Пост скрыт": "Post hidden",
    "Вернуть": "Restore",
    "Вернуть скрытый пост": "Restore hidden post",
    "Просмотры": "Views",
    "Скопировать ссылку на пост": "Copy post link",
    "Добавить в закладки": "Add to bookmarks",
    "Убрать из закладок": "Remove from bookmarks",
    "Действия с каналом": "Channel actions",
    "Действия с комментарием": "Comment actions",
    "Действия с профилем": "Profile actions",
    "Показать непрочитанное в этом канале": "Show unread posts in this channel",
    "Открыть канал": "Open channel",
    "Перейти в Telegram": "Open in Telegram",
    "Добавить в избранное": "Add to favorites",
    "Показывать канал в начале списка": "Show channel at the start of the list",
    "Игнор канала": "Ignore channel",
    "Не показывать посты этого канала": "Do not show posts from this channel",
    "Удалить канал": "Remove channel",
    "Убрать канал и его посты из ленты": "Remove the channel and its posts from the feed",
    "Действия с постом": "Post actions",
    "Скрыть пост": "Hide post",
    "Копировать ссылку": "Copy link",
    "Ссылка на обсуждение": "Discussion link",
    "Убрать его из моей ленты": "Remove it from my feed",
    "Комментарии": "Comments",
    "Обсуждение": "Discussion",
    "Сортировать комментарии": "Sort comments",
    "Варианты сортировки": "Sort options",
    "Старые": "Oldest",
    "Новые": "Newest",
    "Сначала старые": "Oldest first",
    "Сначала новые": "Newest first",
    "Популярные": "Popular",
    "Больше реакций": "Most reactions",
    "Открыть комментарии": "Open comments",
    "Комментариев нет": "No comments",
    "Комментарии закрыты": "Comments are closed",
    "Вступите в паблик, чтобы комментировать": "Join the channel to comment",
    "Войдите в Telegram, чтобы комментировать": "Sign in to Telegram to comment",
    "Загрузка": "Loading",
    "Загрузка ленты": "Loading feed",
    "Загрузка сообщения": "Loading message",
    "Изображение из публикации": "Post image",
    "Превью видео": "Video preview",
    "Открыть GIF-анимацию": "Open GIF animation",
    "Открыть видео в плеере": "Open video in player",
    "Открыть и воспроизвести видео": "Open and play video",
    "Скачать видео": "Download video",
    "Скачать GIF": "Download GIF",
    "Скачать аудио": "Download audio",
    "Скачать голосовое сообщение": "Download voice message",
    "Скачивание началось": "Download started",
    "Видео": "Video",
    "Аудио": "Audio",
    "Аудиозапись": "Audio track",
    "Голосовое сообщение": "Voice message",
    "Стикер": "Sticker",
    "Файл": "File",
    "Опрос": "Poll",
    "Опрос завершён": "Poll ended",
    "Розыгрыш": "Giveaway",
    "Событие Telegram": "Telegram event",
    "Открыть в Telegram": "Open in Telegram",
    "Открыть файл в Telegram": "Open file in Telegram",
    "Скачать файл": "Download file",
    "Ссылка скопирована": "Link copied",
    "Не удалось скопировать ссылку": "Could not copy link",
    "Добавлено в закладки": "Added to bookmarks",
    "Убрано из закладок": "Removed from bookmarks",
    "Реакция добавлена": "Reaction added",
    "Реакция убрана": "Reaction removed",
    "Комментарий отправлен": "Comment sent",
    "Комментарий удалён": "Comment deleted",
    "Комментарий сохранён": "Comment saved",
    "Комментарий убран из сохранённых": "Comment removed from saved",
    "Пост возвращён": "Post restored",
    "Что-то пошло не так": "Something went wrong",
    "Медленно": "Slow",
    "Обычно": "Normal",
    "Средне": "Medium",
    "Быстро": "Fast",
    "Очень быстро": "Very fast",
    "Сверхбыстро": "Super fast",
    "Аудиоплеер": "Voice player",
    "Перемотка аудио": "Seek audio",
    "Дата не указана": "Date not specified",
    "Нет добавленных каналов": "No channels added",
    "Переходим к комментарию": "Opening comment",
    "Ищем самый популярный комментарий": "Finding the most popular comment",
    "По этим символам ничего не найдено.": "Nothing found for this query.",
    "У этого поста нет комментариев": "This post has no comments",
    "По этим фильтрам ничего не найдено": "No posts match these filters",
    "Измените текст поиска, каналы или типы постов.": "Change the search text, channels, or post types.",
    "Новых постов пока нет": "No new posts yet",
    "После обновления каналов новые публикации появятся здесь.": "New posts will appear here after channels are refreshed.",
    "В избранных каналах пока нет постов": "No posts from favorite channels yet",
    "Добавьте каналы в избранное через меню у аватарки.": "Add channels to favorites from the avatar menu.",
    "В закладках пока пусто": "Bookmarks are empty",
    "Откройте меню поста и добавьте его в закладки.": "Open the post menu and add it to bookmarks.",
    "Постов пока нет": "No posts yet",
    "Добавьте публичный канал в верхней панели.": "Add a public channel from the top panel.",
    "Видео и GIF": "Video and GIF",
    "Остальные файлы": "Other files",
    "Изображения": "Images",
    "Отмена:": "Undo:",
    "сек.": "sec.",
    "Поставить загрузку на паузу": "Pause loading",
    "Продолжить загрузку": "Resume loading",
    "Видео загружено на сайт": "Video loaded on site",
    "Аудио загружено на сайт": "Audio loaded on site",
    "Голосовое сообщение загружено на сайт": "Voice message loaded on site",
    "Переслано из": "Forwarded from",
    "Ответ на сообщение": "Reply to message",
    "Развернуть": "Expand",
    "Свернуть": "Collapse",
    "Нажмите, чтобы развернуть цитату": "Click to expand quote",
    "Нажмите, чтобы свернуть цитату": "Click to collapse quote",
    "Показать скрытый текст": "Show hidden text",
    "Подтверждённый аккаунт": "Verified account",
    "Эмодзи-статус Telegram": "Telegram emoji status",
    "Голос учтён": "Vote recorded",
    "Открыть исходное видео в Telegram": "Open source video in Telegram",
    "Обложка видео": "Video cover",
    "Открыть видео в Telegram": "Open video in Telegram",
    "Увеличить видео": "Enlarge video",
    "Комментарий без текста": "Comment without text",
    "Удалить этот комментарий?": "Delete this comment?",
    "Ответить": "Reply",
    "Написать ответ на это сообщение": "Write a reply to this message",
    "Копировать текст": "Copy text",
    "Ссылка на публикацию": "Post link",
    "Сохранить публикацию": "Save post",
    "Удалить публикацию из сохранённых": "Remove post from saved",
    "Не удалось скопировать ссылку на пост": "Could not copy post link",
    "Скопировать текст сообщения": "Copy message text",
    "Убрать из сохранённых": "Remove from saved",
    "Сохранить комментарий": "Save comment",
    "Редактировать сообщение": "Edit message",
    "Изменить текст в Telegram": "Edit text in Telegram",
    "Удалить сообщение": "Delete message",
    "Удалить у всех": "Delete for everyone",
    "Скопировать ссылку": "Copy link",
    "Скопировать ссылку на комментарий": "Copy comment link",
    "Перейти на профиль": "Open profile",
    "Профиль недоступен": "Profile unavailable",
    "Telegram не передал ссылку на этот профиль": "Telegram did not provide a profile link",
    "В комментарии нет текста": "The comment has no text",
    "Текст комментария скопирован": "Comment text copied",
    "Ссылка на комментарий недоступна": "Comment link unavailable",
    "Ссылка на комментарий скопирована": "Comment link copied",
    "Изменить сообщение": "Edit message",
    "Комментарий не может быть пустым": "Comment cannot be empty",
    "Комментарий изменён": "Comment updated",
    "В этом обсуждении нельзя отправлять сообщения": "Messages cannot be sent in this discussion",
    "Мои комментарии пока пусты": "No comments from you yet",
    "Сохранённых комментариев пока нет": "No saved comments yet",
    "Удалить свой комментарий": "Delete your comment",
    "Перейти": "Open",
    "Можно прикрепить не больше 10 файлов": "You can attach up to 10 files",
    "Выберите фото или видео": "Choose a photo or video",
    "Этот тип файла запрещён в обсуждении": "This file type is not allowed in the discussion",
    "Файл слишком большой": "File is too large",
    "Закрыть поиск": "Close search",
    "Канал в избранном": "Favorite channel",
    "Закреплённое сообщение": "Pinned message",
    "Канал игнорируется": "Channel is ignored",
    "В избранном": "Favorite",
    "Убрать из избранного": "Remove from favorites",
    "Вернуть канал в обычный список": "Return channel to the regular list",
    "Убрать игнор канала": "Stop ignoring channel",
    "Снова показывать посты этого канала": "Show posts from this channel again",
    "Канал добавлен в избранное": "Channel added to favorites",
    "Канал убран из избранного": "Channel removed from favorites",
    "Канал скрыт из ленты": "Channel hidden from feed",
    "Канал снова показывается в ленте": "Channel is visible in the feed again",
    "Авторизация в Telegram": "Telegram authorization",
    "Авторизоваться в Telegram": "Sign in to Telegram",
    "Нужна авторизация в Telegram": "Telegram sign-in required",
    "Нужна авторизация в Telegram. Откройте настройки и выберите «Telegram-аккаунт».": "Telegram sign-in required. Open Settings and select Telegram account.",
    "Войдите в Telegram через кнопку в окне плюса": "Telegram sign-in required. Open Settings and select Telegram account.",
    "Войдите, чтобы открыть оригинал": "Sign in to open the original",
    "Запрашиваем код…": "Requesting code…",
    "Проверяем…": "Checking…",
    "Добавляем каналы…": "Adding channels…",
    "Код отправлен в Telegram. Введи его ниже.": "The code was sent to Telegram. Enter it below.",
    "Не настроен Telegram API.": "Telegram API is not configured.",
    "Введи пароль двухэтапной проверки Telegram.": "Enter your Telegram two-step verification password.",
    "Готово: Telegram подключён к этой ленте.": "Done: Telegram is connected to this feed.",
    "Вход отключён на этом компьютере.": "Telegram login was disabled on this computer.",
    "Обновление ленты": "Refreshing feed",
    "Лента обновлена": "Feed refreshed",
    "Обновление отменено": "Refresh cancelled",
    "Медиа доступно только в Telegram": "Media is available only in Telegram",
    "Открыть публикацию в Telegram": "Open post in Telegram",
    "Публикация недоступна": "Post unavailable",
    "Telegram больше не показывает содержимое этого поста": "Telegram no longer shows this post's content",
  };

  const enRuExtras = {
    "Slow": "Медленно",
    "Normal": "Обычно",
    "Medium": "Средне",
    "Fast": "Быстро",
    "Very fast": "Очень быстро",
    "Super fast": "Сверхбыстро",
    "Voice player": "Аудиоплеер",
    "Voice message": "Голосовое сообщение",
    "Play": "Воспроизвести",
    "Mute": "Выключить звук",
    "Volume": "Громкость",
    "Speed": "Скорость",
    "Close": "Закрыть",
    "Seek audio": "Перемотка аудио",
  };
  const enRu = Object.fromEntries(Object.entries(ruEn).map(([ru, en]) => [en, ru]));

  const normalizeLanguage = (value) => value === "en" ? "en" : "ru";
  let language = normalizeLanguage(localStorage.getItem(LANGUAGE_KEY));
  let applying = false;

  function translateDynamic(value, targetLanguage) {
    const text = String(value || "");
    if (targetLanguage === "en") {
      let match = text.match(/^(\d+)\s+коммент(?:арий|ария|ариев)$/i);
      if (match) return `${match[1]} comments`;
      match = text.match(/^Найдено\s+(\d+)\s+из\s+(\d+)$/i);
      if (match) return `Found ${match[1]} of ${match[2]}`;
      match = text.match(/^Медиа:\s*(\d+)$/i);
      if (match) return `Media: ${match[1]}`;
      match = text.match(/^Изображение\s+(\d+)\s+из\s+(\d+)$/i);
      if (match) return `Image ${match[1]} of ${match[2]}`;
      match = text.match(/^Открыть фотографию\s+(\d+)\s+из\s+(\d+)$/i);
      if (match) return `Open photo ${match[1]} of ${match[2]}`;
      match = text.match(/^Удалить\s+(.+)$/i);
      if (match) return `Delete ${match[1]}`;
      match = text.match(/^Всего:\s*(.+?)\s*·\s*файлов:\s*(\d+)$/i);
      if (match) return `Total: ${match[1]} · files: ${match[2]}`;
      match = text.match(/^Ответ:\s*(.+)$/i);
      if (match) return `Reply: ${match[1]}`;
      match = text.match(/^Комментарии\s+(\d+)$/i);
      if (match) return `Comments ${match[1]}`;
      match = text.match(/^Открыть фильтры, выбрано:\s*(\d+)$/i);
      if (match) return `Open filters, selected: ${match[1]}`;
      match = text.match(/^Непрочитанных:\s*(\d+)$/i);
      if (match) return `Unread: ${match[1]}`;
      match = text.match(/^(\d+)\s+голос(?:ов|а)?$/i);
      if (match) return `${match[1]} votes`;
      match = text.match(/^Удалено\s+(.+?)\s+кэша$/i);
      if (match) return `${match[1]} of cache removed`;
      match = text.match(/^Убрать файл\s+(.+)$/i);
      if (match) return `Remove file ${match[1]}`;
      match = text.match(/^Добавить\s+(.+)$/i);
      if (match) return `Add ${match[1]}`;
      match = text.match(/^Открыть профиль\s+(.+)$/i);
      if (match) return `Open profile ${match[1]}`;
      match = text.match(/^Ответ:\s*(.+)$/i);
      if (match) return `Reply: ${match[1]}`;
      if (/ · изм\.$/i.test(text)) return text.replace(/ · изм\.$/i, " · edited");
      const monthPairs = [
        ["янв.", "Jan"], ["февр.", "Feb"], ["мар.", "Mar"], ["апр.", "Apr"],
        ["мая", "May"], ["июн.", "Jun"], ["июл.", "Jul"], ["авг.", "Aug"],
        ["сент.", "Sep"], ["окт.", "Oct"], ["нояб.", "Nov"], ["дек.", "Dec"],
      ];
      for (const [ruMonth, enMonth] of monthPairs) {
        if (text.includes(ruMonth)) return text.replace(ruMonth, enMonth);
      }
    } else {
      let match = text.match(/^(\d+)\s+comments$/i);
      if (match) return `${match[1]} комментариев`;
      match = text.match(/^Found\s+(\d+)\s+of\s+(\d+)$/i);
      if (match) return `Найдено ${match[1]} из ${match[2]}`;
      match = text.match(/^Media:\s*(\d+)$/i);
      if (match) return `Медиа: ${match[1]}`;
      match = text.match(/^Image\s+(\d+)\s+of\s+(\d+)$/i);
      if (match) return `Изображение ${match[1]} из ${match[2]}`;
      match = text.match(/^Open photo\s+(\d+)\s+of\s+(\d+)$/i);
      if (match) return `Открыть фотографию ${match[1]} из ${match[2]}`;
      match = text.match(/^Comments\s+(\d+)$/i);
      if (match) return `Комментарии ${match[1]}`;
      match = text.match(/^Open filters, selected:\s*(\d+)$/i);
      if (match) return `Открыть фильтры, выбрано: ${match[1]}`;
      match = text.match(/^Unread:\s*(\d+)$/i);
      if (match) return `Непрочитанных: ${match[1]}`;
      match = text.match(/^(\d+)\s+votes$/i);
      if (match) return `${match[1]} голосов`;
      if (/ · edited$/i.test(text)) return text.replace(/ · edited$/i, " · изм.");
      const monthPairs = [
        ["Jan", "янв."], ["Feb", "февр."], ["Mar", "мар."], ["Apr", "апр."],
        ["May", "мая"], ["Jun", "июн."], ["Jul", "июл."], ["Aug", "авг."],
        ["Sep", "сент."], ["Oct", "окт."], ["Nov", "нояб."], ["Dec", "дек."],
      ];
      for (const [enMonth, ruMonth] of monthPairs) {
        if (text.includes(enMonth)) return text.replace(enMonth, ruMonth);
      }
    }
    return text;
  }

  function translateValue(value, targetLanguage = language) {
    if (!value) return value;
    const source = String(value);
    const leading = source.match(/^\s*/)?.[0] || "";
    const trailing = source.match(/\s*$/)?.[0] || "";
    const clean = source.trim();
    if (!clean) return source;
    const table = targetLanguage === "en" ? ruEn : { ...enRu, ...enRuExtras };
    const translated = table[clean] || translateDynamic(clean, targetLanguage);
    return translated === clean ? source : `${leading}${translated}${trailing}`;
  }

  function shouldSkipText(node) {
    const parent = node.parentElement;
    return !parent || Boolean(parent.closest(
      "script, style, .post-text, .comment-text, .channel-title, .comment-author, .channel-bubble-name, .context-preview, .telegram-rich-text",
    ));
  }

  function apply(root = document.body) {
    if (!root || applying) return;
    applying = true;
    try {
      const visit = (node) => {
        if (node.nodeType === Node.TEXT_NODE) {
          if (!shouldSkipText(node)) {
            const next = translateValue(node.nodeValue);
            if (next !== node.nodeValue) node.nodeValue = next;
          }
          return;
        }
        if (!(node instanceof Element)) return;
        if (node.matches("script, style")) return;
        for (const attribute of ["aria-label", "title", "placeholder"]) {
          if (!node.hasAttribute(attribute)) continue;
          const value = node.getAttribute(attribute);
          const next = translateValue(value);
          if (next !== value) node.setAttribute(attribute, next);
        }
        for (const child of node.childNodes) visit(child);
      };
      visit(root);
      document.documentElement.lang = language;
    } finally {
      applying = false;
    }
  }

  function setLanguage(nextLanguage) {
    language = normalizeLanguage(nextLanguage);
    localStorage.setItem(LANGUAGE_KEY, language);
    apply(document.body);
    syncDesktopLanguage();
    document.dispatchEvent(new CustomEvent("feed-language-change", { detail: { language } }));
  }

  function syncDesktopLanguage() {
    document.title = language === "en" ? "My Feed" : "Моя лента";
    fetch("/api/ui/language", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ language }),
    }).catch(() => {});
  }

  function syncDesktopTheme(nextTheme = document.documentElement.dataset.theme) {
    const theme = nextTheme === "light" ? "light" : "dark";
    const favicon = document.querySelector("#appFavicon");
    if (favicon) favicon.href = `/static/app-icon-${theme}.svg?v=feed-tab-plane-803`;
    fetch("/api/ui/theme", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ theme }),
    }).catch(() => {});
  }

  const preferredTheme = localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = preferredTheme;

  const pendingTranslationRoots = new Set();
  let translationFrame = null;
  function queueApply(node) {
    if (!node) return;
    pendingTranslationRoots.add(node);
    if (translationFrame !== null) return;
    translationFrame = requestAnimationFrame(() => {
      translationFrame = null;
      const roots = [...pendingTranslationRoots];
      pendingTranslationRoots.clear();
      for (const root of roots) apply(root);
    });
  }

  const observer = new MutationObserver((records) => {
    if (applying) return;
    for (const record of records) {
      if (record.type === "characterData" || record.type === "attributes") queueApply(record.target);
      for (const node of record.addedNodes || []) queueApply(node);
    }
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["aria-label", "title", "placeholder"],
  });

  window.feedI18n = {
    get language() { return language; },
    get theme() { return document.documentElement.dataset.theme || "dark"; },
    setLanguage,
    syncDesktopTheme,
    t: (value) => translateValue(value),
    apply,
    LANGUAGE_KEY,
    THEME_KEY,
  };
  apply(document.body);
  syncDesktopLanguage();
  syncDesktopTheme(preferredTheme);
})();
