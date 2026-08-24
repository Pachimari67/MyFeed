const state = {
  activeTab: "all",
  selectedChannelId: null,
  filterChannelIds: new Set(),
  mediaFilters: new Set(),
  searchQuery: "",
  bannedWords: [],
  channels: [],
  channelIdsByUsername: new Map(),
  feeds: {
    all: { posts: [], cursor: null, hasMore: true, loading: false, generation: 0, virtual: null, cacheKey: null, cacheReady: false, excludedCount: 0, visited: false, autoLoadArmed: true },
    new: { posts: [], cursor: null, hasMore: true, loading: false, generation: 0, virtual: null, cacheKey: null, cacheReady: false, excludedCount: 0, visited: false, autoLoadArmed: true },
    channel_favorites: { posts: [], cursor: null, hasMore: true, loading: false, generation: 0, virtual: null, cacheKey: null, cacheReady: false, excludedCount: 0, visited: false, autoLoadArmed: true },
    bookmarks: { posts: [], cursor: null, hasMore: true, loading: false, generation: 0, virtual: null, cacheKey: null, cacheReady: false, excludedCount: 0, visited: false, autoLoadArmed: true },
  },
};

// A browser may advertise a desktop-sized viewport on a phone.  Keep a
// reliable CSS hook for touch devices independent of that viewport width.
document.documentElement.classList.toggle("touch-device", navigator.maxTouchPoints > 0);
const TOUCH_OPTIMIZED_LAYOUT = navigator.maxTouchPoints > 0
  || window.matchMedia("(pointer: coarse), (max-width: 620px)").matches;

const FILTER_STORAGE_KEY = "telegram-feed-filters-v1";
const ALLOWED_MEDIA_FILTERS = new Set(["photo", "video", "gif", "music", "voice", "file", "poll"]);
// Keep fetching complete feed pages, but do not build all of their heavy
// media players and Telegram emoji nodes at once on a phone. The remaining
// cached cards are mounted by the existing virtual scroller as they approach
// the viewport.
const VIRTUAL_POST_LIMIT = TOUCH_OPTIMIZED_LAYOUT ? 10 : 15;
// Replace only a small part of the mounted window while scrolling. Rebuilding
// the whole 10/15-card window at a boundary causes a visible main-thread stall
// on media-heavy posts.
const VIRTUAL_POST_STEP = TOUCH_OPTIMIZED_LAYOUT ? 3 : 5;
const POST_CARD_GAP = 14;
const COMMENT_PREVIEW_CACHE_LIMIT = 200;
const COMMENT_PREVIEW_CONCURRENCY = TOUCH_OPTIMIZED_LAYOUT ? 2 : 3;
const FEED_PAGE_SIZE = 40;
const COMMENTS_PAGE_SIZE = 50;
const MOBILE_COMMENTS_RENDER_BATCH = 80;

function visibleViewportBounds() {
  const viewport = window.visualViewport;
  const left = Number(viewport?.offsetLeft || 0);
  const top = Number(viewport?.offsetTop || 0);
  const width = Number(viewport?.width || window.innerWidth);
  const height = Number(viewport?.height || window.innerHeight);
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function syncVisualViewportVariables() {
  const viewport = visibleViewportBounds();
  const root = document.documentElement;
  if (root.classList.contains("theme-layout-stable")) return;
  root.style.setProperty("--visual-viewport-width", `${Math.round(viewport.width)}px`);
  root.style.setProperty("--visual-viewport-height", `${Math.round(viewport.height)}px`);
  root.style.setProperty("--visual-viewport-left", `${Math.round(viewport.left)}px`);
  root.style.setProperty("--visual-viewport-top", `${Math.round(viewport.top)}px`);
  root.style.setProperty("--visual-viewport-center-x", `${Math.round(viewport.left + viewport.width / 2)}px`);
}

syncVisualViewportVariables();
window.visualViewport?.addEventListener("resize", syncVisualViewportVariables, { passive: true });
window.visualViewport?.addEventListener("scroll", syncVisualViewportVariables, { passive: true });
const VIDEO_AUDIO_STORAGE_KEY = "telegram-feed-video-audio-v1";
const OWN_COMMENT_STORAGE_KEY = "telegram-feed-own-comments-v1";
const SAVED_COMMENT_STORAGE_KEY = "telegram-feed-saved-comments-v1";
const COMMENT_HISTORY_STORAGE_KEY = "telegram-feed-comment-history-v1";
const SHARED_STATE_MIGRATION_KEY = "telegram-feed-shared-state-v1";
const FEED_SESSION_STORAGE_KEY = "telegram-feed-session-v1";
const POST_FEED_TABS = new Set(["all", "new", "channel_favorites", "bookmarks"]);
const STORED_COMMENT_TABS = new Set(["saved_comments", "comment_history"]);
const PERSISTED_FEED_TABS = new Set([...POST_FEED_TABS, ...STORED_COMMENT_TABS]);

try {
  const savedFilters = JSON.parse(localStorage.getItem(FILTER_STORAGE_KEY) || "{}");
  state.filterChannelIds = new Set(
    (savedFilters.channelIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0),
  );
  state.mediaFilters = new Set(
    (savedFilters.mediaTypes || []).filter((type) => ALLOWED_MEDIA_FILTERS.has(type)),
  );
  state.searchQuery = typeof savedFilters.search === "string"
    ? savedFilters.search.trim().slice(0, 200)
    : "";
  state.bannedWords = normalizeBannedWords(savedFilters.bannedWords);
} catch (_) {}

try {
  const savedSession = JSON.parse(localStorage.getItem(FEED_SESSION_STORAGE_KEY) || "{}");
  if (PERSISTED_FEED_TABS.has(savedSession.tab)) state.activeTab = savedSession.tab;
  const selectedChannelId = Number(savedSession.selectedChannelId);
  state.selectedChannelId = Number.isInteger(selectedChannelId) && selectedChannelId > 0
    ? selectedChannelId
    : null;
  // A per-channel "new posts" view is temporary.  Restoring its hidden
  // channel scope on the next page load made the global "All new" tab omit
  // unread posts from every other channel.
  if (state.activeTab === "new" && state.selectedChannelId) {
    state.selectedChannelId = null;
  }
} catch (_) {}

if ("scrollRestoration" in history) history.scrollRestoration = "manual";

let viewObserver = null;
let loadMoreObserver = null;
let mediaLoadObserver = null;
let commentVideoPlaybackObserver = null;
let commentsScrollbarHideTimer = null;
let commentsEmojiScrollbarHideTimer = null;
let filterScrollbarHideTimer = null;
let filterChannelScrollbarHideTimer = null;
let loadMoreFrame = null;
let virtualWindowFrame = null;
let cardResizeObserver = null;
let commentPreviewObserver = null;
let commentsLoadMoreObserver = null;
let commentNavigationInProgress = false;
let commentNavigationFinishTimer = null;
let viewerAutoplayRecoveryHandler = null;
let viewerAutoplayRetryTimer = null;
const telegramEmojiMetadata = new Map();
let telegramLottieLoaderPromise = null;
let telegramEmojiHydrationObserver = null;
let telegramEmojiAnimationObserver = null;
let telegramTgsStickerHydrationObserver = null;
let commentPreviewActive = 0;
const viewTimers = new Map();
const commentPreviewCache = new Map();
const commentPreviewRequests = new Map();
const commentPreviewQueue = [];
let metadataRefreshTimer = null;
let postPreviewState = null;
let postPreviewLoadRequest = 0;
let commentsState = null;
let commentsClosing = false;
let commentsPageScrollY = 0;
let storedCommentNavigationRequest = 0;
let commentsAfterCloseCallbacks = [];
let commentComposerAttachments = [];
let commentComposerCapabilities = null;
let commentComposerNoticeHideTimer = null;
const ownCommentIdsByPost = new Map();
let savedCommentRecords = [];
let commentHistoryRecords = [];
let viewEasterCount = 0;
let sahurEasterActive = false;
let feedRefreshRunning = false;
let feedRefreshController = null;
let viewEasterDecayTimer = null;
let viewEasterTarget = null;
let initialFeedSkeletonActive = false;
let feedSkeletonTab = null;
let holdInitialFeedSkeleton = true;
let commentsHistoryActive = false;
let commentsSearchHistoryActive = false;
let lastMouseBackPressAt = 0;
let lastPageScrollAt = 0;
let activeVoiceAudio = null;
let voiceTopPlayer = null;
let channelContextChannel = null;
let postContextTarget = null;
let pendingHiddenPostUndo = null;
let postHideUndoTimer = null;
let postHideUndoInterval = null;
let channelLongPressTimer = null;
let suppressChannelSelectionUntil = 0;
let commentContextComment = null;
let commentContextRequest = 0;
let commentLongPressTimer = null;
let commentComposerReply = null;
let commentProfileUrl = "";
let suppressCommentContextClickUntil = 0;
let suppressCommentAvatarClickUntil = 0;
let suppressCommentInteractionUntil = 0;
let sharedClientStateReady = false;
let sharedClientStateTimer = null;
let cacheStorageState = null;
let channelFeedRefresh = null;
const channelAvatarDoubleTaps = new Map();
let filterMenuCloseTimer = null;
let filterMenuOpenFrame = null;
let themeTransitionRequest = 0;

try {
  const storedOwnComments = JSON.parse(localStorage.getItem(OWN_COMMENT_STORAGE_KEY) || "{}");
  for (const [postId, ids] of Object.entries(storedOwnComments)) {
    const normalizedIds = (Array.isArray(ids) ? ids : [])
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0);
    if (normalizedIds.length) ownCommentIdsByPost.set(Number(postId), new Set(normalizedIds));
  }
} catch (_) {}

function loadStoredCommentRecords(key) {
  try {
    const records = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(records)
      ? records.filter((record) => record && record.key && record.post && record.comment).slice(0, 300)
      : [];
  } catch (_) {
    return [];
  }
}

savedCommentRecords = loadStoredCommentRecords(SAVED_COMMENT_STORAGE_KEY);
commentHistoryRecords = loadStoredCommentRecords(COMMENT_HISTORY_STORAGE_KEY);

const postList = document.querySelector("#postList");
const feedLayout = document.querySelector(".layout");
const feedStickyHeader = document.querySelector(".feed-sticky-header");
const statusBox = document.querySelector("#status");
const modalBackdrop = document.querySelector("#modalBackdrop");
const channelUrlInput = document.querySelector("#channelUrl");
const formError = document.querySelector("#formError");
const addChannelButton = document.querySelector("#addChannelButton");
const telegramLoginButton = document.querySelector("#telegramLoginButton");
const telegramLoginButtonText = document.querySelector("#telegramLoginButtonText");
const telegramAccountSummary = document.querySelector("#telegramAccountSummary");
const telegramAccountName = document.querySelector("#telegramAccountName");
const telegramAuthPanel = document.querySelector("#telegramAuthPanel");
const telegramAuthHint = document.querySelector("#telegramAuthHint");
const telegramAuthPhone = document.querySelector("#telegramAuthPhone");
const telegramAuthSendCode = document.querySelector("#telegramAuthSendCode");
const telegramAuthCodeBlock = document.querySelector("#telegramAuthCodeBlock");
const telegramAuthCode = document.querySelector("#telegramAuthCode");
const telegramAuthPasswordBlock = document.querySelector("#telegramAuthPasswordBlock");
const telegramAuthPassword = document.querySelector("#telegramAuthPassword");
const telegramAuthVerify = document.querySelector("#telegramAuthVerify");
const telegramAuthLogout = document.querySelector("#telegramAuthLogout");
const batchSummaryBackdrop = document.querySelector("#batchSummaryBackdrop");
const batchSummaryAdded = document.querySelector("#batchSummaryAdded");
const batchSummaryDuplicates = document.querySelector("#batchSummaryDuplicates");
const batchSummaryFailed = document.querySelector("#batchSummaryFailed");
const batchSummaryClose = document.querySelector("#batchSummaryClose");
const filterButton = document.querySelector("#filterButton");
const filterCount = document.querySelector("#filterCount");
const filterMenu = document.querySelector("#filterMenu");
const filterBackdrop = document.querySelector("#filterBackdrop");
const filterChannelList = document.querySelector("#filterChannelList");
const filterApply = document.querySelector("#filterApply");
const filterReset = document.querySelector("#filterReset");
const filterSearch = document.querySelector("#filterSearch");
const filterSearchRow = document.querySelector("#feedFilterSearchRow");
const filterSearchIcon = document.querySelector(".feed-filter-search-icon");
const filterBanWords = document.querySelector("#filterBanWords");
const filterWordBanButton = document.querySelector("#filterWordBanButton");
const filterWordBanCount = document.querySelector("#filterWordBanCount");
const wordBanBackdrop = document.querySelector("#wordBanBackdrop");
const wordBanForm = document.querySelector("#wordBanForm");
const wordBanSave = document.querySelector("#wordBanSave");
filterSearch.value = state.searchQuery;
function syncFilterSearchSubmitState() {
  filterSearchIcon.disabled = !filterSearch.value.trim();
  filterSearchRow.classList.toggle("search-applied", Boolean(state.searchQuery));
}
syncFilterSearchSubmitState();
const feedSentinel = document.querySelector("#feedSentinel");
const channelStrip = document.querySelector("#channelStrip");
const moreMenuToggle = document.querySelector("#moreMenuToggle");
const moreMenu = document.querySelector("#moreMenu");
const moreMenuAuthTitle = document.querySelector("#moreMenuAuthTitle");
const settingsToggle = document.querySelector("#settingsToggle");
const settingsBanCount = document.querySelector("#settingsBanCount");
const settingsMenu = document.querySelector("#settingsMenu");
const settingsLanguageToggle = document.querySelector("#settingsLanguageToggle");
const settingsThemeToggle = document.querySelector("#settingsThemeToggle");
const channelStripSection = document.querySelector(".channel-strip-section");
const channelStripPrev = document.querySelector("#channelStripPrev");
const channelStripNext = document.querySelector("#channelStripNext");
const channelContextMenu = document.querySelector("#channelContextMenu");
const channelContextNew = document.querySelector("#channelContextNew");
const channelContextOpen = document.querySelector("#channelContextOpen");
const channelContextFavorite = document.querySelector("#channelContextFavorite");
const channelContextIgnore = document.querySelector("#channelContextIgnore");
const channelContextRemove = document.querySelector("#channelContextRemove");
const postContextMenu = document.querySelector("#postContextMenu");
const postContextHide = document.querySelector("#postContextHide");
const postContextCopyLink = document.querySelector("#postContextCopyLink");
const postContextFavorite = document.querySelector("#postContextFavorite");
const postContextFavoriteTitle = document.querySelector("#postContextFavoriteTitle");
const postContextFavoriteHint = document.querySelector("#postContextFavoriteHint");
const postContextCopyDiscussion = document.querySelector("#postContextCopyDiscussion");
const cacheDialogBackdrop = document.querySelector("#cacheDialogBackdrop");
const cacheDialogHint = document.querySelector("#cacheDialogHint");
const cacheCategoryList = document.querySelector("#cacheCategoryList");
const cacheDialogCancel = document.querySelector("#cacheDialogCancel");
const cacheDialogConfirm = document.querySelector("#cacheDialogConfirm");
const postPreviewBackdrop = document.querySelector("#postPreviewBackdrop");
const postPreviewContent = document.querySelector("#postPreviewContent");
const postPreviewClose = document.querySelector("#postPreviewClose");
const postPreviewShow = document.querySelector("#postPreviewShow");
const commentsBackdrop = document.querySelector("#commentsBackdrop");
const commentsChannelAvatarImage = document.querySelector("#commentsChannelAvatarImage");
const commentsChannelAvatarFallback = document.querySelector("#commentsChannelAvatarFallback");
const commentsTitle = document.querySelector("#commentsTitle");
const commentsSummary = document.querySelector("#commentsSummary");
const commentsClose = document.querySelector("#commentsClose");
const commentsSort = document.querySelector("#commentsSort");
const commentsSortMenu = document.querySelector("#commentsSortMenu");
const commentsSortDismissLayer = document.querySelector("#commentsSortDismissLayer");
const commentsSortOptions = [...commentsSortMenu.querySelectorAll("[data-comment-sort]")];
const commentsSearch = document.querySelector("#commentsSearch");
const commentsSearchRow = document.querySelector("#commentsSearchRow");
const commentsSearchToggle = document.querySelector("#commentsSearchToggle");
const commentsSearchDismissLayer = document.querySelector("#commentsSearchDismissLayer");
const commentsHeader = document.querySelector(".comments-header");
const commentsHeaderIdentity = document.querySelector(".comments-header-identity");
const commentsDialog = document.querySelector(".comments-dialog");
const commentsStatus = document.querySelector("#commentsStatus");
const commentsList = document.querySelector("#commentsList");
const commentsComposer = document.querySelector("#commentsComposer");
const commentsComposerSkeleton = document.querySelector("#commentsComposerSkeleton");
const commentsComposerNotice = document.querySelector("#commentsComposerNotice");
const commentsComposerReply = document.querySelector("#commentsComposerReply");
const commentsComposerReplyAuthor = document.querySelector("#commentsComposerReplyAuthor");
const commentsComposerReplyText = document.querySelector("#commentsComposerReplyText");
const commentsComposerReplyCancel = document.querySelector("#commentsComposerReplyCancel");
const commentsComposerText = document.querySelector("#commentsComposerText");
const commentsComposerFiles = document.querySelector("#commentsComposerFiles");
const commentsComposerSend = document.querySelector("#commentsComposerSend");
const commentsAttachToggle = document.querySelector("#commentsAttachToggle");
const commentsComposerAccount = document.querySelector("#commentsComposerAccount");
const commentsComposerAccountAvatar = document.querySelector("#commentsComposerAccountAvatar");
const commentsComposerAccountFallback = document.querySelector("#commentsComposerAccountFallback");
const commentsAttachMenu = document.querySelector("#commentsAttachMenu");
const commentsAttachOptions = [...commentsAttachMenu.querySelectorAll("[data-comment-attach]")];
const commentsEmojiToggle = document.querySelector("#commentsEmojiToggle");
const commentsEmojiMenu = document.querySelector("#commentsEmojiMenu");
const commentsMediaInput = document.querySelector("#commentsMediaInput");
const commentsDocumentInput = document.querySelector("#commentsDocumentInput");
const commentContextMenu = document.querySelector("#commentContextMenu");
const commentProfileMenu = document.querySelector("#commentProfileMenu");
const photoViewer = document.querySelector("#photoViewer");
const photoViewerStage = document.querySelector("#photoViewerStage");
const photoViewerTransform = document.querySelector("#photoViewerTransform");
const photoViewerLoading = document.querySelector("#photoViewerLoading");
const photoViewerImage = document.querySelector("#photoViewerImage");
photoViewerImage.referrerPolicy = "no-referrer";
const photoViewerVideo = document.querySelector("#photoViewerVideo");
photoViewerVideo.dataset.sharedAudio = "true";
const photoViewerScale = document.querySelector("#photoViewerScale");
const photoViewerPrev = document.querySelector("#photoViewerPrev");
const photoViewerNext = document.querySelector("#photoViewerNext");
const photoViewerZoomControls = document.querySelector("#photoViewerZoomControls");
const viewerVideoControls = document.querySelector("#viewerVideoControls");
const viewerVideoPlay = document.querySelector("#viewerVideoPlay");
const viewerVideoMute = document.querySelector("#viewerVideoMute");
const viewerVideoVolume = document.querySelector("#viewerVideoVolume");
const viewerVideoFullscreen = document.querySelector("#viewerVideoFullscreen");
const viewerVideoSeek = document.querySelector("#viewerVideoSeek");
const viewerVideoCurrent = document.querySelector("#viewerVideoCurrent");
const viewerVideoRemaining = document.querySelector("#viewerVideoRemaining");
const viewerSpeedToggle = document.querySelector("#viewerSpeedToggle");
const viewerSpeedMenu = document.querySelector("#viewerSpeedMenu");
const viewerSpeedRange = document.querySelector("#viewerSpeedRange");
const viewerSpeedValue = document.querySelector("#viewerSpeedValue");
const scrollTopButton = document.querySelector("#scrollTopButton");
const feedReplyReturnButton = document.querySelector("#feedReplyReturnButton");
const commentsScrollTopButton = document.querySelector("#commentsScrollTopButton");
const toastNotice = document.querySelector("#toastNotice");
const postHideUndo = document.querySelector("#postHideUndo");
const postHideUndoButton = document.querySelector("#postHideUndoButton");
const postHideUndoSeconds = document.querySelector("#postHideUndoSeconds");
let viewerControlsTimer = null;
let viewerChromeTimer = null;
let viewerFullscreenTransition = false;
let viewerFullscreenRecoveryTimer = null;
let viewerOrientationTimer = null;
let toastNoticeTimer = null;
let telegramAuthRetryTimer = null;
let scrollTopDismissed = false;
let scrollTopDismissTimer = null;
let scrollTopNudging = false;
let dismissScrollTopAfterNudge = false;
let feedReplyReturnNavigation = null;
let commentsScrollTopDismissed = false;
let commentsScrollTopDismissTimer = null;
let commentsScrollTopNudging = false;
let dismissCommentsScrollTopAfterNudge = false;

const TOAST_ICON_SVGS = Object.freeze({
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.2 4.2L19 7"/></svg>',
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 14.5 14.5 9m-7.2 8.4-1.1 1.1a3.1 3.1 0 0 1-4.4-4.4l3.5-3.5A3.1 3.1 0 0 1 9.7 10m4.6 4a3.1 3.1 0 0 0 4.4-.6l3.5-3.5a3.1 3.1 0 0 0-4.4-4.4l-1.1 1.1"/></svg>',
  bookmark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 3.5h11v17L12 17l-5.5 3.5z"/></svg>',
  note: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3.5h14v17H5zM8 8h8M8 12h8M8 16h5"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5M18.2 9A7 7 0 0 0 6.7 6.6L4 9m16 6-2.7 2.4A7 7 0 0 1 5.8 15"/></svg>',
  sort: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14m0 0-3-3m3 3 3-3M16 19V5m0 0-3 3m3-3 3 3"/></svg>',
  download: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m0 0-4-4m4 4 4-4M5 20h14"/></svg>',
  reaction: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20s-7-4.2-7-10a4 4 0 0 1 7-2.7A4 4 0 0 1 19 10c0 5.8-7 10-7 10Z"/></svg>',
  comment: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v12H9l-5 4zM8 9h8M8 13h5"/></svg>',
  attachment: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 12 5.8-5.8a3 3 0 1 1 4.2 4.2l-8.1 8.1a5 5 0 0 1-7.1-7.1l8-8"/></svg>',
  trash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 3h6l1 4H8zM7 7l1 14h8l1-14M10 11v6M14 11v6"/></svg>',
  restore: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4m0 0h5M4.5 4.5A9 9 0 1 1 3 15"/></svg>',
  hidden: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18M10.6 6.8A9.8 9.8 0 0 1 12 6.7c6.1 0 9.8 5.3 9.8 5.3a17.4 17.4 0 0 1-3.1 3.3M14.6 14.7a3.8 3.8 0 0 1-5.3-5.3M6.1 7.2A18.7 18.7 0 0 0 2.2 12s3.7 5.3 9.8 5.3c.8 0 1.6-.1 2.3-.3"/></svg>',
  cache: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 6c0-1.7 3.1-3 7-3s7 1.3 7 3-3.1 3-7 3-7-1.3-7-3Zm0 0v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6"/></svg>',
  error: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 2.8 20h18.4zM12 9v5M12 17.5v.1"/></svg>',
});

function toastIconKind(message) {
  const text = String(message ?? "").toLocaleLowerCase("ru");
  if (/не удалось|нельзя|недоступ|запрещ|слишком|не может|нет текста|не больше|ошиб|failed|error/.test(text)) return "error";
  if (/ссыл|скопир|копир/.test(text)) return "copy";
  if (/заклад|сохран/.test(text)) return "bookmark";
  if (/замет|note/.test(text)) return "note";
  if (/реакц|голос/.test(text)) return "reaction";
  if (/скачив|загруз/.test(text)) return "download";
  if (/кэш|cache/.test(text)) return "cache";
  if (/сначала|популярн|сортир/.test(text)) return "sort";
  if (/обнов/.test(text)) return "refresh";
  if (/прикреп|файл|фото|видео/.test(text)) return "attachment";
  if (/коммент/.test(text) && /отправ|измен/.test(text)) return "comment";
  if (/возвращ|вернут/.test(text)) return "restore";
  if (/скрыт/.test(text)) return "hidden";
  if (/удал|убран/.test(text)) return "trash";
  return "check";
}

function setToastContent(message, iconKind = "") {
  if (!toastNotice) return;
  const kind = iconKind || toastIconKind(message);
  const icon = document.createElement("span");
  icon.className = "toast-notice-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = TOAST_ICON_SVGS[kind] || TOAST_ICON_SVGS.check;
  const copy = document.createElement("span");
  copy.className = "toast-notice-copy";
  copy.textContent = String(message ?? "");
  toastNotice.replaceChildren(icon, copy);
  toastNotice.dataset.toastKind = kind;
}

function showToast(message, _preserveLegacyEffect = false, iconKind = "") {
  if (!toastNotice) return;
  if (toastNoticeTimer) clearTimeout(toastNoticeTimer);
  const localizedMessage = window.feedI18n?.t?.(String(message ?? "")) || message;
  setToastContent(localizedMessage, iconKind);
  toastNotice.classList.add("visible");
  toastNoticeTimer = setTimeout(() => {
    toastNotice.classList.remove("visible");
  }, 2200);
}

function getSavedVideoAudio() {
  try {
    const saved = JSON.parse(localStorage.getItem(VIDEO_AUDIO_STORAGE_KEY) || "{}");
    const volume = Number(saved.volume);
    return {
      volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 0.1,
      muted: Boolean(saved.muted),
    };
  } catch (_) {
    return { volume: 0.1, muted: false };
  }
}

function saveVideoAudio() {
  if (photoZoom.isAnimation) return;
  saveSharedAudioSettings(photoViewerVideo);
}

function persistFeedSession() {
  try {
    localStorage.setItem(FEED_SESSION_STORAGE_KEY, JSON.stringify({
      tab: state.activeTab,
      selectedChannelId: state.selectedChannelId,
    }));
  } catch (_) {}
}

function scrollFeedToStart(tab = state.activeTab) {
  const moveToStart = () => {
    if (state.activeTab !== tab) return;
    window.scrollTo({ top: 0, behavior: "auto" });
  };
  moveToStart();
  requestAnimationFrame(moveToStart);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    cache: "no-store",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  if (!response.ok) {
    let message = "Что-то пошло не так";
    try {
      const body = await response.json();
      message = body.detail || message;
    } catch (_) {}
    if (response.status === 401 && /Telegram/i.test(String(message))) {
      message = "Нужна авторизация в Telegram. Откройте настройки и выберите «Telegram-аккаунт».";
    }
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  if (response.status === 204) return null;
  return response.json();
}

function activeChannelIds() {
  if (state.selectedChannelId) return [state.selectedChannelId];
  return [...state.filterChannelIds];
}

function hasScopedFeedSource({ includeMediaFilters = false } = {}) {
  return Boolean(
    state.selectedChannelId
    || state.filterChannelIds.size
    || state.searchQuery
    || (includeMediaFilters && state.mediaFilters.size),
  );
}

function clearScopedFeedSource({ clearMediaFilters = false } = {}) {
  const changed = hasScopedFeedSource({ includeMediaFilters: clearMediaFilters });
  state.selectedChannelId = null;
  state.filterChannelIds.clear();
  state.searchQuery = "";
  filterSearch.value = "";
  syncFilterSearchSubmitState();
  if (clearMediaFilters) state.mediaFilters.clear();
  filterSearch.blur();
  return changed;
}

function normalizeBannedWords(value) {
  const words = [];
  const known = new Set();
  for (const source of String(value || "").split(/[,;\r\n]+/)) {
    const word = source.trim().toLowerCase();
    if (!word || word.length > 80 || known.has(word)) continue;
    known.add(word);
    words.push(word);
    if (words.length >= 50) break;
  }
  return words;
}

function serializeOwnCommentIds() {
  const value = {};
  for (const [postId, ids] of ownCommentIdsByPost) {
    if (ids.size) value[String(postId)] = [...ids].slice(-200);
  }
  return value;
}

function mergeCommentHistoryRecords(...sources) {
  const records = new Map();
  for (const source of sources) {
    for (const record of Array.isArray(source) ? source : []) {
      if (!record?.key || !record.post || !record.comment) continue;
      const previous = records.get(record.key);
      const previousTime = Date.parse(previous?.saved_at || "") || 0;
      const nextTime = Date.parse(record.saved_at || "") || 0;
      if (!previous || nextTime >= previousTime) records.set(record.key, record);
    }
  }
  return [...records.values()]
    .sort((first, second) => (Date.parse(second.saved_at || "") || 0) - (Date.parse(first.saved_at || "") || 0))
    .slice(0, 300);
}

function mergeOwnCommentIds(remoteValue = {}) {
  const merged = serializeOwnCommentIds();
  for (const [postId, ids] of Object.entries(remoteValue || {})) {
    const known = new Set(merged[postId] || []);
    for (const id of Array.isArray(ids) ? ids : []) {
      const normalizedId = Number(id);
      if (Number.isInteger(normalizedId) && normalizedId > 0) known.add(normalizedId);
    }
    if (known.size) merged[postId] = [...known].slice(-200);
  }
  return merged;
}

function applySharedOwnCommentIds(value = {}) {
  ownCommentIdsByPost.clear();
  for (const [postId, ids] of Object.entries(value || {})) {
    const normalizedPostId = Number(postId);
    const normalizedIds = (Array.isArray(ids) ? ids : [])
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0);
    if (normalizedPostId > 0 && normalizedIds.length) {
      ownCommentIdsByPost.set(normalizedPostId, new Set(normalizedIds));
    }
  }
}

function sharedClientStatePayload() {
  return {
    banned_words: state.bannedWords,
    comment_history: commentHistoryRecords.slice(0, 300),
    own_comment_ids: serializeOwnCommentIds(),
  };
}

function persistSharedClientStateSoon() {
  if (!sharedClientStateReady) return;
  clearTimeout(sharedClientStateTimer);
  sharedClientStateTimer = setTimeout(() => {
    void api("/api/shared-client-state", {
      method: "PUT",
      body: JSON.stringify(sharedClientStatePayload()),
    }).catch(() => {});
  }, 180);
}

async function syncSharedClientState() {
  try {
    const remote = await api("/api/shared-client-state");
    const migrated = localStorage.getItem(SHARED_STATE_MIGRATION_KEY) === "1";
    const remoteWords = normalizeBannedWords(remote.banned_words);
    state.bannedWords = migrated
      ? remoteWords
      : normalizeBannedWords([...state.bannedWords, ...remoteWords].join(","));
    commentHistoryRecords = mergeCommentHistoryRecords(
      commentHistoryRecords,
      remote.comment_history,
    );
    applySharedOwnCommentIds(mergeOwnCommentIds(remote.own_comment_ids));
    persistFilterState();
    persistStoredCommentRecords(COMMENT_HISTORY_STORAGE_KEY, commentHistoryRecords);
    persistOwnCommentIds();
    sharedClientStateReady = true;
    if (!migrated) {
      await api("/api/shared-client-state", {
        method: "PUT",
        body: JSON.stringify(sharedClientStatePayload()),
      });
      localStorage.setItem(SHARED_STATE_MIGRATION_KEY, "1");
    }
  } catch (_) {
    // Keep the browser copy usable while the local server is temporarily busy.
    sharedClientStateReady = true;
  }
}

function hasActiveFilters() {
  return state.filterChannelIds.size > 0
    || state.mediaFilters.size > 0
    || Boolean(state.searchQuery);
}

function appendFeedFilters(parameters) {
  for (const channelId of activeChannelIds()) {
    parameters.append("channel_ids", String(channelId));
  }
  for (const mediaType of state.mediaFilters) {
    parameters.append("media_types", mediaType);
  }
  if (state.searchQuery) parameters.set("search", state.searchQuery);
  if (state.bannedWords.length) {
    parameters.set("exclude_words", state.bannedWords.join(","));
  }
  if (state.selectedChannelId) parameters.set("include_ignored", "true");
}

function currentFeedCacheKey() {
  return JSON.stringify({
    channels: activeChannelIds().map(Number).sort((first, second) => first - second),
    media: [...state.mediaFilters].sort(),
    search: state.searchQuery,
    excluded: state.bannedWords,
    includeIgnored: Boolean(state.selectedChannelId),
  });
}

function persistFilterState() {
  try {
    localStorage.setItem(FILTER_STORAGE_KEY, JSON.stringify({
      channelIds: [...state.filterChannelIds],
      mediaTypes: [...state.mediaFilters],
      search: state.searchQuery,
      bannedWords: state.bannedWords,
    }));
  } catch (_) {}
  persistFeedSession();
}

function updateWordBanControl() {
  const wordCount = state.bannedWords.length;
  const blockedCount = currentSettingsBanCount();
  filterWordBanButton.classList.toggle("has-words", wordCount > 0);
  filterWordBanCount.textContent = blockedCount > 999 ? "999+" : String(blockedCount);
  filterWordBanCount.classList.toggle("hidden", blockedCount === 0);
  updateSettingsBanCount();
}

function currentSettingsBanCount() {
  const feed = POST_FEED_TABS.has(state.activeTab) ? state.feeds[state.activeTab] : null;
  const matchesCurrentScope = Boolean(
    feed?.cacheReady
    && feed.cacheKey === currentFeedCacheKey(),
  );
  return state.bannedWords.length && matchesCurrentScope
    ? Math.max(0, Number(feed.excludedCount) || 0)
    : 0;
}

function updateSettingsBanCount() {
  if (!settingsBanCount || !settingsToggle) return;
  const count = currentSettingsBanCount();
  filterWordBanCount.textContent = count > 999 ? "999+" : String(count);
  filterWordBanCount.classList.toggle("hidden", count === 0);
  settingsBanCount.textContent = count > 999 ? "999+" : String(count);
  settingsBanCount.classList.toggle("hidden", count === 0);
  const label = count > 0
    ? `Открыть настройки, скрыто постов: ${count}`
    : "Открыть настройки";
  settingsToggle.title = count > 0 ? `Настройки · скрыто ${count}` : "Настройки";
  settingsToggle.setAttribute("aria-label", label);
}

function updateFilterResetControl(selectedCount) {
  const draftChanged = filterSearch.value.trim() !== state.searchQuery;
  const canReset = selectedCount > 0 || draftChanged;
  filterReset.classList.remove("hidden");
  filterReset.classList.toggle("can-reset", canReset);
  filterReset.disabled = !canReset;
  filterReset.setAttribute("aria-label", canReset ? "Сбросить фильтры и поиск" : "Нет фильтров для сброса");
}

function updateFilterButton() {
  const selectedCount = state.filterChannelIds.size
    + state.mediaFilters.size
    + (state.searchQuery ? 1 : 0);
  filterButton.classList.remove("active");
  filterButton.classList.toggle("has-filters", selectedCount > 0);
  filterButton.classList.remove("hidden");
  filterButton.setAttribute(
    "aria-label",
    selectedCount ? `Открыть фильтры, выбрано: ${selectedCount}` : "Открыть фильтры",
  );
  updateFilterResetControl(selectedCount);
  filterCount.textContent = selectedCount > 99 ? "99+" : String(selectedCount);
  filterCount.classList.toggle("hidden", selectedCount === 0);
  updateWordBanControl();
}

function renderFilterChannelOptions() {
  const selected = new Set(state.filterChannelIds);
  destroyTelegramEmojiAnimations(filterChannelList);
  filterChannelList.replaceChildren();
  if (!state.channels.length) {
    const empty = document.createElement("span");
    empty.className = "filter-hint";
    empty.textContent = "Нет добавленных каналов";
    filterChannelList.append(empty);
    return;
  }
  for (const channel of state.channels) {
    const option = document.createElement("label");
    option.className = "filter-option";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = String(channel.id);
    checkbox.checked = selected.has(channel.id);
    checkbox.dataset.channelFilter = "";
    const title = document.createElement("span");
    renderTelegramIdentityName(title, channel.title, channel);
    option.append(checkbox, title);
    filterChannelList.append(option);
  }
}

function positionFilterMenu() {
  if (filterMenu.classList.contains("hidden")) return;
  const viewport = visibleViewportBounds();
  const buttonRect = filterButton.getBoundingClientRect();
  const menuWidth = filterMenu.offsetWidth;
  const menuHeight = filterMenu.offsetHeight;
  const feedRect = document.querySelector(".feed-column")?.getBoundingClientRect();
  const alignedRight = Math.min(viewport.right - 10, feedRect?.right ?? buttonRect.right);
  const left = Math.max(viewport.left + 10, alignedRight - menuWidth);
  let top = buttonRect.bottom + 10;
  let placement = "below";
  if (top + menuHeight > viewport.bottom - 10) {
    top = Math.max(viewport.top + 10, buttonRect.top - menuHeight - 10);
    placement = "above";
  }
  filterMenu.dataset.placement = placement;
  filterMenu.style.left = `${left}px`;
  filterMenu.style.top = `${top}px`;
}

function openFilterMenu() {
  if (filterMenuCloseTimer) {
    clearTimeout(filterMenuCloseTimer);
    filterMenuCloseTimer = null;
  }
  if (filterMenuOpenFrame) cancelAnimationFrame(filterMenuOpenFrame);
  closeMoreMenu();
  closeSettingsMenu();
  renderFilterChannelOptions();
  for (const checkbox of filterMenu.querySelectorAll("[data-media-filter]")) {
    checkbox.checked = state.mediaFilters.has(checkbox.value);
  }
  filterMenu.classList.add("filter-menu-collapsed");
  filterBackdrop.classList.remove("hidden");
  filterMenu.classList.remove("hidden");
  filterButton.setAttribute("aria-expanded", "true");
  positionFilterMenu();
  void filterMenu.offsetWidth;
  filterMenuOpenFrame = requestAnimationFrame(() => {
    filterMenuOpenFrame = null;
    filterMenu.classList.remove("filter-menu-collapsed");
  });
}

function closeFilterMenu() {
  if (filterMenu.classList.contains("hidden")) {
    filterBackdrop.classList.add("hidden");
    filterButton.setAttribute("aria-expanded", "false");
    return;
  }
  if (filterMenuOpenFrame) {
    cancelAnimationFrame(filterMenuOpenFrame);
    filterMenuOpenFrame = null;
  }
  if (filterMenuCloseTimer) clearTimeout(filterMenuCloseTimer);
  filterButton.setAttribute("aria-expanded", "false");
  filterMenu.classList.add("filter-menu-collapsed");

  const finishClose = () => {
    filterMenuCloseTimer = null;
    if (filterButton.getAttribute("aria-expanded") === "true") return;
    filterMenu.classList.add("hidden");
    filterBackdrop.classList.add("hidden");
  };
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    finishClose();
    return;
  }
  filterMenuCloseTimer = setTimeout(finishClose, 230);
}

async function applyFilters() {
  state.selectedChannelId = null;
  state.filterChannelIds = new Set(
    [...filterMenu.querySelectorAll("[data-channel-filter]:checked")].map((item) => Number(item.value)),
  );
  state.mediaFilters = new Set(
    [...filterMenu.querySelectorAll("[data-media-filter]:checked")].map((item) => item.value),
  );
  state.searchQuery = filterSearch.value.trim().slice(0, 200);
  syncFilterSearchSubmitState();
  persistFilterState();
  updateFilterButton();
  updateFeedTabAppearance();
  closeFilterMenu();
  await Promise.all([
    loadChannels(),
    loadPosts(state.activeTab, { reset: true }),
  ]);
  rearmLoadMoreTrigger();
}

async function applyFilterSearch() {
  state.selectedChannelId = null;
  state.filterChannelIds.clear();
  state.mediaFilters.clear();
  state.searchQuery = filterSearch.value.trim().slice(0, 200);
  syncFilterSearchSubmitState();
  state.activeTab = "all";
  persistFilterState();
  persistFeedSession();
  updateFilterButton();
  updateFeedTabAppearance();
  closeMoreMenu();
  await Promise.all([
    loadChannels(),
    loadPosts("all", { reset: true }),
  ]);
  rearmLoadMoreTrigger();
}

function openWordBanMenu() {
  closeFilterMenu();
  closeSettingsMenu();
  filterBanWords.value = state.bannedWords.join(", ");
  wordBanBackdrop.classList.remove("hidden");
  setTimeout(() => filterBanWords.focus(), 30);
}

function closeWordBanMenu() {
  wordBanBackdrop.classList.add("hidden");
}

async function saveBannedWords() {
  state.bannedWords = normalizeBannedWords(filterBanWords.value);
  filterBanWords.value = state.bannedWords.join(", ");
  persistFilterState();
  persistSharedClientStateSoon();
  updateFilterButton();
  closeWordBanMenu();
  if (!POST_FEED_TABS.has(state.activeTab)) return;
  await Promise.all([
    loadChannels(),
    loadPosts(state.activeTab, { reset: true }),
  ]);
  rearmLoadMoreTrigger();
}

function parseTelegramPostLink(value) {
  try {
    const url = new URL(value);
    if (!["t.me", "www.t.me", "telegram.me", "www.telegram.me"].includes(url.hostname.toLowerCase())) {
      return null;
    }
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0]?.toLowerCase() === "s") parts.shift();
    if (parts.length < 2 || !/^\d+$/.test(parts[1])) return null;
    return { username: parts[0], telegramPostId: Number(parts[1]) };
  } catch (_) {
    return null;
  }
}

function openPostPreview(resolved) {
  postPreviewState = resolved;
  releaseDeferredMedia(postPreviewContent);
  postPreviewContent.replaceChildren(createPost(resolved.post));
  postPreviewContent.removeAttribute("aria-busy");
  postPreviewContent.scrollTop = 0;
  postPreviewShow.disabled = false;
  observeCommentPreviews([...postPreviewContent.querySelectorAll(".post-card")]);
  postPreviewBackdrop.classList.remove("hidden");
  document.body.classList.add("post-preview-open");
}

function showPostPreviewSkeleton() {
  postPreviewState = null;
  unobserveCommentPreviews(postPreviewContent);
  releaseDeferredMedia(postPreviewContent);
  const skeleton = document.createElement("section");
  skeleton.className = "feed-skeleton post-preview-skeleton";
  skeleton.setAttribute("aria-label", "Загрузка сообщения");
  skeleton.append(createInitialPostSkeleton("media", { hasReactions: true }));
  postPreviewContent.replaceChildren(skeleton);
  postPreviewContent.setAttribute("aria-busy", "true");
  postPreviewContent.scrollTop = 0;
  postPreviewShow.disabled = true;
  postPreviewBackdrop.classList.remove("hidden");
  document.body.classList.add("post-preview-open");
}

function closePostPreview() {
  postPreviewLoadRequest += 1;
  postPreviewContent.querySelectorAll("audio, video").forEach((media) => media.pause());
  unobserveCommentPreviews(postPreviewContent);
  releaseDeferredMedia(postPreviewContent);
  postPreviewBackdrop.classList.add("hidden");
  postPreviewContent.replaceChildren();
  postPreviewContent.removeAttribute("aria-busy");
  postPreviewShow.disabled = false;
  postPreviewState = null;
  document.body.classList.remove("post-preview-open");
}

function highlightFeedPostCard(card) {
  if (!card) return;
  card.classList.remove("local-target");
  void card.offsetWidth;
  card.classList.add("local-target");
  setTimeout(() => card.classList.remove("local-target"), 2600);
}

function focusFeedPostCard(card) {
  if (!card) return Promise.resolve(false);
  return new Promise((resolve) => {
    const cardRect = card.getBoundingClientRect();
    const needsScroll = cardRect.top < 0 || cardRect.bottom > window.innerHeight;
    if (!needsScroll) {
      requestAnimationFrame(() => {
        highlightFeedPostCard(card);
        resolve(true);
      });
      return;
    }
    let completed = false;
    let fallbackTimer = null;
    const finishScroll = () => {
      if (completed) return;
      completed = true;
      window.removeEventListener("scrollend", finishScroll);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      highlightFeedPostCard(card);
      resolve(true);
    };
    window.addEventListener("scrollend", finishScroll, { once: true });
    card.scrollIntoView({ behavior: "smooth", block: "center" });
    fallbackTimer = setTimeout(finishScroll, 1200);
  });
}

function snapshotFeedForReplyReturn(feed) {
  const virtual = feed?.virtual;
  return {
    ...feed,
    posts: [...(feed?.posts || [])],
    loading: false,
    virtual: virtual
      ? { ...virtual, heights: new Map(virtual.heights || []) }
      : null,
  };
}

function captureReplyReturnSource(block) {
  const sourceCard = block?.closest?.(".post-card");
  const sourcePostId = Number(sourceCard?.dataset.postId);
  const sourceFeed = state.feeds[state.activeTab];
  if (
    !sourceCard
    || !postList.contains(sourceCard)
    || !sourcePostId
    || !POST_FEED_TABS.has(state.activeTab)
    || !sourceFeed?.posts.some((post) => Number(post.id) === sourcePostId)
  ) return null;
  const viewport = visibleViewportBounds();
  return {
    sourcePostId,
    sourceTab: state.activeTab,
    sourceOffset: sourceCard.getBoundingClientRect().top - viewport.top,
    selectedChannelId: state.selectedChannelId,
    filterChannelIds: [...state.filterChannelIds],
    mediaFilters: [...state.mediaFilters],
    searchQuery: state.searchQuery,
    feed: snapshotFeedForReplyReturn(sourceFeed),
  };
}

function clearFeedReplyReturnNavigation() {
  feedReplyReturnNavigation = null;
  feedReplyReturnButton?.classList.remove("visible");
}

function activateFeedReplyReturnNavigation(source, targetPostId) {
  const normalizedTargetId = Number(targetPostId);
  if (!source || !normalizedTargetId || normalizedTargetId === Number(source.sourcePostId)) {
    clearFeedReplyReturnNavigation();
    return;
  }
  feedReplyReturnNavigation = {
    ...source,
    targetPostId: normalizedTargetId,
    targetWasVisible: false,
  };
  feedReplyReturnButton?.classList.remove("visible");
  syncFeedReplyReturnButton();
  requestAnimationFrame(updateFeedReplyReturnButton);
}

function renderFeedWindowAroundPost(feed, postId) {
  const previousVirtual = feed?.virtual;
  const previousHeights = new Map(previousVirtual?.heights || []);
  const previousEstimate = Number(previousVirtual?.estimatedHeight) || 460;
  resetVirtualFeed(feed);
  const virtual = ensureVirtualFeedState(feed);
  virtual.heights = previousHeights;
  virtual.estimatedHeight = previousEstimate;

  const postIndex = Math.max(0, feed.posts.findIndex((post) => Number(post.id) === Number(postId)));
  const windowSize = Math.min(VIRTUAL_POST_LIMIT, feed.posts.length);
  const start = Math.max(0, Math.min(
    postIndex - Math.floor(windowSize / 2),
    feed.posts.length - windowSize,
  ));
  const end = start + windowSize;
  virtual.start = start;
  virtual.end = end;
  virtual.topHeight = 0;
  virtual.bottomHeight = 0;
  for (let index = 0; index < start; index += 1) virtual.topHeight += postVirtualHeight(feed, index);
  for (let index = end; index < feed.posts.length; index += 1) virtual.bottomHeight += postVirtualHeight(feed, index);
  const { bottom } = virtualSpacers();
  insertVirtualRange(feed, start, end, bottom);
  updateVirtualSpacers(feed);
  return postList.querySelector(`[data-post-id="${Number(postId)}"]`);
}

function returnToReplySourcePost() {
  const navigation = feedReplyReturnNavigation;
  if (!navigation) return;
  clearFeedReplyReturnNavigation();

  const outgoingFeed = state.feeds[state.activeTab];
  if (outgoingFeed) {
    outgoingFeed.generation += 1;
    outgoingFeed.loading = false;
  }
  state.activeTab = navigation.sourceTab;
  state.selectedChannelId = navigation.selectedChannelId;
  state.filterChannelIds = new Set(navigation.filterChannelIds);
  state.mediaFilters = new Set(navigation.mediaFilters);
  state.searchQuery = navigation.searchQuery;
  filterSearch.value = navigation.searchQuery;
  syncFilterSearchSubmitState();
  persistFilterState();
  persistFeedSession();
  updateFilterButton();
  updateFeedTabAppearance();

  const feed = state.feeds[navigation.sourceTab];
  const currentGeneration = Number(feed?.generation) || 0;
  Object.assign(feed, navigation.feed, {
    posts: [...navigation.feed.posts],
    loading: false,
    generation: Math.max(currentGeneration, Number(navigation.feed.generation) || 0) + 1,
    virtual: navigation.feed.virtual
      ? { ...navigation.feed.virtual, heights: new Map(navigation.feed.virtual.heights || []) }
      : null,
  });
  stopViewTracking();
  statusBox.classList.add("hidden");
  const sourceCard = renderFeedWindowAroundPost(feed, navigation.sourcePostId);
  startViewTracking();
  rearmLoadMoreTrigger();
  syncFeedScrollTopButton();
  void loadChannels();

  const alignSource = () => {
    const card = postList.querySelector(`[data-post-id="${Number(navigation.sourcePostId)}"]`) || sourceCard;
    if (!card?.isConnected) return;
    const viewport = visibleViewportBounds();
    const cardTop = card.getBoundingClientRect().top;
    window.scrollTo({
      top: Math.max(0, window.scrollY + cardTop - viewport.top - navigation.sourceOffset),
      behavior: "auto",
    });
    requestAnimationFrame(() => highlightFeedPostCard(card));
  };
  requestAnimationFrame(() => requestAnimationFrame(alignSource));
}

async function showResolvedPostInFeed(resolved, { preserveFilters = false } = {}) {
  if (!resolved) return;
  closePostPreview();

  if (preserveFilters) {
    // A reply is only a temporary jump to another post. It must not turn the
    // referenced channel into the active feed or discard the user's filters.
    state.selectedChannelId = null;
  } else {
    state.selectedChannelId = resolved.channel_id;
    state.filterChannelIds.clear();
    state.mediaFilters.clear();
    state.searchQuery = "";
    filterSearch.value = "";
    syncFilterSearchSubmitState();
    persistFilterState();
  }
  updateFilterButton();
  state.activeTab = "all";
  persistFeedSession();
  updateFeedTabAppearance();

  const feed = state.feeds.all;
  feed.generation += 1;
  feed.posts = [...resolved.items];
  feed.cursor = resolved.next_cursor;
  feed.hasMore = Boolean(resolved.next_cursor);
  feed.loading = false;
  stopViewTracking();
  resetVirtualFeed(feed);
  statusBox.classList.add("hidden");
  startViewTracking();
  appendPosts(resolved.items);

  await loadChannels();
  const card = postList.querySelector(`[data-post-id="${resolved.id}"]`);
  if (!card) return;
  await focusFeedPostCard(card);
  rearmLoadMoreTrigger();
  return card;
}

async function showPostPreviewInFeed() {
  await showResolvedPostInFeed(postPreviewState);
}

async function openLocalContextPost(event, url, block) {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  // Android can emit a click on a link immediately after a finger scroll.
  // Do not turn that accidental tap into a post-preview dialog.
  if (event.detail > 0 && performance.now() - lastPageScrollAt < 550) {
    event.preventDefault();
    return;
  }
  const target = parseTelegramPostLink(url);
  if (!target || !state.channelIdsByUsername.has(target.username.toLowerCase())) return;

  event.preventDefault();
  const requestId = ++postPreviewLoadRequest;
  showPostPreviewSkeleton();
  try {
    const resolved = await api(
      `/api/posts/resolve/${encodeURIComponent(target.username)}/${target.telegramPostId}`,
    );
    if (requestId !== postPreviewLoadRequest) return;
    if (!resolved.local) {
      closePostPreview();
      window.open(url, "_blank", "noopener");
      return;
    }
    openPostPreview(resolved);
  } catch (error) {
    if (requestId !== postPreviewLoadRequest) return;
    closePostPreview();
    alert(error.message);
  }
}

async function openLocalReplyPost(event, url, block) {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  if (event.detail > 0 && performance.now() - lastPageScrollAt < 550) {
    event.preventDefault();
    return;
  }
  const target = parseTelegramPostLink(url);
  if (!target || !state.channelIdsByUsername.has(target.username.toLowerCase())) return;

  event.preventDefault();
  const returnSource = captureReplyReturnSource(block);
  const loadedPost = Object.values(state.feeds)
    .flatMap((feed) => feed?.posts || [])
    .find((post) => (
      Number(post?.telegram_post_id) === target.telegramPostId
      && String(post?.channel?.username || "").toLowerCase() === target.username.toLowerCase()
    ));
  const loadedCard = loadedPost
    ? postList.querySelector(`[data-post-id="${loadedPost.id}"]`)
    : null;
  if (loadedCard) {
    await focusFeedPostCard(loadedCard);
    activateFeedReplyReturnNavigation(returnSource, loadedPost.id);
    return;
  }

  const requestId = ++postPreviewLoadRequest;
  block.classList.add("loading");
  try {
    const resolved = await api(
      `/api/posts/resolve/${encodeURIComponent(target.username)}/${target.telegramPostId}`,
    );
    if (requestId !== postPreviewLoadRequest) return;
    if (!resolved.local) {
      window.open(url, "_blank", "noopener");
      return;
    }
    const targetCard = await showResolvedPostInFeed(resolved, { preserveFilters: true });
    if (targetCard) activateFeedReplyReturnNavigation(returnSource, resolved.id);
  } catch (error) {
    if (requestId === postPreviewLoadRequest) showToast(error.message || "Не удалось перейти к сообщению");
  } finally {
    block.classList.remove("loading");
  }
}

function configureContextLink(block, url) {
  block.href = url;
  block.target = "_blank";
  block.rel = "noopener noreferrer";
  block.addEventListener("click", (event) => openLocalContextPost(event, url, block));
}

function configureReplyContextLink(block, url) {
  block.href = url;
  block.target = "_blank";
  block.rel = "noopener noreferrer";
  // A reply preview inside a post is a direct navigation control.  Mobile
  // browsers synthesize a contextmenu event after a long press; if it bubbles
  // to the post card, the card's own actions menu opens instead.  Keep both a
  // tap and a hold confined to the reply preview without affecting comment
  // reply gestures elsewhere.
  block.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  block.addEventListener("click", (event) => openLocalReplyPost(event, url, block));
}

function formatDate(value) {
  if (!value) return "Дата не указана";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Дата не указана";
  return new Intl.DateTimeFormat(window.feedI18n?.language === "en" ? "en" : "ru", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function formatCommentDate(value) {
  return formatDate(value);
}

function formatTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("ru", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function renderLinkedText(container, text) {
  const linkPattern = /(https?:\/\/[^\s<]+|www\.[^\s<]+|t\.me\/[A-Za-z0-9_+/?=&.%#-]+)/gi;
  let position = 0;

  for (const match of text.matchAll(linkPattern)) {
    container.append(document.createTextNode(text.slice(position, match.index)));
    let label = match[0];
    let trailing = "";
    while (/[.,!?;:)\]}>»]$/.test(label)) {
      trailing = label.slice(-1) + trailing;
      label = label.slice(0, -1);
    }

    const link = document.createElement("a");
    link.href = /^https?:\/\//i.test(label) ? label : `https://${label}`;
    link.textContent = label;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    container.append(link, document.createTextNode(trailing));
    position = match.index + match[0].length;
  }

  container.append(document.createTextNode(text.slice(position)));
}

function linkifyTextNodes(container) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.parentElement?.closest("a, code, pre")) nodes.push(node);
  }
  for (const node of nodes) {
    const replacement = document.createDocumentFragment();
    renderLinkedText(replacement, node.textContent || "");
    node.replaceWith(replacement);
  }
}

function highlightSearchMatches(container, query) {
  const searchTerm = String(query || "").trim();
  if (!searchTerm || !(container instanceof Element)) return;
  const escaped = searchTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(escaped, "giu");
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.parentElement?.closest("mark, script, style, textarea")) nodes.push(node);
  }
  for (const node of nodes) {
    const value = node.nodeValue || "";
    pattern.lastIndex = 0;
    if (!pattern.test(value)) continue;
    pattern.lastIndex = 0;
    const fragment = document.createDocumentFragment();
    let position = 0;
    for (const match of value.matchAll(pattern)) {
      const index = Number(match.index || 0);
      fragment.append(document.createTextNode(value.slice(position, index)));
      const mark = document.createElement("mark");
      mark.className = "search-highlight";
      mark.textContent = match[0];
      fragment.append(mark);
      position = index + match[0].length;
    }
    fragment.append(document.createTextNode(value.slice(position)));
    node.replaceWith(fragment);
  }
}

function fetchTelegramEmoji(emojiId) {
  if (!telegramEmojiMetadata.has(emojiId)) {
    const request = api(`/api/telegram-emoji/${encodeURIComponent(emojiId)}`)
      .catch((error) => {
        telegramEmojiMetadata.delete(emojiId);
        throw error;
      });
    telegramEmojiMetadata.set(emojiId, request);
  }
  return telegramEmojiMetadata.get(emojiId);
}

function clearCustomEmojiLoading(placeholder) {
  placeholder.classList.remove("loading", "reaction-emoji-loading");
}

function retryCustomEmoji(placeholder) {
  clearCustomEmojiLoading(placeholder);
  delete placeholder.dataset.emojiLoading;
  const retryCount = Number(placeholder.dataset.emojiRetryCount || 0);
  if (retryCount >= 2) return;
  placeholder.dataset.emojiRetryCount = String(retryCount + 1);
  setTimeout(() => {
    if (!placeholder.isConnected || placeholder.classList.contains("loaded")) return;
    hydrateCustomEmojis(placeholder.parentElement || placeholder);
  }, 650 * (retryCount + 1));
}

function customEmojiFallbackIsReady(media) {
  if (media instanceof HTMLImageElement) return media.complete;
  if (media instanceof HTMLVideoElement) return media.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
  return false;
}

function watchCustomEmojiFallback(placeholder) {
  const fallback = placeholder.querySelector(":scope > img, :scope > video");
  // Keep the loader active until the real custom emoji is ready. Showing the
  // standard Unicode fallback early put a red question mark behind the TGS.
  placeholder.classList.add("loading");
  if (!fallback) return;
}

function loadTelegramLottiePlayer() {
  if (window.lottie?.loadAnimation) return Promise.resolve(window.lottie);
  if (telegramLottieLoaderPromise) return telegramLottieLoaderPromise;
  telegramLottieLoaderPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "/static/lottie_light.min.js?v=5.13.0";
    script.async = true;
    script.dataset.telegramLottie = "true";
    script.addEventListener("load", () => {
      if (window.lottie?.loadAnimation) resolve(window.lottie);
      else reject(new Error("Lottie player did not start"));
    }, { once: true });
    script.addEventListener("error", () => reject(new Error("Lottie player did not load")), { once: true });
    document.head.append(script);
  }).catch((error) => {
    telegramLottieLoaderPromise = null;
    throw error;
  });
  return telegramLottieLoaderPromise;
}

async function fetchTelegramTgsAnimation(source) {
  const response = await fetch(source, { credentials: "same-origin" });
  if (!response.ok) throw new Error(`TGS ${response.status}`);
  const payload = await response.arrayBuffer();
  const bytes = new Uint8Array(payload);
  let text = "";
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    if (!("DecompressionStream" in window)) throw new Error("TGS is not supported by this browser");
    const stream = new Blob([payload]).stream().pipeThrough(new DecompressionStream("gzip"));
    text = await new Response(stream).text();
  } else {
    text = new TextDecoder().decode(bytes);
  }
  return JSON.parse(text);
}

function normalizeTelegramTgsAnimation(animationData) {
  // Telegram may strip default Lottie properties to make TGS files smaller.
  // lottie-web expects those properties to exist and otherwise leaves an
  // empty SVG while its frame counter continues to advance.
  const property = (value, fallback) => {
    const result = value && typeof value === "object"
      ? value
      : { k: Array.isArray(fallback) ? [...fallback] : fallback };
    if (result.a == null) result.a = 0;
    if (result.a && typeof fallback === "number") {
      for (const keyframe of (result.k || [])) {
        if (typeof keyframe?.s === "number") keyframe.s = [keyframe.s];
        if (typeof keyframe?.e === "number") keyframe.e = [keyframe.e];
      }
    }
    return result;
  };
  const normalizeBezierShape = (shape) => {
    if (!shape || typeof shape !== "object" || !Array.isArray(shape.v)) return;
    const pointCount = shape.v.length;
    const tangent = (value) => Array.isArray(value) && value.length >= 2 ? value : [0, 0];
    shape.i = Array.from({ length: pointCount }, (_, index) => tangent(shape.i?.[index]));
    shape.o = Array.from({ length: pointCount }, (_, index) => tangent(shape.o?.[index]));
    if (shape.c == null) shape.c = false;
  };
  const pathProperty = (value) => {
    const result = property(value, { i: [], o: [], v: [], c: false });
    if (result.a) {
      for (const keyframe of (result.k || [])) {
        for (const endpoint of [keyframe?.s, keyframe?.e]) {
          if (Array.isArray(endpoint)) endpoint.forEach(normalizeBezierShape);
          else normalizeBezierShape(endpoint);
        }
      }
    } else {
      normalizeBezierShape(result.k);
    }
    return result;
  };
  const normalizeShapes = (items = []) => {
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      if (item.nm == null) item.nm = "";
      if (item.ty === "gr") {
        if (item.np == null) item.np = item.it?.length || 0;
        normalizeShapes(item.it);
      } else if (item.ty === "sh") {
        if (item.d == null) item.d = 1;
        item.ks = pathProperty(item.ks);
      } else if (item.ty === "fl") {
        item.c = property(item.c, [0, 0, 0]);
        item.o = property(item.o, 100);
        if (item.r == null) item.r = 1;
      } else if (item.ty === "st") {
        item.c = property(item.c, [0, 0, 0]);
        item.o = property(item.o, 100);
        item.w = property(item.w, 1);
        if (item.lc == null) item.lc = 2;
        if (item.lj == null) item.lj = 2;
        if (item.ml == null) item.ml = 4;
      } else if (item.ty === "tr") {
        item.a = property(item.a, [0, 0]);
        item.p = property(item.p, [0, 0]);
        item.s = property(item.s, [100, 100]);
        item.r = property(item.r, 0);
        item.o = property(item.o, 100);
        item.sk = property(item.sk, 0);
        item.sa = property(item.sa, 0);
      } else if (item.ty === "el") {
        item.p = property(item.p, [0, 0]);
        item.s = property(item.s, [0, 0]);
      } else if (item.ty === "rc") {
        item.p = property(item.p, [0, 0]);
        item.s = property(item.s, [0, 0]);
        item.r = property(item.r, 0);
      } else if (item.ty === "tm") {
        item.s = property(item.s, 0);
        item.e = property(item.e, 100);
        item.o = property(item.o, 0);
      }
    }
  };
  for (const [index, layer] of (animationData.layers || []).entries()) {
    if (!layer || typeof layer !== "object") continue;
    if (layer.ddd == null) layer.ddd = 0;
    if (layer.ind == null) layer.ind = index + 1;
    if (layer.nm == null) layer.nm = "";
    if (layer.sr == null) layer.sr = 1;
    if (layer.st == null) layer.st = 0;
    if (layer.bm == null) layer.bm = 0;
    if (layer.ao == null) layer.ao = 0;
    layer.ks ||= {};
    layer.ks.a = property(layer.ks.a, [0, 0, 0]);
    layer.ks.p = property(layer.ks.p, [0, 0, 0]);
    layer.ks.s = property(layer.ks.s, [100, 100, 100]);
    layer.ks.r = property(layer.ks.r, 0);
    layer.ks.o = property(layer.ks.o, 100);
    normalizeShapes(layer.shapes);
  }
  return animationData;
}

function ensureTelegramEmojiAnimationObserver() {
  if (telegramEmojiAnimationObserver || !("IntersectionObserver" in window)) return;
  telegramEmojiAnimationObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const animation = entry.target._telegramEmojiAnimation;
      if (!animation) continue;
      if (entry.isIntersecting) {
        const playback = animation.play();
        if (playback?.catch) playback.catch(() => {});
      }
      else animation.pause();
    }
  }, { rootMargin: "0px", threshold: 0.01 });
}

function observeTelegramEmojiAnimation(placeholder, animation) {
  placeholder._telegramEmojiAnimation = animation;
  ensureTelegramEmojiAnimationObserver();
  if (telegramEmojiAnimationObserver) telegramEmojiAnimationObserver.observe(placeholder);
  else animation.play();
}

function destroyTelegramEmojiAnimations(container) {
  if (!container?.querySelectorAll) return;
  for (const placeholder of container.querySelectorAll(".tg-custom-emoji, .telegram-tgs-sticker")) {
    telegramEmojiHydrationObserver?.unobserve(placeholder);
    telegramTgsStickerHydrationObserver?.unobserve(placeholder);
    delete placeholder.dataset.emojiHydrationQueued;
    const animation = placeholder._telegramEmojiAnimation;
    if (!animation) continue;
    telegramEmojiAnimationObserver?.unobserve(placeholder);
    if (typeof animation.destroy === "function") animation.destroy();
    else if (typeof animation.pause === "function") animation.pause();
    delete placeholder._telegramEmojiAnimation;
  }
}

async function hydrateTelegramTgsEmoji(placeholder, source, thumbnail = "") {
  const isPostTextEmoji = Boolean(placeholder.closest(".post-text"));
  const originalFallback = placeholder.querySelector(":scope > img");
  // Only the real Telegram thumbnail may sit below the animation. Never use
  // the standard Unicode fallback from text_html here.
  const stableSource = String(thumbnail || "");
  let stableImage = null;
  if (isPostTextEmoji && stableSource) {
    stableImage = document.createElement("img");
    stableImage.className = "tg-custom-emoji-static";
    stableImage.alt = originalFallback?.alt || placeholder.textContent?.trim() || "";
    stableImage.referrerPolicy = "no-referrer";
    stableImage.src = stableSource;
    // Replace Telegram's generic Unicode fallback while the real animation
    // is being prepared. The preview is removed as soon as animation starts.
    placeholder.replaceChildren(stableImage);
  }
  const [lottie, animationData] = await Promise.all([
    loadTelegramLottiePlayer(),
    fetchTelegramTgsAnimation(source),
  ]);
  if (!placeholder.isConnected) return;
  const host = document.createElement("span");
  host.className = "tg-custom-emoji-lottie";
  const animation = lottie.loadAnimation({
    container: host,
    renderer: "svg",
    loop: true,
    autoplay: false,
    animationData: normalizeTelegramTgsAnimation(animationData),
    rendererSettings: {
      preserveAspectRatio: "xMidYMid meet",
    },
  });
  let settled = false;
  let readyTimer = null;
  const finish = () => {
    if (settled) return;
    settled = true;
    if (readyTimer) clearTimeout(readyTimer);
    if (!placeholder.isConnected) {
      animation.destroy();
      return;
    }
    placeholder.replaceChildren(...(stableImage ? [stableImage, host] : [host]));
    clearCustomEmojiLoading(placeholder);
    delete placeholder.dataset.emojiLoading;
    delete placeholder.dataset.emojiRetryCount;
    placeholder.classList.add("loaded", "animated");
    if (stableImage) {
      const removeStaticPreview = () => {
        stableImage.remove();
        animation.removeEventListener("enterFrame", removeStaticPreview);
      };
      animation.addEventListener("enterFrame", removeStaticPreview);
    }
    observeTelegramEmojiAnimation(placeholder, animation);
  };
  const fail = () => {
    if (settled) return;
    settled = true;
    if (readyTimer) clearTimeout(readyTimer);
    animation.destroy();
    retryCustomEmoji(placeholder);
  };
  animation.addEventListener("DOMLoaded", finish);
  animation.addEventListener("data_failed", fail);
  animation.addEventListener("error", fail);
  requestAnimationFrame(() => {
    if (host.querySelector("svg")) finish();
  });
  readyTimer = setTimeout(() => {
    if (host.querySelector("svg")) finish();
    else fail();
  }, 5000);
}

function hydrateCustomEmoji(placeholder) {
  if (!placeholder?.isConnected || placeholder.classList.contains("loaded")) return;
  if (placeholder.dataset.emojiLoading === "true") return;
  const emojiId = placeholder.dataset.emojiId;
  if (!/^\d{10,24}$/.test(emojiId || "")) return;
  telegramEmojiHydrationObserver?.unobserve(placeholder);
  delete placeholder.dataset.emojiHydrationQueued;
  placeholder.dataset.emojiLoading = "true";
  watchCustomEmojiFallback(placeholder);
  fetchTelegramEmoji(emojiId).then((metadata) => {
      if (metadata.type === "tgs" && metadata.emoji) {
        return hydrateTelegramTgsEmoji(placeholder, metadata.emoji, metadata.thumb);
      }
      const isVideo = metadata.type === "webm" && metadata.emoji;
      const source = isVideo
        ? metadata.emoji
        : metadata.type === "webp" ? (metadata.emoji || metadata.thumb) : (metadata.thumb || metadata.emoji);
      if (!source) throw new Error("У эмодзи нет изображения");
      const media = document.createElement(isVideo ? "video" : "img");
      if (isVideo) {
        media.autoplay = true;
        media.loop = true;
        media.muted = true;
        media.playsInline = true;
        media.preload = "auto";
        media.disablePictureInPicture = true;
      } else {
        media.alt = placeholder.textContent?.trim() || "";
        media.referrerPolicy = "no-referrer";
      }
      const readyEvent = isVideo ? "loadeddata" : "load";
      media.addEventListener(readyEvent, () => {
        if (!placeholder.isConnected) return;
        placeholder.replaceChildren(media);
        clearCustomEmojiLoading(placeholder);
        delete placeholder.dataset.emojiLoading;
        delete placeholder.dataset.emojiRetryCount;
        placeholder.classList.add("loaded");
        if (isVideo) observeTelegramEmojiAnimation(placeholder, media);
      }, { once: true });
      media.addEventListener("error", () => {
        retryCustomEmoji(placeholder);
      }, { once: true });
      media.src = source;
      if (isVideo) media.load();
  }).catch(() => {
    retryCustomEmoji(placeholder);
  });
}

function ensureTelegramEmojiHydrationObserver() {
  if (telegramEmojiHydrationObserver || !("IntersectionObserver" in window)) return;
  telegramEmojiHydrationObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      telegramEmojiHydrationObserver.unobserve(entry.target);
      hydrateCustomEmoji(entry.target);
    }
  }, { root: null, rootMargin: "0px", threshold: 0.01 });
}

function queueTelegramEmojiHydration(placeholder) {
  // Post and comment cards are hydrated before their DOM is attached. An
  // IntersectionObserver can safely watch that detached node and will report
  // it as soon as the card is inserted into the viewport.
  if (!placeholder || placeholder.classList.contains("loaded")) return;
  if (placeholder.dataset.emojiLoading === "true" || placeholder.dataset.emojiHydrationQueued === "true") return;
  ensureTelegramEmojiHydrationObserver();
  if (!telegramEmojiHydrationObserver) {
    hydrateCustomEmoji(placeholder);
    return;
  }
  placeholder.dataset.emojiHydrationQueued = "true";
  telegramEmojiHydrationObserver.observe(placeholder);
}

function telegramTgsStickerSource(source) {
  const normalized = String(source || "");
  return /^https:\/\//i.test(normalized)
    ? `/api/tgs-proxy?url=${encodeURIComponent(normalized)}`
    : normalized;
}

async function hydrateTelegramTgsSticker(placeholder) {
  if (!placeholder?.isConnected || placeholder.dataset.tgsLoaded === "true") return;
  const source = telegramTgsStickerSource(placeholder.dataset.tgsSource);
  if (!source || placeholder.dataset.tgsLoading === "true") return;
  placeholder.dataset.tgsLoading = "true";
  try {
    const [lottie, animationData] = await Promise.all([
      loadTelegramLottiePlayer(),
      fetchTelegramTgsAnimation(source),
    ]);
    if (!placeholder.isConnected) return;
    const host = document.createElement("span");
    host.className = "telegram-tgs-sticker-lottie";
    const animation = lottie.loadAnimation({
      container: host,
      renderer: "svg",
      loop: true,
      autoplay: false,
      animationData: normalizeTelegramTgsAnimation(animationData),
      rendererSettings: { preserveAspectRatio: "xMidYMid meet" },
    });
    const finish = () => {
      if (!placeholder.isConnected || placeholder.dataset.tgsLoaded === "true") return;
      placeholder.replaceChildren(host);
      placeholder.dataset.tgsLoaded = "true";
      delete placeholder.dataset.tgsLoading;
      placeholder.classList.add("loaded");
      observeTelegramEmojiAnimation(placeholder, animation);
    };
    animation.addEventListener("DOMLoaded", finish);
    requestAnimationFrame(() => {
      if (host.querySelector("svg")) finish();
    });
    setTimeout(() => {
      if (host.querySelector("svg")) finish();
    }, 1200);
  } catch (_) {
    delete placeholder.dataset.tgsLoading;
    placeholder.classList.add("load-failed");
  }
}

function queueTelegramTgsSticker(placeholder, source) {
  placeholder.dataset.tgsSource = String(source || "");
  if (!("IntersectionObserver" in window)) {
    void hydrateTelegramTgsSticker(placeholder);
    return;
  }
  if (!telegramTgsStickerHydrationObserver) {
    telegramTgsStickerHydrationObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        telegramTgsStickerHydrationObserver.unobserve(entry.target);
        void hydrateTelegramTgsSticker(entry.target);
      }
    }, { root: null, rootMargin: "120px 0px", threshold: 0.01 });
  }
  telegramTgsStickerHydrationObserver.observe(placeholder);
}

function hydrateCustomEmojis(container) {
  for (const placeholder of container.querySelectorAll(".tg-custom-emoji[data-emoji-id]")) {
    queueTelegramEmojiHydration(placeholder);
  }
}

function renderTelegramIdentityName(container, name, identity = {}, highlightQuery = "") {
  const displayName = String(name || "Telegram");
  destroyTelegramEmojiAnimations(container);
  container.replaceChildren();
  container.classList.add("telegram-identity-name");
  container.title = displayName;

  const label = document.createElement("span");
  label.className = "telegram-name-text";
  label.textContent = displayName;
  if (highlightQuery) highlightSearchMatches(label, highlightQuery);
  container.append(label);

  if (identity.is_verified) {
    const verified = document.createElement("span");
    verified.className = "telegram-verified-badge";
    verified.setAttribute("role", "img");
    verified.setAttribute("aria-label", "Подтверждённый аккаунт");
    verified.title = "Подтверждённый аккаунт";
    verified.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path class="telegram-verified-shape" d="M10 1.25 12 2.6l2.42-.12.9 2.25 2.03 1.33-.58 2.36 1.1 2.16-1.74 1.7-.18 2.42-2.34.67-1.4 1.98L10 16.5l-2.2.85-1.41-1.98-2.34-.67-.18-2.42-1.74-1.7 1.1-2.16-.58-2.36 2.03-1.33.9-2.25L8 2.6 10 1.25Z"/><path class="telegram-verified-check" d="m6.15 9.9 2.35 2.25 5.25-5.1"/></svg>';
    container.append(verified);
  }

  const emojiStatusId = String(identity.emoji_status_id || "");
  if (/^\d{10,24}$/.test(emojiStatusId)) {
    const status = document.createElement("span");
    status.className = "telegram-name-status tg-custom-emoji";
    status.dataset.emojiId = emojiStatusId;
    status.setAttribute("role", "img");
    status.setAttribute("aria-label", "Эмодзи-статус Telegram");
    status.title = "Эмодзи-статус Telegram";
    container.append(status);
    hydrateCustomEmojis(container);
  } else if (identity.is_premium) {
    const premium = document.createElement("span");
    premium.className = "telegram-premium-badge";
    premium.setAttribute("role", "img");
    premium.setAttribute("aria-label", "Telegram Premium");
    premium.title = "Telegram Premium";
    premium.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m10 1.8 2.2 5.05 5.45.55-4.1 3.62 1.2 5.38L10 13.6 5.25 16.4l1.2-5.38L2.35 7.4l5.45-.55L10 1.8Z"/></svg>';
    container.append(premium);
  }
}

const telegramDesktopEmojiMapUrl = "https://raw.githubusercontent.com/desktop-app/lib_ui/master/emoji.txt";
const telegramDesktopEmojiSpriteUrl = "https://raw.githubusercontent.com/telegramdesktop/tdesktop/dev/Telegram/Resources/emoji/emoji_{index}.webp";
let telegramDesktopEmojiMapPromise = null;

function telegramDesktopEmojiMap() {
  if (!telegramDesktopEmojiMapPromise) {
    telegramDesktopEmojiMapPromise = fetch(telegramDesktopEmojiMapUrl)
      .then((response) => {
        if (!response.ok) throw new Error("Не удалось загрузить набор emoji Telegram");
        return response.text();
      })
      .then((source) => {
        const map = new Map();
        const primarySet = source.split(/\r?\n={8,}[^\r\n]*/u, 1)[0];
        const entries = primarySet.match(/"(?:[^"\\]|\\.)*"/g) || [];
        entries.forEach((entry, index) => {
          const emoji = JSON.parse(entry);
          if (!map.has(emoji)) map.set(emoji, index);
        });
        return map;
      })
      .catch(() => new Map());
  }
  return telegramDesktopEmojiMapPromise;
}

function replaceLegacyEmojiImages(container) {
  for (const image of container.querySelectorAll("img.tg-standard-emoji")) {
    image.replaceWith(document.createTextNode(image.alt || ""));
  }
}

function hydrateTelegramDesktopEmojis(container) {
  if (!window.Intl?.Segmenter) return;
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const emojiLike = /\p{Emoji}|\uFE0F\u20E3/u;

  telegramDesktopEmojiMap().then((map) => {
    if (!map.size || !container.isConnected) return;
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.parentElement?.closest(".tg-custom-emoji, .tg-desktop-emoji, code, pre")) continue;
      if (emojiLike.test(node.textContent || "")) nodes.push(node);
    }
    for (const node of nodes) {
      const fragment = document.createDocumentFragment();
      let changed = false;
      for (const { segment } of segmenter.segment(node.textContent || "")) {
        const position = map.get(segment);
        if (position === undefined) {
          fragment.append(document.createTextNode(segment));
          continue;
        }
        changed = true;
        const emoji = document.createElement("span");
        emoji.className = "tg-desktop-emoji";
        emoji.setAttribute("role", "img");
        emoji.setAttribute("aria-label", segment);
        const column = position % 32;
        const row = Math.floor((position % 512) / 32);
        emoji.style.backgroundPosition = `${(column * 100) / 31}% ${(row * 100) / 15}%`;
        emoji.style.setProperty("--emoji-sprite", `url("${telegramDesktopEmojiSpriteUrl.replace("{index}", String(Math.floor(position / 512) + 1))}")`);
        fragment.append(emoji);
      }
      if (changed) node.replaceWith(fragment);
    }
  });
}

function renderFormattedText(container, html, fallbackText, highlightQuery = "") {
  if (!html) {
    renderLinkedText(container, fallbackText || "");
    highlightSearchMatches(container, highlightQuery);
    return;
  }

  container.innerHTML = html;
  for (const link of container.querySelectorAll("a")) {
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  }
  linkifyTextNodes(container);
  hydrateCustomEmojis(container);
  // Обычные emoji в постах и комментариях берём из набора Telegram,
  // чтобы они не превращались в системные emoji браузера.
  hydrateTelegramDesktopEmojis(container);
  highlightSearchMatches(container, highlightQuery);

  for (const spoiler of container.querySelectorAll(".tg-spoiler")) {
    spoiler.tabIndex = 0;
    spoiler.setAttribute("role", "button");
    spoiler.setAttribute("aria-label", "Показать скрытый текст");
    const reveal = (event) => {
      if (spoiler.classList.contains("revealed")) return;
      event.preventDefault();
      event.stopPropagation();
      spoiler.classList.add("revealed");
      spoiler.removeAttribute("role");
      spoiler.removeAttribute("aria-label");
      spoiler.removeAttribute("tabindex");
    };
    spoiler.addEventListener("click", reveal);
    spoiler.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") reveal(event);
    });
  }

  for (const quote of container.querySelectorAll('blockquote[data-expandable="true"]')) {
    quote.classList.add("expandable", "collapsed");
    if (quote.scrollHeight <= quote.clientHeight + 2) {
      quote.classList.remove("collapsed");
      continue;
    }
    quote.tabIndex = 0;
    quote.setAttribute("role", "button");
    quote.setAttribute("aria-expanded", "false");
    quote.title = "Нажмите, чтобы развернуть цитату";
    const toggle = () => {
      const collapsed = quote.classList.toggle("collapsed");
      quote.setAttribute("aria-expanded", String(!collapsed));
      quote.title = collapsed ? "Нажмите, чтобы развернуть цитату" : "Нажмите, чтобы свернуть цитату";
    };
    quote.addEventListener("click", (event) => {
      if (!event.target.closest("a")) toggle();
    });
    quote.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggle();
      }
    });
  }
}

function addLongPostExpander(textElement, post, mediaElement = null) {
  const text = String(post?.text || textElement.textContent || "").trim();
  const lineCount = text ? text.split(/\r?\n/).length : 0;
  // Only substantial essays are folded. Regular long captions stay whole.
  if (text.length < 2200 && lineCount < 28) return;

  let expanded = false;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "post-text-expand";
  button.setAttribute("aria-expanded", "false");
  button.textContent = "Развернуть";
  const card = textElement.closest(".post-card");
  card?.classList.add("long-post-collapsed");
  const content = document.createElement("div");
  const mediaAboveText = post?.media_above_text !== false;
  content.className = `long-post-content is-collapsed ${mediaAboveText ? "media-above-text" : "media-below-text"}`;
  textElement.insertAdjacentElement("beforebegin", content);
  const hasMedia = Boolean(mediaElement?.children.length);
  const enforceMediaOrder = () => {
    if (!mediaElement?.children.length) return;
    if (mediaAboveText) {
      content.append(mediaElement, textElement);
    } else {
      content.append(textElement, mediaElement);
    }
  };
  if (hasMedia && mediaAboveText) content.append(mediaElement);
  content.append(textElement);
  if (hasMedia && !mediaAboveText) content.append(mediaElement);
  content.insertAdjacentElement("afterend", button);

  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    // Media can finish rendering asynchronously. Restore both its parent and
    // Telegram's saved visual order on every toggle, not only during creation.
    enforceMediaOrder();
    content.classList.toggle("media-above-text", mediaAboveText);
    content.classList.toggle("media-below-text", !mediaAboveText);
    expanded = !expanded;
    content.classList.toggle("is-collapsed", !expanded);
    card?.classList.toggle("long-post-collapsed", !expanded);
    if (!expanded) {
      content.querySelectorAll(".post-media video, .post-media audio")
        .forEach((media) => {
          if (media.classList.contains("round-video-media")) {
            media.dispatchEvent(new Event("roundvideocancel"));
          }
          media.pause();
        });
    }
    button.setAttribute("aria-expanded", String(expanded));
    button.textContent = expanded ? "Свернуть" : "Развернуть";
  });
}

function renderPostContext(container, context = {}) {
  const forwarded = context.forwarded;
  if (forwarded) {
    const block = document.createElement(forwarded.url ? "a" : "div");
    block.className = "context-block forwarded-context";
    if (forwarded.url) {
      configureContextLink(block, forwarded.url);
    }
    const label = document.createElement("span");
    label.className = "context-label";
    label.textContent = "Переслано из";
    const name = document.createElement("strong");
    name.textContent = forwarded.name || "Telegram";
    block.append(label, name);
    if (forwarded.author) {
      const author = document.createElement("span");
      author.className = "context-preview";
      author.textContent = `Автор: ${forwarded.author}`;
      block.append(author);
    }
    container.append(block);
  }

  const reply = context.reply;
  if (reply) {
    const block = document.createElement(reply.url ? "a" : "div");
    block.className = "context-block reply-context";
    applyTelegramReplyAppearance(block, reply);
    if (reply.url) {
      configureReplyContextLink(block, reply.url);
    }
    if (reply.thumbnail_url) {
      const image = document.createElement("img");
      image.className = "context-thumbnail";
      const thumbnailSource = reply.thumbnail_fallback_url || reply.thumbnail_url;
      addImageProxyFallback(
        image,
        thumbnailSource,
        reply.thumbnail_authenticated_url || reply.thumbnail_url,
      );
      image.alt = "";
      image.loading = "lazy";
      image.referrerPolicy = "no-referrer";
      // Use the same observer as regular feed photos. Native lazy loading can
      // leave a reply thumbnail pending after a filtered/virtual-scroll jump.
      deferMediaSource(image, thumbnailSource);
      block.append(image);
    }
    const body = document.createElement("span");
    body.className = "context-body";
    const label = document.createElement("span");
    label.className = "context-label";
    label.textContent = "Ответ на сообщение";
    const author = document.createElement("strong");
    author.textContent = reply.author || "Telegram";
    body.append(label, author);
    if (reply.text) {
      const preview = document.createElement("span");
      preview.className = "context-preview";
      preview.textContent = reply.text;
      body.append(preview);
    }
    block.append(body);
    container.append(block);
  }
}

const telegramReplyPatternCache = new Map();

function telegramReplyPattern(emojiId, tintColor) {
  const key = `${emojiId}.${tintColor}`;
  if (telegramReplyPatternCache.has(key)) return telegramReplyPatternCache.get(key);
  const request = new Promise((resolve, reject) => {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.addEventListener("load", () => {
      const width = image.naturalWidth || image.width;
      const height = image.naturalHeight || image.height;
      if (!width || !height) {
        reject(new Error("Telegram reply pattern has no size"));
        return;
      }
      const canvas = document.createElement("canvas");
      canvas.width = width * 8;
      canvas.height = height * 3;
      const context = canvas.getContext("2d");
      if (!context) {
        reject(new Error("Canvas is unavailable"));
        return;
      }
      context.globalAlpha = 0.2;
      context.drawImage(image, width * 2.2, 0, width / 1.2, height / 1.2);
      context.save();
      context.translate(3 * width, 0);
      context.globalAlpha = 0.3;
      context.drawImage(image, width * 1.7, -height * 0.2, width / 1.5, height / 1.5);
      context.drawImage(image, width * 3.1, height * 0.2);
      context.globalAlpha = 0.2;
      context.drawImage(image, width * 0.7, height * 0.6, width / 1.1, width / 1.1);
      context.drawImage(image, width * 2, height, width * 1.2, width * 1.2);
      context.globalAlpha = 0.3;
      context.drawImage(image, width * 3.8, height * 1.3);
      context.restore();
      context.globalAlpha = 1;
      context.save();
      context.fillStyle = tintColor;
      context.globalCompositeOperation = "source-atop";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.restore();
      canvas.toBlob((blob) => {
        if (blob) resolve(URL.createObjectURL(blob));
        else reject(new Error("Telegram reply pattern was not rendered"));
      }, "image/png");
    }, { once: true });
    image.addEventListener("error", () => reject(new Error("Telegram reply emoji failed to load")), { once: true });
    image.src = `/api/telegram-reply-pattern/${encodeURIComponent(emojiId)}`;
  }).catch((error) => {
    telegramReplyPatternCache.delete(key);
    throw error;
  });
  telegramReplyPatternCache.set(key, request);
  return request;
}

function applyTelegramReplyAppearance(element, reply = {}) {
  const accent = String(reply.accent_color || "").trim();
  const background = String(reply.background_color || "").trim();
  const lineGradient = String(reply.line_gradient || "").trim();
  const backgroundEmojiId = String(reply.background_emoji_id || "").trim();
  if (/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(accent)) {
    element.style.setProperty("--telegram-reply-accent", accent);
  }
  if (/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(background)) {
    element.style.setProperty("--telegram-reply-background", background);
  }
  if (/^(?:repeating-)?linear-gradient\([a-z#0-9.,%()\s-]+\)$/i.test(lineGradient)) {
    element.style.setProperty("--telegram-reply-line-gradient", lineGradient);
  }
  if (/^\d{10,24}$/.test(backgroundEmojiId)) {
    telegramReplyPattern(backgroundEmojiId, /^#[0-9a-f]{6}$/i.test(accent) ? accent : "#e6a05e")
      .then((patternUrl) => {
        if (!element.isConnected) return;
        element.style.setProperty("--telegram-reply-icons", `url("${patternUrl}")`);
      })
      .catch(() => {});
  }
}

function reactionParts(value) {
  if (value && typeof value === "object") {
    return {
      emojiId: String(value.emoji_id || ""),
      emoji: String(value.emoji || ""),
      emojiImage: String(value.emoji_image || ""),
      count: String(value.count || ""),
      chosen: Boolean(value.chosen),
    };
  }
  const text = String(value || "").trim();
  const match = text.match(/^(.+?)\s*(\d+(?:[.,]\d+)?\s*[KMBКМ]?)$/iu);
  return match
    ? { emojiId: "", emoji: match[1].trim(), emojiImage: "", count: match[2].replace(/\s+/g, ""), chosen: false }
    : { emojiId: "", emoji: text, emojiImage: "", count: "", chosen: false };
}

function emojiDisplayValue(value) {
  return String(value || "").replace(/\u2764(?!\uFE0F)/g, "\u2764\uFE0F");
}

function fillReaction(element, value, prefix) {
  const parts = reactionParts(value);
  if (parts.emojiId || parts.emoji) {
    const emoji = document.createElement("span");
    emoji.className = `${prefix}-reaction-emoji`;
    if (parts.emojiId) {
      emoji.classList.add("tg-custom-emoji", "reaction-emoji-loading");
      emoji.dataset.emojiId = parts.emojiId;
    }
    if (parts.emojiImage) {
      const image = document.createElement("img");
      image.className = "tg-standard-emoji";
      image.alt = emojiDisplayValue(parts.emoji);
      image.referrerPolicy = "no-referrer";
      emoji.classList.add("reaction-emoji-loading");
      image.addEventListener("load", () => {
        emoji.classList.remove("reaction-emoji-loading");
      }, { once: true });
      image.addEventListener("error", () => {
        image.replaceWith(document.createTextNode(emojiDisplayValue(parts.emoji)));
        emoji.classList.remove("reaction-emoji-loading");
      }, { once: true });
      image.src = parts.emojiImage;
      emoji.append(image);
    } else {
      emoji.textContent = emojiDisplayValue(parts.emoji);
    }
    element.append(emoji);
  }
  if (parts.count) {
    const count = document.createElement("span");
    count.className = `${prefix}-reaction-count`;
    count.textContent = parts.count;
    element.append(count);
  }
  hydrateCustomEmojis(element);
}

function updatePostReactionState(postId, reactions) {
  for (const feed of Object.values(state.feeds)) {
    const stored = feed.posts.find((item) => item.id === postId);
    if (stored) stored.reactions = reactions;
  }
}

async function togglePostReaction(post, value, container) {
  const parts = reactionParts(value);
  if (!post?.id || (!parts.emojiId && !parts.emoji)) return;
  container.classList.add("updating");
  container.querySelectorAll("button.post-reaction").forEach((button) => {
    button.disabled = true;
  });
  try {
    const result = await api(`/api/post-reactions/${post.id}`, {
      method: "POST",
      body: JSON.stringify(
        parts.emojiId
          ? { emoji_id: parts.emojiId, remove: parts.chosen }
          : { emoji: parts.emoji, remove: parts.chosen },
      ),
    });
    const reactions = Array.isArray(result?.reactions) ? result.reactions : [];
    post.reactions = reactions;
    updatePostReactionState(post.id, reactions);
    container.replaceChildren();
    renderPostReactions(container, reactions, post);
    showToast(result.removed ? "Реакция убрана" : "Реакция добавлена");
  } catch (error) {
    showToast(error.message || "Не удалось обновить реакцию");
  } finally {
    container.classList.remove("updating");
    container.querySelectorAll("button.post-reaction").forEach((button) => {
      button.disabled = false;
    });
  }
}

function renderPostReactions(container, reactions = [], post = null) {
  for (const value of reactions) {
    const parts = reactionParts(value);
    const interactive = Boolean(post?.id && (parts.emojiId || parts.emoji));
    const reaction = document.createElement(interactive ? "button" : "span");
    reaction.className = "post-reaction";
    reaction.classList.toggle("chosen", parts.chosen);
    if (interactive) {
      reaction.type = "button";
      reaction.setAttribute("aria-pressed", String(parts.chosen));
      reaction.setAttribute("aria-label", `${parts.chosen ? "Убрать" : "Поставить"} реакцию ${parts.emoji || "кастомную"}`);
      reaction.addEventListener("click", () => togglePostReaction(post, value, container));
    }
    fillReaction(reaction, value, "post");
    container.append(reaction);
  }
}

function renderPostReactionsLoading(container) {
  if (!container || container.childElementCount) return false;
  container.classList.add("skeleton-loading");
  container.append(
    createReactionSkeleton(),
    createReactionSkeleton(true),
  );
  return true;
}

function hydrateServicePostReactions(post, container) {
  if (!post?.id || !container) return;
  const renderedSkeleton = renderPostReactionsLoading(container);
  if (!post._serviceReactionsPromise) {
    post._serviceReactionsPromise = api(`/api/post-reactions/${post.id}`)
      .then((result) => Array.isArray(result?.reactions) ? result.reactions : [])
      .catch(() => null);
  }
  post._serviceReactionsPromise.then((reactions) => {
    if (!reactions) {
      if (renderedSkeleton && container.isConnected) {
        container.classList.remove("skeleton-loading");
        container.replaceChildren();
      }
      return;
    }
    post.reactions = reactions;
    updatePostReactionState(post.id, reactions);
    if (!container.isConnected) return;
    container.classList.remove("skeleton-loading");
    container.replaceChildren();
    renderPostReactions(container, reactions, post);
  });
}

function createLoadingSquares(className = "") {
  const loader = document.createElement("span");
  loader.className = `loading-squares ${className}`.trim();
  loader.setAttribute("aria-label", "Загрузка");
  loader.append(document.createElement("i"), document.createElement("i"), document.createElement("i"));
  return loader;
}

function createSkeletonShape(className) {
  const shape = document.createElement("span");
  shape.className = `skeleton-shape ${className}`;
  return shape;
}

function createReactionSkeleton(compact = false) {
  const reaction = document.createElement("span");
  reaction.className = "reaction-skeleton";
  reaction.append(
    createSkeletonShape("reaction-skeleton-emoji"),
    createSkeletonShape(`reaction-skeleton-count${compact ? " reaction-skeleton-count-small" : ""}`),
  );
  return reaction;
}

function createCommentPreviewArrow() {
  const arrow = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  arrow.classList.add("post-comments-bar-arrow");
  arrow.setAttribute("viewBox", "0 0 24 24");
  arrow.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "m9 5 7 7-7 7");
  arrow.append(path);
  return arrow;
}

function createInitialPostSkeleton(
  variant = "media",
  { hasReactions = false, hasComments = true } = {},
) {
  const card = document.createElement("article");
  // Keep the card variant separate from its inner media/text/audio blocks.
  // Reusing those block classes on the card applies their grid, dimensions
  // and margins to the whole placeholder and makes the skeleton overlap.
  card.className = `feed-skeleton-card feed-skeleton-card-${variant}`;

  const header = document.createElement("header");
  header.className = "feed-skeleton-header";
  const identity = document.createElement("div");
  identity.className = "feed-skeleton-identity";
  identity.append(
    createSkeletonShape("feed-skeleton-title"),
    createSkeletonShape("feed-skeleton-date"),
  );
  const actions = document.createElement("div");
  actions.className = "feed-skeleton-actions";
  actions.append(
    createSkeletonShape("feed-skeleton-action"),
    createSkeletonShape("feed-skeleton-action"),
    createSkeletonShape("feed-skeleton-action"),
  );
  header.append(createSkeletonShape("feed-skeleton-avatar"), identity, actions);

  const text = document.createElement("div");
  text.className = "feed-skeleton-text";
  text.append(
    createSkeletonShape("feed-skeleton-line feed-skeleton-line-long"),
    createSkeletonShape("feed-skeleton-line feed-skeleton-line-medium"),
    createSkeletonShape("feed-skeleton-line feed-skeleton-line-short"),
  );
  card.append(header, text);

  if (variant === "media") {
    card.append(createSkeletonShape("feed-skeleton-media"));
  } else if (variant === "audio") {
    const audio = document.createElement("div");
    audio.className = "feed-skeleton-audio";
    audio.append(
      createSkeletonShape("feed-skeleton-audio-cover"),
      createSkeletonShape("feed-skeleton-audio-track"),
      createSkeletonShape("feed-skeleton-action"),
      createSkeletonShape("feed-skeleton-action"),
    );
    card.append(audio);
  }

  if (hasReactions) {
    const footer = document.createElement("footer");
    footer.className = "feed-skeleton-footer";
    const reactions = document.createElement("div");
    reactions.className = "feed-skeleton-reactions";
    reactions.append(
      createReactionSkeleton(),
      createReactionSkeleton(true),
    );
    footer.append(reactions);
    card.append(footer);
  }

  if (hasComments) {
    const comments = document.createElement("div");
    comments.className = "feed-skeleton-comments";
    const avatars = document.createElement("div");
    avatars.className = "feed-skeleton-comment-avatars";
    avatars.append(
      createSkeletonShape("feed-skeleton-comment-avatar"),
      createSkeletonShape("feed-skeleton-comment-avatar"),
      createSkeletonShape("feed-skeleton-comment-avatar"),
    );
    comments.append(
      avatars,
      createSkeletonShape("feed-skeleton-comment-count"),
      createCommentPreviewArrow(),
    );
    card.append(comments);
  }
  return card;
}

function showInitialFeedSkeleton(tab = state.activeTab) {
  if (!POST_FEED_TABS.has(tab)) return;
  feedSkeletonTab = tab;
  statusBox.classList.add("hidden");
  statusBox.classList.remove("status-loading");
  if (initialFeedSkeletonActive && postList.querySelector(":scope > .feed-skeleton")) return;
  initialFeedSkeletonActive = true;
  const skeleton = document.createElement("section");
  skeleton.className = "feed-skeleton";
  skeleton.setAttribute("aria-label", "Загрузка ленты");
  skeleton.append(
    createInitialPostSkeleton("media", { hasReactions: true }),
    createInitialPostSkeleton("text"),
    createInitialPostSkeleton("audio", { hasReactions: true }),
  );
  postList.classList.add("initial-feed-skeleton");
  postList.setAttribute("aria-busy", "true");
  postList.replaceChildren(skeleton);

  if (!channelStrip.children.length) {
    channelStrip.classList.add("initial-channel-skeleton");
    channelStrip.setAttribute("aria-busy", "true");
    const skeletonWidth = channelStrip.getBoundingClientRect().width
      || feedLayout?.getBoundingClientRect().width
      || window.innerWidth;
    // Match the real channel bubble pitch: 72px item + 6px strip gap.
    const channelSkeletonCount = Math.max(8, Math.min(14, Math.ceil(skeletonWidth / 78) + 1));
    for (let index = 0; index < channelSkeletonCount; index += 1) {
      const channel = document.createElement("span");
      channel.className = "channel-skeleton-item";
      channel.append(
        createSkeletonShape("channel-skeleton-avatar"),
        createSkeletonShape("channel-skeleton-name"),
      );
      channelStrip.append(channel);
    }
  }
}

function clearInitialPostSkeleton(expectedTab = null) {
  if (expectedTab && feedSkeletonTab !== expectedTab) return false;
  initialFeedSkeletonActive = false;
  feedSkeletonTab = null;
  postList.classList.remove("initial-feed-skeleton");
  postList.removeAttribute("aria-busy");
  postList.querySelector(":scope > .feed-skeleton")?.remove();
  return true;
}

function clearInitialChannelSkeleton() {
  channelStrip.classList.remove("initial-channel-skeleton");
  channelStrip.removeAttribute("aria-busy");
  channelStrip.querySelectorAll(":scope > .channel-skeleton-item").forEach((item) => item.remove());
}

function clearInitialFeedSkeleton() {
  clearInitialPostSkeleton();
  clearInitialChannelSkeleton();
}

function finishDeferredMedia(element) {
  element.classList.remove("media-deferred");
  element.removeAttribute("aria-busy");
}

function addImageProxyFallback(image, source, telegramFallback = "") {
  if (!(image instanceof HTMLImageElement)) return;
  const publicSource = /^https:\/\//i.test(source || "");
  const directFallback = String(telegramFallback || "");
  if (!publicSource && !directFallback) return;
  image.addEventListener("error", () => {
    if (publicSource && image.dataset.proxyFallbackAttempted !== "true") {
      image.dataset.proxyFallbackAttempted = "true";
      image.src = `/api/image-proxy?url=${encodeURIComponent(source)}`;
      return;
    }
    if (directFallback && image.dataset.telegramFallbackAttempted !== "true") {
      image.dataset.telegramFallbackAttempted = "true";
      image.src = directFallback;
    }
  });
}

function addTelegramMediaFallback(media, source, telegramFallback = "") {
  if (!(media instanceof HTMLMediaElement)) return;
  const directFallback = String(telegramFallback || "");
  if (!directFallback || directFallback === source) return;
  media.addEventListener("error", () => {
    if (media.dataset.telegramFallbackAttempted === "true") return;
    media.dataset.telegramFallbackAttempted = "true";
    media.src = directFallback;
    media.load();
  });
}

function loadDeferredMedia(element) {
  const source = element.dataset.deferredSrc;
  if (!source) return;
  mediaLoadObserver?.unobserve(element);
  delete element.dataset.deferredSrc;
  if (element.dataset.deferredPoster) {
    element.poster = element.dataset.deferredPoster;
    delete element.dataset.deferredPoster;
  }
  const readyEvent = element.tagName === "IMG" ? "load" : "loadedmetadata";
  element.addEventListener(readyEvent, () => finishDeferredMedia(element), { once: true });
  element.addEventListener("error", () => finishDeferredMedia(element), { once: true });
  element.src = source;
  if (element.tagName === "VIDEO" || element.tagName === "AUDIO") element.load();
}

function loadNearbyDeferredMedia(container = document) {
  const viewportHeight = window.visualViewport?.height || window.innerHeight;
  container.querySelectorAll?.("[data-deferred-src]").forEach((element) => {
    // Normal videos must still load only after Play. This fallback is for
    // photos, posters and auto-playing GIF media whose observer may be
    // throttled after a large virtual-scroll jump on mobile Chromium.
    if (element.matches("video.video-preview")) return;
    const rect = element.getBoundingClientRect();
    if (rect.bottom >= -700 && rect.top <= viewportHeight + 700) {
      loadDeferredMedia(element);
    }
  });
}

let nearbyMediaFrame = null;
function scheduleNearbyDeferredMedia() {
  if (nearbyMediaFrame !== null) return;
  nearbyMediaFrame = requestAnimationFrame(() => {
    nearbyMediaFrame = null;
    loadNearbyDeferredMedia(postList);
  });
}

function deferMediaSource(element, source, poster = "") {
  element.dataset.deferredSrc = source;
  if (poster) element.dataset.deferredPoster = poster;
  element.classList.add("media-deferred");
  element.setAttribute("aria-busy", "true");
  // A filtered result contains only a small rendered window (10 cards on a
  // phone, 15 on desktop). Load its images immediately: Chromium can miss an
  // IntersectionObserver notification when the old virtual list is replaced
  // while the page keeps a distant scroll position.
  if (element instanceof HTMLImageElement && state.mediaFilters?.size) {
    element.loading = "eager";
    loadDeferredMedia(element);
    return;
  }
  if (!("IntersectionObserver" in window)) {
    loadDeferredMedia(element);
    return;
  }
  if (!mediaLoadObserver) {
    mediaLoadObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) loadDeferredMedia(entry.target);
      }
    }, { rootMargin: "420px 0px" });
  }
  mediaLoadObserver.observe(element);
}

function deferVideoUntilRequested(
  video,
  source,
  poster = "",
  posterFallback = "",
  refreshSource = null,
) {
  // Keep only the poster in the feed. The video URL is assigned exclusively
  // after the user presses Play, so scrolling never starts a video request.
  video.dataset.deferredSrc = source;
  video.classList.add("video-preview", "media-preview-loading");
  video.addEventListener("loadedmetadata", () => {
    video.classList.remove("media-preview-loading");
  }, { once: true });
  const candidates = [];
  const rememberCandidate = (url, rank) => {
    const normalized = String(url || "");
    if (!normalized || candidates.some((candidate) => candidate.url === normalized)) return;
    candidates.push({ url: normalized, rank });
  };
  rememberCandidate(poster, 3);
  rememberCandidate(posterFallback, 2);
  if (/^https:\/\//i.test(poster || "")) {
    rememberCandidate(`/api/image-proxy?url=${encodeURIComponent(poster)}`, 1);
  }

  let nextCandidate = 0;
  let bestPosterRank = 0;
  let posterResolved = false;
  let freshSourceRequested = false;
  const tryNextPoster = () => {
    if (nextCandidate >= candidates.length) {
      if (!posterResolved && !freshSourceRequested && typeof refreshSource === "function") {
        freshSourceRequested = true;
        Promise.resolve(refreshSource()).then((freshItem) => {
          if (!freshItem) return;
          if (freshItem.url) video.dataset.deferredSrc = freshItem.url;
          rememberCandidate(freshItem.poster, 4);
          if (nextCandidate < candidates.length) tryNextPoster();
        }).catch(() => {});
      }
      return;
    }
    const candidate = candidates[nextCandidate++];
    const probe = new Image();
    probe.referrerPolicy = "no-referrer";
    probe.addEventListener("load", () => {
      posterResolved = true;
      if (candidate.rank >= bestPosterRank) {
        bestPosterRank = candidate.rank;
        video.poster = candidate.url;
      }
      video.classList.remove("media-preview-loading");
    }, { once: true });
    probe.addEventListener("error", () => {
      if (!posterResolved) tryNextPoster();
    }, { once: true });
    probe.src = candidate.url;
  };
  tryNextPoster();
  // A stale public CDN URL can hang before failing. Start the lightweight
  // Telegram thumbnail in parallel so a rough preview appears promptly.
  if (candidates.length > 1) {
    setTimeout(() => {
      if (!posterResolved) tryNextPoster();
    }, 450);
  }
}

const postMediaRefreshRequests = new Map();

async function refreshPostMediaItem(post, mediaIndex, currentItem) {
  if (!post?.id || !Number.isInteger(mediaIndex) || mediaIndex < 0) return null;
  let request = postMediaRefreshRequests.get(Number(post.id));
  if (!request) {
    request = api(`/api/posts/${post.id}/refresh-media`, { method: "POST" })
      .then((result) => result?.post || null);
    postMediaRefreshRequests.set(Number(post.id), request);
    request.finally(() => {
      if (postMediaRefreshRequests.get(Number(post.id)) === request) {
        postMediaRefreshRequests.delete(Number(post.id));
      }
    }).catch(() => {});
  }
  const freshPost = await request;
  const freshItem = freshPost?.media?.[mediaIndex];
  if (!freshItem) return null;
  if (currentItem && typeof currentItem === "object") Object.assign(currentItem, freshItem);
  if (post.media?.[mediaIndex] && post.media[mediaIndex] !== currentItem) {
    Object.assign(post.media[mediaIndex], freshItem);
  }
  return currentItem || freshItem;
}

function addFreshPostMediaFallback(element, post, item, mediaIndex, { poster = false } = {}) {
  if (!element || !post?.id || !Number.isInteger(mediaIndex) || mediaIndex < 0) return;
  element.addEventListener("error", () => {
    if (element.dataset.freshMediaRequested === "true") return;
    setTimeout(async () => {
      const alreadyLoaded = element instanceof HTMLImageElement
        ? element.naturalWidth > 0
        : element.readyState >= HTMLMediaElement.HAVE_METADATA;
      if (alreadyLoaded || !element.isConnected) return;
      element.dataset.freshMediaRequested = "true";
      try {
        const freshItem = await refreshPostMediaItem(post, mediaIndex, item);
        const freshSource = poster ? freshItem?.poster : freshItem?.url;
        if (!freshSource || !element.isConnected) return;
        delete element.dataset.telegramFallbackAttempted;
        delete element.dataset.deferredSrc;
        if (poster && element instanceof HTMLVideoElement) element.poster = freshSource;
        else element.src = freshSource;
        if (element instanceof HTMLMediaElement && !poster) element.load();
      } catch (_) {
        // The original Telegram card remains usable even if the post itself
        // has since been deleted or made private.
      }
    }, 650);
  });
}

function releaseDeferredMedia(container) {
  if (!container) return;
  destroyTelegramEmojiAnimations(container);
  if (mediaLoadObserver) {
    container.querySelectorAll("[data-deferred-src]").forEach((element) => {
      mediaLoadObserver.unobserve(element);
    });
  }
  if (commentVideoPlaybackObserver) {
    container.querySelectorAll("video[data-comment-autoplay]").forEach((video) => {
      commentVideoPlaybackObserver.unobserve(video);
      video.pause();
    });
  }
}

function observeCommentVideoPlayback(video) {
  video.dataset.commentAutoplay = "true";
  if (!("IntersectionObserver" in window)) {
    video.addEventListener("loadeddata", () => video.play().catch(() => {}), { once: true });
    return;
  }
  if (!commentVideoPlaybackObserver) {
    commentVideoPlaybackObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const target = entry.target;
        if (entry.isIntersecting && entry.intersectionRatio >= 0.5) {
          target.play().catch(() => {});
        } else {
          target.pause();
        }
      }
    }, { threshold: [0, 0.5, 1] });
  }
  commentVideoPlaybackObserver.observe(video);
}

function attachPhotoViewer(target, source, gallery = [source], galleryIndex = 0) {
  target.addEventListener("click", () => {
    openPhotoViewer(currentImageViewerSource(target, source), "photo", null, gallery, galleryIndex, false, source);
  });
  target.addEventListener("wheel", (event) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    openPhotoViewer(currentImageViewerSource(target, source), "photo", null, gallery, galleryIndex, false, source);
    changePhotoZoom(event.deltaY < 0 ? 1.18 : 0.85);
  }, { passive: false });
}

function currentImageViewerSource(image, fallback = "") {
  const source = image instanceof HTMLImageElement && image.naturalWidth > 0
    ? image.currentSrc || image.src || fallback
    : fallback;
  const normalized = String(source || "");
  if (!normalized) return "";
  try {
    const parsed = new URL(normalized, window.location.href);
    if (/^https?:$/i.test(parsed.protocol) && parsed.origin !== window.location.origin) {
      // Always open external Telegram images through our own origin. It
      // avoids a second fragile CDN request with different referrer/cache
      // rules when the already visible card is expanded.
      return `/api/image-proxy?url=${encodeURIComponent(parsed.href)}`;
    }
  } catch (_) {
    return normalized;
  }
  return normalized;
}

function createPostPhoto(item, total, index, post = null) {
  const image = document.createElement("img");
  image.alt = `Изображение ${index + 1} из ${total}`;
  image.loading = "lazy";
  image.referrerPolicy = "no-referrer";
  const displaySource = item.display_url || item.url;
  addImageProxyFallback(image, displaySource, item.telegram_fallback_url || item.url);
  addFreshPostMediaFallback(image, post, item, post?.media?.indexOf(item) ?? -1);
  deferMediaSource(image, displaySource);
  return image;
}

function isImageGif(item) {
  return item?.type === "animation" && Boolean(item.animated_image);
}

function parseVideoDuration(value) {
  const parts = String(value || "").trim().split(":").map((part) => Number(part));
  if (!parts.every(Number.isFinite)) return 0;
  if (parts.length === 2) return Math.max(0, parts[0] * 60 + parts[1]);
  if (parts.length === 3) return Math.max(0, parts[0] * 3600 + parts[1] * 60 + parts[2]);
  return 0;
}

function bindVideoPreviewState(target, timer, progress, item) {
  const state = {
    currentTime: 0,
    duration: parseVideoDuration(item?.duration),
    playbackRate: 1,
    poster: String(item?.poster || ""),
    bufferStatusUrl: String(item?.buffer_status_url || ""),
    bufferControlUrl: String(item?.buffer_control_url || ""),
    downloadStatus: "paused",
    downloadDesiredStatus: "paused",
    downloadProgress: 0,
    downloadTrackingStarted: false,
    downloadPollTimer: null,
    downloadControlTimer: null,
    downloadControlBusy: false,
    downloadControl: null,
    update(currentTime = 0, duration = 0) {
      const nextDuration = Number.isFinite(duration) && duration > 0
        ? duration
        : this.duration;
      if (nextDuration > 0) this.duration = nextDuration;
      const nextTime = Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
      this.currentTime = this.duration > 0 ? Math.min(nextTime, this.duration) : nextTime;
      const elapsedLabel = formatViewerVideoTime(this.currentTime);
      const durationLabel = this.duration > 0 ? formatViewerVideoTime(this.duration) : "";
      timer.textContent = `${elapsedLabel}${durationLabel ? `/${durationLabel}` : ""}`;
      const ratio = this.duration > 0
        ? Math.min(1, Math.max(0, this.currentTime / this.duration))
        : 0;
      progress.style.setProperty("--video-progress", `${ratio * 100}%`);
    },
  };
  target.videoPreviewState = state;
  state.update();
  return state;
}

function bindAudioDownloadState(frame, audio, item) {
  const state = {
    currentTime: 0,
    duration: parseVideoDuration(item?.duration),
    bufferStatusUrl: String(item?.buffer_status_url || ""),
    bufferControlUrl: String(item?.buffer_control_url || ""),
    downloadMediaLabel: item?.type === "voice" ? "Голосовое сообщение" : "Аудио",
    downloadStatus: "paused",
    downloadDesiredStatus: "paused",
    downloadProgress: 0,
    downloadTrackingStarted: false,
    downloadPollTimer: null,
    downloadControlTimer: null,
    downloadControlBusy: false,
    downloadControl: null,
    audioElement: audio,
    update(currentTime = 0, duration = 0) {
      const nextDuration = Number.isFinite(duration) && duration > 0
        ? duration
        : this.duration;
      if (nextDuration > 0) this.duration = nextDuration;
      this.currentTime = Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
      updateVoicePlayer(audio);
    },
  };
  audio.mediaDownloadState = state;
  frame.mediaDownloadState = state;
  return state;
}

function renderVideoDownloadState(state, snapshot = {}) {
  const control = state?.downloadControl;
  if (!control) return;
  const metadataDuration = parseVideoDuration(snapshot.duration);
  if (metadataDuration > 0 && metadataDuration !== state.duration) {
    state.update(state.currentTime, metadataDuration);
  }
  const progress = Number.isFinite(Number(snapshot.progress))
    ? Math.min(1, Math.max(0, Number(snapshot.progress)))
    : state.downloadProgress || 0;
  const reportedStatus = String(snapshot.status || state.downloadStatus || "paused");
  let status = state.downloadPausePending && reportedStatus === "downloading"
    ? "paused"
    : reportedStatus;
  const commandPending = Boolean(state.downloadControlBusy || state.downloadControlTimer);
  if (commandPending && status !== "complete") {
    status = state.downloadDesiredStatus || status;
  } else if (!commandPending) {
    state.downloadDesiredStatus = status;
  }
  state.downloadProgress = progress;
  state.downloadStatus = status;
  const percentValue = progress * 100;
  control.style.setProperty("--download-progress", `${percentValue}%`);
  control.classList.toggle("is-downloading", status === "downloading");
  control.classList.toggle("is-complete", status === "complete");
  control.classList.toggle("is-empty", progress <= 0);
  control.classList.remove("hidden");
  const mediaLabel = state.downloadMediaLabel || "Видео";
  control.setAttribute(
    "aria-label",
    status === "complete"
      ? `${mediaLabel} загружено на сайт`
      : status === "downloading"
      ? "Поставить загрузку на паузу"
      : "Продолжить загрузку",
  );
  control.title = control.getAttribute("aria-label");
  if (state.audioElement) updateVoicePlayer(state.audioElement);
  if (
    !photoViewer.classList.contains("hidden")
    && photoZoom.sourceVideo?.videoPreviewState === state
  ) {
    updateViewerVideoControls();
  }
}

async function primeVideoDownloadMetadata(state) {
  if (!state?.bufferStatusUrl || state.downloadMetadataRequested) return;
  state.downloadMetadataRequested = true;
  try {
    const response = await fetch(state.bufferStatusUrl, { cache: "no-store" });
    if (response.ok) renderVideoDownloadState(state, await response.json());
  } catch (_) {
    state.downloadMetadataRequested = false;
  }
}

const videoDownloadMetadataObserver = "IntersectionObserver" in window
  ? new IntersectionObserver((entries, observer) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      observer.unobserve(entry.target);
      void primeVideoDownloadMetadata(entry.target.videoDownloadState);
    });
  }, { rootMargin: "220px 0px" })
  : null;

async function refreshVideoDownloadState(state) {
  if (!state?.bufferStatusUrl || !state.downloadTrackingStarted) return;
  try {
    const response = await fetch(state.bufferStatusUrl, { cache: "no-store" });
    if (response.ok) renderVideoDownloadState(state, await response.json());
  } catch (_) {
    // The video itself remains usable if Telegram is temporarily unavailable.
  }
  clearTimeout(state.downloadPollTimer);
  if (!state.downloadControl?.isConnected) return;
  state.downloadPollTimer = setTimeout(
    () => void refreshVideoDownloadState(state),
    state.downloadStatus === "downloading" ? 900 : 2500,
  );
}

function activateVideoDownloadTracking(state) {
  if (!state?.bufferStatusUrl) return;
  if (state.downloadTrackingStarted) return;
  state.downloadTrackingStarted = true;
  void refreshVideoDownloadState(state);
}

let videoDownloadRequestQueue = Promise.resolve();

function sendVideoDownloadControlRequest(url, action) {
  const send = async () => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    });
    if (!response.ok) throw new Error("Media buffer control failed");
    return response.json();
  };
  const request = videoDownloadRequestQueue.then(send, send);
  videoDownloadRequestQueue = request.then(() => undefined, () => undefined);
  return request;
}

function markOtherVideoDownloadsPaused(activeState) {
  document.querySelectorAll(".video-download-control").forEach((control) => {
    const otherState = control.videoDownloadState;
    if (!otherState || otherState === activeState || otherState.downloadStatus === "complete") {
      return;
    }
    clearTimeout(otherState.downloadControlTimer);
    otherState.downloadControlTimer = null;
    otherState.downloadDesiredStatus = "paused";
    otherState.downloadPausePending = false;
    otherState.downloadStatus = "paused";
    renderVideoDownloadState(otherState, {
      status: "paused",
      progress: otherState.downloadProgress,
    });
  });
}

async function flushVideoDownloadControl(state) {
  if (!state?.bufferControlUrl) return;
  state.downloadControlTimer = null;
  if (state.downloadControlBusy) return;
  state.downloadControlBusy = true;
  let latestSnapshot = null;
  try {
    while (true) {
      const desiredStatus = state.downloadDesiredStatus;
      const action = desiredStatus === "downloading" ? "resume" : "pause";
      latestSnapshot = await sendVideoDownloadControlRequest(
        state.bufferControlUrl,
        action,
      );
      if (desiredStatus === state.downloadDesiredStatus) {
        if (desiredStatus === "downloading") {
          markOtherVideoDownloadsPaused(state);
        }
        break;
      }
      clearTimeout(state.downloadControlTimer);
      state.downloadControlTimer = null;
    }
  } catch (_) {
    state.downloadDesiredStatus = "paused";
    state.downloadStatus = "paused";
  } finally {
    state.downloadControlBusy = false;
    state.downloadPausePending = false;
  }
  renderVideoDownloadState(state, latestSnapshot || {});
  activateVideoDownloadTracking(state);
}

function controlVideoDownload(state, action) {
  if (!state?.bufferControlUrl || state.downloadStatus === "complete") return;
  const desiredStatus = action === "pause" ? "paused" : "downloading";
  state.downloadDesiredStatus = desiredStatus;
  state.downloadPausePending = desiredStatus === "paused";
  state.downloadStatus = desiredStatus;
  clearTimeout(state.downloadControlTimer);
  state.downloadControlTimer = setTimeout(
    () => void flushVideoDownloadControl(state),
    140,
  );
  renderVideoDownloadState(state);
}

function attachVideoDownloadControl(host, state) {
  if (!state?.bufferStatusUrl || !state.bufferControlUrl) return;
  const control = document.createElement("span");
  control.className = "video-download-control is-empty";
  control.setAttribute("role", "button");
  control.setAttribute("tabindex", "0");
  control.innerHTML = `
    <svg class="video-download-icon resume-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6.8 17 12l-8 5.2V6.8Z"/></svg>
    <svg class="video-download-icon pause-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 7v10M15 7v10"/></svg>
    <svg class="video-download-icon complete-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 12.5 3.2 3.2L17.5 8"/></svg>`;
  const toggleDownload = (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (state.downloadStatus === "complete") return;
    const currentIntent = state.downloadDesiredStatus || state.downloadStatus;
    const action = currentIntent === "downloading" ? "pause" : "resume";
    controlVideoDownload(state, action);
  };
  control.addEventListener("click", toggleDownload);
  control.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") toggleDownload(event);
  });
  state.downloadControl = control;
  control.videoDownloadState = state;
  host.videoDownloadState = state;
  renderVideoDownloadState(state);
  host.append(control);
  if (videoDownloadMetadataObserver) videoDownloadMetadataObserver.observe(host);
  else void primeVideoDownloadMetadata(state);
}

function attachVideoFileDownload(host, post, item) {
  const mediaIndex = post?.media?.indexOf(item);
  if (!post?.id || !Number.isInteger(mediaIndex) || mediaIndex < 0) return;
  const control = document.createElement("span");
  control.className = "video-file-download";
  control.setAttribute("role", "button");
  control.setAttribute("tabindex", "0");
  const mediaLabel = item.type === "animation"
    ? "Скачать GIF"
    : item.type === "audio"
    ? "Скачать аудио"
    : item.type === "voice"
    ? "Скачать голосовое сообщение"
    : "Скачать видео";
  control.setAttribute("aria-label", mediaLabel);
  control.title = `${mediaLabel}${item.format ? ` · ${item.format}` : ""}`;
  control.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v11m0 0 4-4m-4 4-4-4M5 16v2.3A1.7 1.7 0 0 0 6.7 20h10.6a1.7 1.7 0 0 0 1.7-1.7V16"/></svg>';
  const startDownload = (event) => {
    event.preventDefault();
    event.stopPropagation();
    const link = document.createElement("a");
    link.href = `/api/posts/${post.id}/media/${mediaIndex}/download`;
    link.download = "";
    document.body.append(link);
    link.click();
    link.remove();
    showToast("Скачивание началось");
  };
  control.addEventListener("click", startDownload);
  control.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") startDownload(event);
  });
  host.append(control);
}

function videoThumbnailFallback(post, item) {
  if (item?.telegram_thumbnail_fallback_url) {
    return item.telegram_thumbnail_fallback_url;
  }
  const mediaIndex = post?.media?.indexOf(item);
  if (!post?.id || !Number.isInteger(mediaIndex) || mediaIndex < 0) return "";
  return `/api/posts/${post.id}/media/${mediaIndex}/thumbnail`;
}

function renderVisualCollage(container, items, post = null) {
  const visibleItems = items.slice(0, 4);
  const viewerGallery = items.map((item) => {
    const video = ["video", "animation"].includes(item.type) && !isImageGif(item);
    return {
      source: item.display_url || item.url,
      fallbackSource: item.telegram_fallback_url || "",
      type: video ? "video" : "photo",
      isAnimation: item.type === "animation",
      sourceVideo: null,
      sourceElement: null,
      post,
      item,
      mediaIndex: post?.media?.indexOf(item) ?? -1,
    };
  });
  container.classList.add("has-photo-collage");
  const collage = document.createElement("div");
  collage.className = `photo-collage photo-collage-${visibleItems.length}`;
  collage.setAttribute("aria-label", `Медиа: ${items.length}`);

  visibleItems.forEach((item, index) => {
    const tile = document.createElement("button");
    tile.className = "photo-collage-item";
    tile.type = "button";
    const isVideo = ["video", "animation"].includes(item.type) && !isImageGif(item);
    tile.classList.toggle("media-collage-video", isVideo);
    if (isVideo) {
      const mediaLabel = item.type === "animation" ? "GIF" : "видео";
      tile.setAttribute("aria-label", `Открыть ${mediaLabel} ${index + 1} из ${items.length}`);
      const preview = document.createElement("img");
      preview.className = "media-collage-video-poster";
      preview.alt = "Превью видео";
      preview.loading = "lazy";
      preview.referrerPolicy = "no-referrer";
      if (item.poster) {
        addImageProxyFallback(preview, item.poster, videoThumbnailFallback(post, item));
        addFreshPostMediaFallback(
          preview,
          post,
          item,
          post?.media?.indexOf(item) ?? -1,
          { poster: true },
        );
        deferMediaSource(preview, item.poster);
      }
      else preview.classList.add("media-collage-no-poster");
      const play = document.createElement("span");
      play.className = "media-collage-play";
      play.setAttribute("aria-hidden", "true");
      play.innerHTML = '<svg viewBox="0 0 24 24"><path d="M8 5v14l10-7L8 5Z"/></svg>';
      if (item.type === "video") {
        const status = document.createElement("span");
        status.className = "comment-video-status media-collage-video-status";
        const timer = document.createElement("span");
        const progress = document.createElement("span");
        progress.className = "comment-video-progress";
        status.append(timer);
        tile.append(preview, status, progress, play);
        const previewState = bindVideoPreviewState(tile, timer, progress, item);
        attachVideoDownloadControl(tile, previewState);
      } else {
        tile.append(preview, play);
      }
      attachVideoFileDownload(tile, post, item);
      viewerGallery[index].sourceVideo = item.type === "video" ? tile : null;
      tile.addEventListener("click", () => {
        if (usesInAppVideoFullscreen() && item.type === "video") {
          openVideoInFullscreen(item.url, tile, false, item.telegram_fallback_url);
          return;
        }
        openPhotoViewer(
          item.url,
          "video",
          item.type === "video" ? tile : null,
          viewerGallery,
          index,
          item.type === "animation",
          item.telegram_fallback_url,
        );
      });
    } else {
      tile.setAttribute("aria-label", `Открыть фотографию ${index + 1} из ${items.length}`);
      const image = createPostPhoto(item, items.length, index, post);
      viewerGallery[index].sourceElement = image;
      tile.append(image);
      tile.addEventListener("click", () => openPhotoViewer(
        currentImageViewerSource(image, item.url),
        "photo",
        null,
        viewerGallery,
        index,
        false,
        item.telegram_fallback_url || item.url,
      ));
      tile.addEventListener("wheel", (event) => {
        if (!event.ctrlKey) return;
        event.preventDefault();
        openPhotoViewer(
          currentImageViewerSource(image, item.url),
          "photo",
          null,
          viewerGallery,
          index,
          false,
          item.telegram_fallback_url || item.url,
        );
        changePhotoZoom(event.deltaY < 0 ? 1.18 : 0.85);
      }, { passive: false });
    }
    if (index === 3 && items.length > 4) {
      const more = document.createElement("span");
      more.className = "photo-collage-more";
      more.textContent = `+${items.length - 4}`;
      tile.append(more);
    }
    attachTelegramMediaSpoiler(tile, item);
    collage.append(tile);
  });
  container.append(collage);
}

function formatVoiceTime(value) {
  const seconds = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

let syncingSharedAudioSettings = false;

function applySavedAudioSettings(media) {
  if (!(media instanceof HTMLMediaElement)) return;
  const saved = getSavedVideoAudio();
  syncingSharedAudioSettings = true;
  media.volume = saved.volume;
  media.muted = saved.muted;
  syncingSharedAudioSettings = false;
}

function saveSharedAudioSettings(audio) {
  if (!(audio instanceof HTMLMediaElement) || syncingSharedAudioSettings) return;
  const volume = Math.min(1, Math.max(0, Number(audio.volume) || 0));
  const muted = Boolean(audio.muted || volume === 0);
  try {
    localStorage.setItem(VIDEO_AUDIO_STORAGE_KEY, JSON.stringify({ volume, muted }));
  } catch (_) {}
  syncingSharedAudioSettings = true;
  document.querySelectorAll('[data-shared-audio="true"]').forEach((media) => {
    if (!(media instanceof HTMLMediaElement) || media === audio) return;
    media.volume = volume;
    media.muted = muted;
    if (media === activeVoiceAudio) updateVoicePlayer(media);
  });
  syncingSharedAudioSettings = false;
}

function setVoiceMediaLoading(audio, isLoading) {
  if (!audio) return;
  audio.dataset.mediaLoading = isLoading ? "true" : "false";
  audio.voiceBinding?.loading?.classList.toggle("hidden", !isLoading);
  if (voiceTopPlayer && activeVoiceAudio === audio) {
    voiceTopPlayer.loading.classList.toggle("hidden", !isLoading);
  }
}

function getContiguousMediaBufferProgress(media, duration) {
  if (!media?.buffered || !Number.isFinite(duration) || duration <= 0) return 0;
  let bufferedEnd = 0;
  try {
    for (let index = 0; index < media.buffered.length; index += 1) {
      const rangeStart = media.buffered.start(index);
      const rangeEnd = media.buffered.end(index);
      if (rangeStart > bufferedEnd + 0.25) break;
      bufferedEnd = Math.max(bufferedEnd, rangeEnd);
    }
  } catch (_) {
    return 0;
  }
  return Math.min(1, Math.max(0, bufferedEnd / duration));
}

function previewVoiceSeek(audio, ratio) {
  const targetRatio = Math.min(1, Math.max(0, Number(ratio) || 0));
  audio.dataset.voiceSeekProgress = String(targetRatio);
  updateVoicePlayer(audio);
  return targetRatio;
}

function commitVoiceSeek(audio, ratio) {
  if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
  const targetRatio = previewVoiceSeek(audio, ratio);
  const seekGeneration = (audio.voiceSeekGeneration || 0) + 1;
  audio.voiceSeekGeneration = seekGeneration;
  const bufferedProgress = getContiguousMediaBufferProgress(audio, audio.duration);
  if (targetRatio > bufferedProgress + 0.002) setVoiceMediaLoading(audio, true);
  const finishSeek = () => {
    if (audio.voiceSeekGeneration !== seekGeneration) return;
    delete audio.dataset.voiceSeekProgress;
    updateVoicePlayer(audio);
  };
  audio.addEventListener("seeked", finishSeek, { once: true });
  try {
    audio.currentTime = targetRatio * audio.duration;
  } catch (_) {
    finishSeek();
    return;
  }
  setTimeout(finishSeek, 8000);
}

function scheduleVoiceSeek(audio, ratio, delay = 90) {
  if (!audio) return;
  const targetRatio = previewVoiceSeek(audio, ratio);
  clearTimeout(audio.voiceSeekCommitTimer);
  audio.voiceSeekCommitTimer = setTimeout(() => {
    audio.voiceSeekCommitTimer = null;
    commitVoiceSeek(audio, targetRatio);
  }, delay);
}

function updateVoicePlayer(audio) {
  const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
  const current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  const progress = duration > 0 ? Math.min(1, Math.max(0, current / duration)) : 0;
  const pendingSeekProgress = Number(audio.dataset.voiceSeekProgress);
  const isSeeking = Number.isFinite(pendingSeekProgress);
  const displayProgress = isSeeking
    ? Math.min(1, Math.max(0, pendingSeekProgress))
    : progress;
  const displayCurrent = isSeeking && duration > 0
    ? displayProgress * duration
    : current;
  const bufferProgress = Math.max(
    progress,
    getContiguousMediaBufferProgress(audio, duration),
    Number(audio.mediaDownloadState?.downloadProgress) || 0,
  );
  const binding = audio.voiceBinding;
  if (binding) {
    binding.loading?.classList.toggle("hidden", audio.dataset.mediaLoading !== "true");
    binding.play.classList.toggle("playing", !audio.paused);
    binding.play.setAttribute("aria-label", audio.paused ? "Play voice message" : "Pause");
    binding.waveform.style.setProperty("--voice-progress", `${displayProgress * 100}%`);
    binding.waveform.style.setProperty("--voice-buffer", `${bufferProgress * 100}%`);
    const bars = binding.waveform.querySelectorAll("span");
    if (bars.length) {
      const playedBars = Math.round(displayProgress * bars.length);
      const bufferedBars = Math.round(bufferProgress * bars.length);
      bars.forEach((bar, index) => {
        bar.classList.toggle("buffered", index < bufferedBars);
        bar.classList.toggle("played", index < playedBars);
      });
    }
    // Telegram keeps the original duration visible before the user starts
    // listening; metadata loading alone should not turn it into "0:00 / …".
    binding.meta.textContent = (isSeeking || current > 0) && duration > 0
      ? `${formatVoiceTime(displayCurrent)} / ${formatVoiceTime(duration)}`
      : (binding.fallbackDuration || (duration > 0 ? formatVoiceTime(duration) : "00:00"));
  }
  if (!voiceTopPlayer || activeVoiceAudio !== audio) return;
  voiceTopPlayer.loading.classList.toggle("hidden", audio.dataset.mediaLoading !== "true");
  voiceTopPlayer.play.classList.toggle("playing", !audio.paused);
  voiceTopPlayer.current.textContent = formatVoiceTime(displayCurrent);
  voiceTopPlayer.progress.value = String(Math.round(displayProgress * 1000));
  voiceTopPlayer.progress.style.setProperty("--range-fill", `${displayProgress * 100}%`);
  voiceTopPlayer.progress.style.setProperty("--buffer-fill", `${bufferProgress * 100}%`);
  voiceTopPlayer.volume.value = String(audio.muted ? 0 : audio.volume);
  voiceTopPlayer.volume.style.setProperty("--range-fill", `${(audio.muted ? 0 : audio.volume) * 100}%`);
  voiceTopPlayer.mute.classList.toggle("muted", audio.muted || audio.volume === 0);
  voiceTopPlayer.speed.textContent = `${audio.playbackRate.toFixed(1)}x`;
  voiceTopPlayer.speedRange.value = String(audio.playbackRate);
  voiceTopPlayer.speedRange.style.setProperty("--range-fill", `${((audio.playbackRate - .1) / 2.9) * 100}%`);
  voiceTopPlayer.root.classList.remove("hidden");
}

function ensureVoiceTopPlayer() {
  if (voiceTopPlayer) return voiceTopPlayer;
  const root = document.createElement("section");
  root.className = "voice-top-player hidden";
  root.setAttribute("aria-label", "Voice player");
  root.innerHTML = `
    <button class="voice-top-icon voice-top-play" type="button" aria-label="Play"><svg class="voice-top-play-icon" viewBox="0 0 24 24" aria-hidden="true"><path class="voice-top-play-start" d="M8 5.9v12.2c0 .8.9 1.3 1.6.8l8-6.1a1 1 0 0 0 0-1.6l-8-6.1A1 1 0 0 0 8 5.9Z"/><path class="voice-top-play-pause" d="M7.4 5.5h3.2v13H7.4Zm6 0h3.2v13h-3.2Z"/></svg></button>
    <strong class="voice-top-title">Voice message</strong>
    <span class="voice-top-loading loading-squares hidden" aria-label="Загрузка"><i></i><i></i><i></i></span>
    <span class="voice-top-current">0:00</span>
    <div class="voice-top-progress-wrap"><input class="voice-top-progress" type="range" min="0" max="1000" step="1" value="0" aria-label="Seek audio"></div>
    <div class="voice-top-volume-wrap">
      <button class="voice-top-icon voice-top-mute" type="button" aria-label="Mute"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2.5 7v6h3l4 3.2V3.8L5.5 7h-3Z"/><path class="voice-sound-on" d="M12.5 7.1a4 4 0 0 1 0 5.8M15 4.8a7 7 0 0 1 0 10.4"/><path class="voice-sound-off" d="m12.5 8 4 4m0-4-4 4"/></svg></button>
      <div class="voice-top-volume-popover"><input class="voice-top-volume" type="range" min="0" max="1" step="0.01" value="0.1" style="--range-fill: 10%" aria-label="Volume"></div>
    </div>
    <div class="voice-top-speed-wrap">
      <button class="voice-top-speed" type="button" aria-expanded="false">1.0x</button>
      <div class="voice-top-speed-popover">
        <div class="voice-top-speed-fine"><strong class="voice-top-speed-value">1.0x</strong><input class="voice-top-speed-range" type="range" min="0.1" max="3" step="0.1" value="1" aria-label="Speed"></div>
        <div class="voice-top-speed-presets">
          <button type="button" data-voice-speed="0.5"><span>0.5x</span><span>Slow</span></button>
          <button type="button" data-voice-speed="1"><span>1.0x</span><span>Normal</span></button>
          <button type="button" data-voice-speed="1.2"><span>1.2x</span><span>Medium</span></button>
          <button type="button" data-voice-speed="1.5"><span>1.5x</span><span>Fast</span></button>
          <button type="button" data-voice-speed="1.7"><span>1.7x</span><span>Very fast</span></button>
          <button type="button" data-voice-speed="2"><span>2x</span><span>Super fast</span></button>
        </div>
      </div>
    </div>
    <button class="voice-top-icon voice-top-close" type="button" aria-label="Close">×</button>`;
  document.body.append(root);
  voiceTopPlayer = {
    root,
    play: root.querySelector(".voice-top-play"),
    title: root.querySelector(".voice-top-title"),
    loading: root.querySelector(".voice-top-loading"),
    current: root.querySelector(".voice-top-current"),
    progress: root.querySelector(".voice-top-progress"),
    mute: root.querySelector(".voice-top-mute"),
    volume: root.querySelector(".voice-top-volume"),
    speed: root.querySelector(".voice-top-speed"),
    speedRange: root.querySelector(".voice-top-speed-range"),
    speedValue: root.querySelector(".voice-top-speed-value"),
  };
  const speedWrap = root.querySelector(".voice-top-speed-wrap");
  const closeVoiceSpeedMenu = () => {
    root.classList.remove("speed-open");
    voiceTopPlayer.speed.setAttribute("aria-expanded", "false");
  };
  let dragStart = null;
  root.addEventListener("pointerdown", (event) => {
    // Touch pointers do not consistently expose MouseEvent.button. Treat a
    // touch outside controls as a drag so page scrolling cannot reset it.
    if (
      (event.pointerType === "mouse" && event.button !== 0)
      || event.target.closest("button, input, a, .voice-top-speed-wrap, .voice-top-volume-wrap")
    ) return;
    const rect = root.getBoundingClientRect();
    dragStart = {
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
    };
    root.classList.add("moved", "dragging");
    root.style.right = "auto";
    root.style.bottom = "auto";
    root.style.left = `${rect.left}px`;
    root.style.top = `${rect.top}px`;
    try {
      root.setPointerCapture(event.pointerId);
    } catch (_) {
      // Older mobile browsers can continue the drag without pointer capture.
    }
    event.preventDefault();
  });
  root.addEventListener("pointermove", (event) => {
    if (!dragStart || event.pointerId !== dragStart.pointerId) return;
    event.preventDefault();
    const width = root.offsetWidth;
    const height = root.offsetHeight;
    const left = Math.min(Math.max(0, event.clientX - dragStart.offsetX), Math.max(0, window.innerWidth - width));
    const top = Math.min(Math.max(0, event.clientY - dragStart.offsetY), Math.max(0, window.innerHeight - height));
    root.style.left = `${left}px`;
    root.style.top = `${top}px`;
  });
  const finishVoicePlayerDrag = (event) => {
    if (!dragStart || event.pointerId !== dragStart.pointerId) return;
    if (root.hasPointerCapture(event.pointerId)) root.releasePointerCapture(event.pointerId);
    dragStart = null;
    root.classList.remove("dragging");
  };
  root.addEventListener("pointerup", finishVoicePlayerDrag);
  root.addEventListener("pointercancel", finishVoicePlayerDrag);
  root.addEventListener("lostpointercapture", finishVoicePlayerDrag);
  voiceTopPlayer.play.addEventListener("click", () => {
    if (!activeVoiceAudio) return;
    if (activeVoiceAudio.paused) {
      resumeAudioSiteDownload(activeVoiceAudio);
      if (activeVoiceAudio.classList?.contains("round-video-media")) {
        activeVoiceAudio.dispatchEvent(new Event("roundvideoplayrequest"));
      } else {
        activeVoiceAudio.play().catch(() => {});
      }
    } else {
      if (activeVoiceAudio.classList?.contains("round-video-media")) {
        activeVoiceAudio.dispatchEvent(new Event("roundvideocancel"));
      }
      activeVoiceAudio.pause();
    }
  });
  const previewTopPlayerAudioSeek = () => {
    if (!activeVoiceAudio || !Number.isFinite(activeVoiceAudio.duration) || activeVoiceAudio.duration <= 0) return;
    previewVoiceSeek(activeVoiceAudio, Number(voiceTopPlayer.progress.value) / 1000);
  };
  const commitTopPlayerAudioSeek = () => {
    if (!activeVoiceAudio || !Number.isFinite(activeVoiceAudio.duration) || activeVoiceAudio.duration <= 0) return;
    scheduleVoiceSeek(activeVoiceAudio, Number(voiceTopPlayer.progress.value) / 1000);
  };
  // Dragging a range input fires dozens of input events. Each used to start
  // another byte-range request to Telegram, so a single rewind could cancel
  // itself. Seek once when the thumb is released instead.
  voiceTopPlayer.progress.addEventListener("input", previewTopPlayerAudioSeek);
  voiceTopPlayer.progress.addEventListener("change", commitTopPlayerAudioSeek);
  voiceTopPlayer.mute.addEventListener("click", () => {
    if (!activeVoiceAudio) return;
    activeVoiceAudio.muted = !activeVoiceAudio.muted;
    saveSharedAudioSettings(activeVoiceAudio);
    updateVoicePlayer(activeVoiceAudio);
  });
  voiceTopPlayer.volume.addEventListener("input", () => {
    if (!activeVoiceAudio) return;
    activeVoiceAudio.volume = Number(voiceTopPlayer.volume.value);
    activeVoiceAudio.muted = activeVoiceAudio.volume === 0;
    saveSharedAudioSettings(activeVoiceAudio);
    updateVoicePlayer(activeVoiceAudio);
  });
  const setSpeed = (value) => {
    if (!activeVoiceAudio) return;
    activeVoiceAudio.playbackRate = Math.min(3, Math.max(.1, Math.round(Number(value) * 10) / 10));
    voiceTopPlayer.speedValue.textContent = `${activeVoiceAudio.playbackRate.toFixed(1)}x`;
    voiceTopPlayer.speed.textContent = `${activeVoiceAudio.playbackRate.toFixed(1)}x`;
    voiceTopPlayer.speedRange.value = String(activeVoiceAudio.playbackRate);
    voiceTopPlayer.speedRange.style.setProperty(
      "--range-fill",
      `${((activeVoiceAudio.playbackRate - .1) / 2.9) * 100}%`,
    );
  };
  voiceTopPlayer.speedRange.addEventListener("input", () => setSpeed(voiceTopPlayer.speedRange.value));
  root.querySelectorAll("[data-voice-speed]").forEach((button) => button.addEventListener("click", () => {
    setSpeed(button.dataset.voiceSpeed);
    closeVoiceSpeedMenu();
  }));
  voiceTopPlayer.speed.addEventListener("click", () => {
    const opened = root.classList.toggle("speed-open");
    voiceTopPlayer.speed.setAttribute("aria-expanded", String(opened));
  });
  document.addEventListener("pointerdown", (event) => {
    if (!root.classList.contains("speed-open") || speedWrap.contains(event.target)) return;
    closeVoiceSpeedMenu();
  }, true);
  root.querySelector(".voice-top-close").addEventListener("click", () => {
    resetAllAudioMessages();
  });
  return voiceTopPlayer;
}

function resumeAudioSiteDownload(audio) {
  const state = audio?.mediaDownloadState;
  if (!state?.bufferControlUrl || state.downloadStatus === "complete") return;
  activateVideoDownloadTracking(state);
  if ((state.downloadDesiredStatus || state.downloadStatus) !== "downloading") {
    controlVideoDownload(state, "resume");
  }
}

function activateVoicePlayer(audio, title) {
  if (activeVoiceAudio && activeVoiceAudio !== audio) {
    if (activeVoiceAudio.classList?.contains("round-video-media")) {
      activeVoiceAudio.dispatchEvent(new Event("roundvideocancel"));
    }
    activeVoiceAudio.pause();
  }
  applySavedAudioSettings(audio);
  activeVoiceAudio = audio;
  const player = ensureVoiceTopPlayer();
  player.title.textContent = title || "Voice message";
  player.loading.classList.toggle("hidden", audio.dataset.mediaLoading !== "true");
  updateVoicePlayer(audio);
}

function resetAllAudioMessages() {
  activeVoiceAudio = null;
  document.querySelectorAll("audio, video.round-video-media").forEach((audio) => {
    if (audio.classList?.contains("round-video-media")) {
      audio.dispatchEvent(new Event("roundvideocancel"));
    }
    audio.pause();
    clearTimeout(audio.voiceSeekCommitTimer);
    audio.voiceSeekCommitTimer = null;
    audio.voiceSeekGeneration = (audio.voiceSeekGeneration || 0) + 1;
    delete audio.dataset.voiceSeekProgress;
    setVoiceMediaLoading(audio, false);
    try {
      audio.currentTime = 0;
    } catch (_) {}
    if (audio.classList?.contains("round-video-media")) {
      const deferredSource = audio.dataset.deferredSrc
        || audio.currentSrc
        || audio.getAttribute("src");
      if (deferredSource) {
        audio.removeAttribute("src");
        audio.dataset.deferredSrc = deferredSource;
        audio.load();
      }
    }
    updateVoicePlayer(audio);
  });
  if (!voiceTopPlayer) return;
  voiceTopPlayer.play.classList.remove("playing");
  voiceTopPlayer.current.textContent = "0:00";
  if (voiceTopPlayer.progress) {
    voiceTopPlayer.progress.value = "0";
    voiceTopPlayer.progress.style.setProperty("--range-fill", "0%");
    voiceTopPlayer.progress.style.setProperty("--buffer-fill", "0%");
  }
  voiceTopPlayer.root.classList.remove("speed-open");
  voiceTopPlayer.speed.setAttribute("aria-expanded", "false");
  voiceTopPlayer.root.classList.add("hidden");
}

function seekVoiceMessage(audio, ratio) {
  const targetRatio = Math.min(1, Math.max(0, Number(ratio) || 0));
  const setPosition = () => {
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return false;
    scheduleVoiceSeek(audio, targetRatio);
    return true;
  };
  // On the first click a lazy <audio> has no duration yet.  Remember the
  // requested point and apply it as soon as the browser has read metadata.
  if (!setPosition()) {
    audio.dataset.pendingVoiceSeek = String(targetRatio);
    audio.addEventListener("loadedmetadata", () => {
      const pending = Number(audio.dataset.pendingVoiceSeek);
      delete audio.dataset.pendingVoiceSeek;
      if (Number.isFinite(pending)) {
        const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
        if (duration > 0) scheduleVoiceSeek(audio, pending);
      }
    }, { once: true });
  }
}

function createVoiceMessage(container, item, post = null) {
  const frame = document.createElement("div");
  const isAudio = item.type === "audio";
  const isPlayable = item.playable !== false && !item.auth_required;
  const telegramAuthRequired = Boolean(item.auth_required || !isPlayable);
  frame.className = `voice-frame ${isAudio ? "audio-message" : "voice-message"}${isPlayable ? "" : " audio-unavailable"}`;
  const play = document.createElement("button");
  play.className = "voice-play";
  play.type = "button";
  play.setAttribute("aria-label", "Play voice message");
  play.innerHTML = '<span class="voice-play-triangle"></span><span class="voice-pause-bars"></span>';
  if (!isPlayable) {
    play.setAttribute("aria-label", "Авторизоваться в Telegram");
    play.classList.add("telegram-auth-play");
  }
  const waveform = document.createElement("button");
  waveform.className = "voice-waveform";
  waveform.type = "button";
  waveform.setAttribute("aria-label", "Seek voice message");
  const waveformValues = Array.isArray(item.waveform) ? item.waveform : [];
  if (waveformValues.length) {
    const maxWaveformValue = Math.max(...waveformValues, 1);
    waveform.classList.add("has-waveform");
    for (const value of waveformValues) {
      const bar = document.createElement("span");
      const height = Math.max(9, Math.round((Number(value) / maxWaveformValue) * 100));
      bar.style.setProperty("--wave-height", `${height}%`);
      waveform.append(bar);
    }
  }
  const meta = document.createElement("span");
  meta.className = "voice-meta";
  meta.textContent = item.duration || "00:00";
  const audio = document.createElement("audio");
  audio.preload = "none";
  audio.dataset.sharedAudio = "true";
  const savedAudio = getSavedVideoAudio();
  audio.volume = savedAudio.volume;
  audio.muted = savedAudio.muted;
  if (isPlayable) {
    const source = item.direct_media
      ? item.url
      : `/api/audio-proxy?url=${encodeURIComponent(item.url)}`;
    // Audio is strictly click-to-load. Keeping it out of the viewport media
    // observer also prevents a long list of tracks from opening range requests.
    audio.dataset.deferredSrc = source;
    audio.classList.add("media-deferred");
    audio.setAttribute("aria-busy", "true");
  }
  audio.voiceBinding = {
    play,
    waveform,
    meta,
    fallbackDuration: item.duration || "",
  };
  const mediaIndex = post?.media?.indexOf(item);
  const hasDownloadControls = isPlayable && Boolean(
    post?.id && Number.isInteger(mediaIndex) && mediaIndex >= 0,
  );
  const downloadState = hasDownloadControls
    ? bindAudioDownloadState(frame, audio, item)
    : null;
  const label = isAudio
    ? (item.title || "Аудиозапись")
    : (container.closest(".post-card")?.querySelector(".channel-title")?.textContent || "Голосовое сообщение");
  const prepareAndToggle = () => {
    if (!isPlayable) {
      openTelegramAuthFromMedia();
      return;
    }
    activateVoicePlayer(audio, label);
    if (audio.dataset.deferredSrc || audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
      setVoiceMediaLoading(audio, true);
    }
    if (audio.paused) resumeAudioSiteDownload(audio);
    if (audio.dataset.deferredSrc) loadDeferredMedia(audio);
    if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
  };
  play.addEventListener("click", prepareAndToggle);
  waveform.addEventListener("click", (event) => {
    if (!isPlayable) {
      openTelegramAuthFromMedia(event);
      return;
    }
    resumeAudioSiteDownload(audio);
    if (audio.dataset.deferredSrc) loadDeferredMedia(audio);
    const rect = waveform.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    seekVoiceMessage(audio, ratio);
    activateVoicePlayer(audio, label);
  });
  for (const eventName of ["loadedmetadata", "loadeddata", "durationchange", "progress", "canplay", "timeupdate", "play", "pause", "volumechange", "ratechange", "ended"]) {
    audio.addEventListener(eventName, () => updateVoicePlayer(audio));
  }
  for (const eventName of ["loadstart", "waiting", "stalled", "seeking"]) {
    audio.addEventListener(eventName, () => setVoiceMediaLoading(audio, true));
  }
  for (const eventName of ["canplay", "playing", "seeked", "ended", "error", "abort"]) {
    audio.addEventListener(eventName, () => setVoiceMediaLoading(audio, false));
  }
  audio.addEventListener("volumechange", () => saveSharedAudioSettings(audio));
  if (isAudio) {
    const cover = document.createElement("span");
    cover.className = "audio-cover";
    if (item.poster) cover.style.backgroundImage = `url("${item.poster}")`;
    cover.append(play);
    const body = document.createElement("div");
    body.className = "audio-message-body";
    const title = document.createElement("strong");
    title.className = "audio-message-title";
    title.textContent = item.title || "Аудиозапись";
    if (!isPlayable) meta.textContent = item.duration || "Открыть в Telegram";
    body.append(title, waveform, meta);
    frame.append(cover, body);
  } else {
    frame.append(play, waveform, meta);
  }
  if (telegramAuthRequired) {
    frame.append(createTelegramAuthActions(item, post, { compact: true }));
  }
  if (hasDownloadControls) {
    frame.classList.add("has-audio-downloads");
    const controls = document.createElement("div");
    controls.className = "audio-download-controls";
    if (downloadState) attachVideoDownloadControl(controls, downloadState);
    attachVideoFileDownload(controls, post, item);
    frame.append(controls);
  }
  frame.append(audio);
  container.append(frame);
}

function fitFeedVideoFrame(frame, video, poster = "") {
  const setFrameSize = (width, height) => {
    if (!width || !height) return;
    const holderWidth = frame.parentElement?.clientWidth || 0;
    if (!holderWidth) {
      requestAnimationFrame(() => {
        if (frame.isConnected) setFrameSize(width, height);
      });
      return;
    }
    const ratio = width / height;
    // 610px is also the visual height limit used by media in the feed.
    // A portrait clip therefore becomes a narrow card without empty side bars.
    const displayWidth = Math.min(holderWidth, 610 * ratio);
    frame.style.setProperty("--feed-media-width", `${Math.max(1, Math.round(displayWidth))}px`);
    frame.style.setProperty("--feed-media-aspect", `${width} / ${height}`);
  };

  video.addEventListener("loadedmetadata", () => {
    setFrameSize(video.videoWidth, video.videoHeight);
  });
  if (!poster) return;
  const posterProbe = new Image();
  posterProbe.onload = () => setFrameSize(posterProbe.naturalWidth, posterProbe.naturalHeight);
  posterProbe.src = poster;
}

function formatPollVoters(value) {
  const total = Math.max(0, Math.trunc(Number(value) || 0));
  const remainder = total % 100;
  const last = total % 10;
  const noun = remainder >= 11 && remainder <= 14
    ? "голосов"
    : last === 1 ? "голос" : last >= 2 && last <= 4 ? "голоса" : "голосов";
  return `${new Intl.NumberFormat("ru-RU").format(total)} ${noun}`;
}

const pollRefreshAt = new Map();
const POLL_REFRESH_INTERVAL = 30_000;

function replacePollData(target, source) {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, source || {});
}

async function refreshTelegramPoll(post, poll, frame) {
  if (!post?.id || Date.now() - (pollRefreshAt.get(post.id) || 0) < POLL_REFRESH_INTERVAL) return;
  pollRefreshAt.set(post.id, Date.now());
  try {
    const result = await api(`/api/post-polls/${post.id}`);
    if (!result?.poll) return;
    replacePollData(poll, result.poll);
    if (frame.isConnected) frame.replaceWith(createTelegramPoll(poll, post));
  } catch (_) {
    // A poll can be viewed without a working Telegram session; keep its
    // last locally saved result instead of interrupting the feed.
  }
}

function createTelegramPoll(poll, post = null) {
  const frame = document.createElement("section");
  frame.className = "telegram-poll";
  frame.setAttribute("aria-label", "Опрос Telegram");

  const question = document.createElement("strong");
  question.className = "telegram-poll-question";
  question.textContent = poll.question || "Опрос";
  frame.append(question);

  const answers = Array.isArray(poll.answers) ? poll.answers : [];
  const hasResults = answers.some((answer) => (
    typeof answer?.voters === "number" && Number.isFinite(answer.voters)
  ));
  const totalVoters = Math.max(0, Number(poll.total_voters) || 0);
  const answersList = document.createElement("div");
  answersList.className = "telegram-poll-options";
  for (const answer of answers) {
    const voters = Number(answer?.voters);
    const hasVoters = typeof answer?.voters === "number" && Number.isFinite(voters) && voters >= 0;
    const percent = hasResults && totalVoters > 0 && hasVoters
      ? Math.max(0, Math.min(100, Math.round((voters / totalVoters) * 100)))
      : 0;
    const canVote = Boolean(post?.id && !poll.closed && answer?.option);
    const option = document.createElement(canVote ? "button" : "div");
    option.className = "telegram-poll-option";
    if (canVote) {
      option.type = "button";
      option.setAttribute("aria-label", `Голосовать: ${answer?.text || "вариант"}`);
    }
    option.classList.toggle("has-result", hasResults);
    option.classList.toggle("chosen", Boolean(answer?.chosen));
    option.classList.toggle("correct", Boolean(answer?.correct));
    const fill = document.createElement("span");
    fill.className = "telegram-poll-option-fill";
    fill.style.width = `${percent}%`;
    const label = document.createElement("span");
    label.className = "telegram-poll-option-label";
    label.textContent = answer?.text || "Вариант";
    option.append(fill, label);
    if (hasResults && hasVoters && percent > 0) {
      const value = document.createElement("span");
      value.className = "telegram-poll-option-value";
      value.textContent = `${percent}%`;
      option.append(value);
    }
    if (canVote) {
      option.addEventListener("click", async () => {
        if (frame.classList.contains("submitting")) return;
        frame.classList.add("submitting");
        frame.querySelectorAll(".telegram-poll-option[type=button]").forEach((button) => {
          button.disabled = true;
        });
        try {
          const result = await api(`/api/post-polls/${post.id}/vote`, {
            method: "POST",
            body: JSON.stringify({ option: answer.option }),
          });
          if (!result?.poll) throw new Error("Telegram не вернул результат опроса");
          pollRefreshAt.set(post.id, Date.now());
          replacePollData(poll, result.poll);
          frame.replaceWith(createTelegramPoll(poll, post));
          showToast("Голос учтён");
        } catch (error) {
          frame.classList.remove("submitting");
          frame.querySelectorAll(".telegram-poll-option[type=button]").forEach((button) => {
            button.disabled = false;
          });
          showToast(error.message || "Не удалось отправить голос");
        }
      });
    }
    answersList.append(option);
  }
  frame.append(answersList);

  const footer = document.createElement("div");
  footer.className = "telegram-poll-footer";
  const status = document.createElement("span");
  status.textContent = poll.closed ? "Опрос завершён" : "Опрос";
  const total = document.createElement("span");
  total.textContent = formatPollVoters(totalVoters);
  footer.append(status, total);
  frame.append(footer);
  if (post?.id && !poll.closed) {
    requestAnimationFrame(() => refreshTelegramPoll(post, poll, frame));
  }
  return frame;
}

function renderTelegramPoll(container, poll, post = null) {
  container.append(createTelegramPoll(poll, post));
}

function renderTelegramServiceMessage(container, service, post = null) {
  const targetUrl = service?.url || post?.original_url || "";
  const card = document.createElement(targetUrl ? "a" : "div");
  card.className = "telegram-service-message";
  const isPremiumGiveawayLaunch = service.service === "giveaway_launch" && service.icon !== "✦";
  card.classList.toggle("premium-giveaway-launch", isPremiumGiveawayLaunch);
  if (targetUrl) {
    card.href = targetUrl;
    card.target = "_blank";
    card.rel = "noopener noreferrer";
    card.title = "Открыть в Telegram";
  }
  const icon = document.createElement("span");
  icon.className = "telegram-service-icon";
  if (service.service === "giveaway_launch") {
    icon.classList.add("telegram-service-gift-icon");
    icon.setAttribute("aria-label", "Розыгрыш");
    icon.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 9.5h17v11h-17zM3.5 6h17v3.5h-17zM12 6v14M11.8 6C8.1 6 6 5.2 6 3.7 6 2.6 6.9 2 7.9 2c1.7 0 3 1.7 3.9 4M12.2 6c3.7 0 5.8-.8 5.8-2.3 0-1.1-.9-1.7-1.9-1.7-1.7 0-3 1.7-3.9 4"/></svg>';
  } else {
    icon.textContent = service.icon || "✦";
  }
  const body = document.createElement("span");
  body.className = "telegram-service-body";
  const title = document.createElement("strong");
  if (isPremiumGiveawayLaunch) {
    const channelName = document.createElement("span");
    channelName.className = "telegram-service-channel-name";
    channelName.textContent = post?.channel?.title || "This channel";
    title.append(
      channelName,
      document.createTextNode(" just started a giveaway of Telegram Premium subscriptions for its followers."),
    );
  } else {
    title.textContent = service.title || "Событие Telegram";
  }
  body.append(title);
  if (service.description && !isPremiumGiveawayLaunch) {
    const description = document.createElement("span");
    description.textContent = service.description;
    body.append(description);
  }
  card.append(icon, body);
  container.append(card);
}

function attachTelegramMediaSpoiler(host, item) {
  if (!host || !item?.spoiler) return;
  host.classList.add("telegram-media-spoiler");
  const cover = document.createElement("span");
  cover.className = "telegram-media-spoiler-cover";
  cover.tabIndex = 0;
  cover.setAttribute("role", "button");
  cover.setAttribute("aria-label", "Показать скрытое медиа");
  cover.innerHTML = '<span class="telegram-media-spoiler-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M3 3l18 18M10.6 10.7a2 2 0 0 0 2.7 2.7M9.9 4.3A10.8 10.8 0 0 1 12 4c5.1 0 8.7 4.4 9.6 5.7a4 4 0 0 1 .4.8M6.6 6.6A15.4 15.4 0 0 0 2.4 11c-.5.7-.5 1.6 0 2.3C3.3 14.6 6.9 19 12 19c1.7 0 3.2-.5 4.5-1.2"/></svg></span>';
  const reveal = (event) => {
    event.preventDefault();
    event.stopPropagation();
    host.classList.add("revealed");
    cover.remove();
  };
  cover.addEventListener("pointerdown", (event) => event.stopPropagation());
  cover.addEventListener("click", reveal);
  cover.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") reveal(event);
  });
  host.append(cover);
}

function telegramMediaPostUrl(item, post = null) {
  const candidates = [item?.telegram_post_url, post?.original_url, item?.url];
  return candidates.find((value) => /^https:\/\/(?:t\.me|telegram\.me)\//i.test(String(value || ""))) || "";
}

function openTelegramAuthFromMedia(event) {
  event?.preventDefault();
  event?.stopPropagation();
  openModal({ focusChannel: false, mode: "auth" });
}

function createTelegramAuthActions(item, post = null, { compact = false } = {}) {
  const actions = document.createElement("span");
  actions.className = `telegram-media-auth-actions${compact ? " compact" : ""}`;

  const authorize = document.createElement("button");
  authorize.className = "telegram-media-auth-action telegram-media-auth-login";
  authorize.type = "button";
  authorize.setAttribute("aria-label", "Авторизоваться в Telegram");
  authorize.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a5 5 0 0 0-5 5v2H5v11h14V10h-2V8a5 5 0 0 0-5-5Zm-3 7V8a3 3 0 0 1 6 0v2H9Zm3 3a2 2 0 0 1 1 3.73V19h-2v-2.27A2 2 0 0 1 12 13Z"/></svg><span>Нужна авторизация в Telegram</span>';
  authorize.addEventListener("click", openTelegramAuthFromMedia);

  const postUrl = telegramMediaPostUrl(item, post);
  const openPost = document.createElement("a");
  openPost.className = "telegram-media-auth-action telegram-media-auth-open";
  openPost.href = postUrl || "https://t.me/";
  openPost.target = "_blank";
  openPost.rel = "noopener noreferrer";
  openPost.setAttribute("aria-label", "Открыть публикацию в Telegram");
  openPost.title = "Открыть публикацию в Telegram";
  openPost.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 13v6H5V6h6"/></svg><span>Открыть в Telegram</span>';
  openPost.addEventListener("click", (event) => event.stopPropagation());

  actions.append(authorize, openPost);
  return actions;
}

function renderMedia(container, media, post = null) {
  const items = media || [];
  const collageItems = items.filter((item) => ["photo", "video", "animation"].includes(item.type));
  const shouldRenderCollage = collageItems.length > 1;
  let collageRendered = false;
  for (const [mediaIndex, item] of items.entries()) {
    if (item.type === "service") {
      renderTelegramServiceMessage(container, item, post);
    } else if (item.type === "poll") {
      renderTelegramPoll(container, item, post);
    } else if (item.type === "photo" || isImageGif(item)) {
      if (shouldRenderCollage) {
        if (!collageRendered) renderVisualCollage(container, collageItems, post);
        collageRendered = true;
        continue;
      }
      const image = document.createElement("img");
      image.alt = "Изображение из публикации";
      image.loading = "lazy";
      image.referrerPolicy = "no-referrer";
      const displaySource = item.display_url || item.url;
      addImageProxyFallback(image, displaySource, item.telegram_fallback_url || item.url);
      addFreshPostMediaFallback(image, post, item, mediaIndex);
      deferMediaSource(image, displaySource);
      const viewerEntry = {
        source: displaySource,
        fallbackSource: item.telegram_fallback_url || "",
        type: "photo",
        sourceElement: image,
        post,
        item,
        mediaIndex,
      };
      const viewerGallery = [viewerEntry];
      image.addEventListener("click", () => openPhotoViewer(
        currentImageViewerSource(image, displaySource),
        "photo",
        null,
        viewerGallery,
        0,
        false,
        item.telegram_fallback_url || item.url,
      ));
      image.addEventListener("wheel", (event) => {
        if (!event.ctrlKey) return;
        event.preventDefault();
        openPhotoViewer(
          currentImageViewerSource(image, displaySource),
          "photo",
          null,
          viewerGallery,
          0,
          false,
          item.telegram_fallback_url || item.url,
        );
        changePhotoZoom(event.deltaY < 0 ? 1.18 : 0.85);
      }, { passive: false });
      if (item.telegram_file) {
        const frame = document.createElement("div");
        frame.className = "telegram-photo-frame media-loading";
        frame.setAttribute("aria-label", "Загружаем изображение");
        frame.setAttribute("aria-busy", "true");
        const retryDelays = [450, 1200, 2800, 6000];
        let retryAttempt = 0;
        let retryTimer = null;
        const finishLoading = () => {
          clearTimeout(retryTimer);
          frame.classList.remove("media-loading");
          frame.removeAttribute("aria-busy");
          frame.removeAttribute("aria-label");
        };
        image.addEventListener("load", finishLoading, { once: true });
        image.addEventListener("error", () => {
          // Proxy and Telegram fallbacks replace src in their own error
          // handlers. Keep the skeleton until that replacement also settles.
          setTimeout(() => {
            if (!image.complete) return;
            if (retryAttempt >= retryDelays.length) return;
            const delay = retryDelays[retryAttempt];
            retryAttempt += 1;
            clearTimeout(retryTimer);
            retryTimer = setTimeout(() => {
              if (!frame.isConnected) return;
              const separator = item.url.includes("?") ? "&" : "?";
              image.src = `${item.url}${separator}retry=${Date.now()}-${retryAttempt}`;
            }, delay);
          }, 0);
        });
        frame.append(image);
        attachTelegramMediaSpoiler(frame, item);
        container.append(frame);
      } else if (item.spoiler) {
        const frame = document.createElement("div");
        frame.className = "telegram-photo-frame";
        frame.append(image);
        attachTelegramMediaSpoiler(frame, item);
        container.append(frame);
      } else {
        container.append(image);
      }
    } else if (item.type === "sticker") {
      const frame = document.createElement("div");
      frame.className = "sticker-frame";
      const heading = document.createElement("div");
      heading.className = "sticker-heading";
      const label = document.createElement("span");
      label.textContent = "Стикер";
      heading.append(label);
      const isAnimatedSticker = Boolean(item.animated)
        || ["webm", "mp4"].includes(String(item.extension || "").toLowerCase());
      const isTgsSticker = String(item.extension || "").toLowerCase() === "tgs";
      const stickerMedia = document.createElement(
        isTgsSticker ? "div" : isAnimatedSticker ? "video" : "img",
      );
      if (isTgsSticker) {
        stickerMedia.className = "telegram-tgs-sticker";
        stickerMedia.setAttribute("role", "img");
        stickerMedia.setAttribute("aria-label", "Анимированный стикер");
        queueTelegramTgsSticker(stickerMedia, item.url);
      } else if (isAnimatedSticker) {
        stickerMedia.autoplay = true;
        stickerMedia.loop = true;
        stickerMedia.muted = true;
        stickerMedia.playsInline = true;
        stickerMedia.preload = "none";
        stickerMedia.disablePictureInPicture = true;
        stickerMedia.setAttribute("aria-label", "Анимированный стикер");
      } else {
        stickerMedia.alt = "Стикер";
        stickerMedia.loading = "lazy";
        stickerMedia.referrerPolicy = "no-referrer";
      }
      if (!isTgsSticker) {
        addTelegramMediaFallback(stickerMedia, item.url, item.telegram_fallback_url);
        addFreshPostMediaFallback(stickerMedia, post, item, mediaIndex);
        deferMediaSource(stickerMedia, item.url, item.poster || "");
        stickerMedia.addEventListener("click", () => openPhotoViewer(
          item.telegram_fallback_url || item.url,
          isAnimatedSticker ? "video" : "photo",
          isAnimatedSticker ? stickerMedia : null,
          null,
          0,
          isAnimatedSticker,
        ));
        stickerMedia.addEventListener("wheel", (event) => {
          if (!event.ctrlKey) return;
          event.preventDefault();
          openPhotoViewer(
            item.telegram_fallback_url || item.url,
            isAnimatedSticker ? "video" : "photo",
            isAnimatedSticker ? stickerMedia : null,
            null,
            0,
            isAnimatedSticker,
          );
          changePhotoZoom(event.deltaY < 0 ? 1.18 : 0.85);
        }, { passive: false });
      }
      frame.append(stickerMedia, heading);
      container.append(frame);
    } else if (item.type === "telegram_video") {
      const frame = document.createElement("div");
      frame.className = "video-frame feed-video-frame video-paused telegram-video-frame";
      const telegramAuthRequired = Boolean(item.auth_required);
      if (telegramAuthRequired) frame.classList.add("telegram-auth-media");
      const video = document.createElement("video");
      video.className = "video-preview";
      video.preload = "none";
      video.playsInline = true;
      video.muted = true;
      video.disablePictureInPicture = true;
      if (item.poster) {
        video.poster = item.poster;
        addFreshPostMediaFallback(video, post, item, mediaIndex, { poster: true });
      }
      fitFeedVideoFrame(frame, video, item.poster || "");
      const status = document.createElement("div");
      status.className = "comment-video-status";
      const timer = document.createElement("span");
      const progress = document.createElement("span");
      progress.className = "comment-video-progress";
      bindVideoPreviewState(video, timer, progress, item);
      status.append(timer);
      const play = document.createElement(telegramAuthRequired ? "button" : "a");
      play.className = "video-play-overlay";
      if (telegramAuthRequired) {
        play.type = "button";
        play.setAttribute("aria-label", "Авторизоваться в Telegram");
        play.addEventListener("click", openTelegramAuthFromMedia);
        video.addEventListener("click", openTelegramAuthFromMedia);
      } else {
        play.href = item.url;
        play.target = "_blank";
        play.rel = "noopener noreferrer";
        play.setAttribute("aria-label", "Открыть исходное видео в Telegram");
        video.addEventListener("click", () => play.click());
      }
      play.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l10-7L8 5Z"/></svg>';
      frame.append(video, status, progress, play);
      if (telegramAuthRequired) {
        frame.append(createTelegramAuthActions(item, post));
      } else {
        const note = document.createElement("span");
        note.className = "telegram-video-note";
        note.textContent = "Открыть видео в Telegram";
        frame.append(note);
      }
      attachTelegramMediaSpoiler(frame, item);
      container.append(frame);
    } else if (["link_preview", "external_video"].includes(item.type)) {
      const preview = document.createElement("a");
      preview.className = "external-link-preview";
      preview.href = item.url;
      preview.target = "_blank";
      preview.rel = "noopener noreferrer";
      preview.title = item.title || item.url;
      const body = document.createElement("span");
      body.className = "external-link-preview-body";
      if (item.site_name) {
        const site = document.createElement("span");
        site.className = "external-link-preview-site";
        site.textContent = item.site_name;
        body.append(site);
      }
      if (item.title) {
        const title = document.createElement("strong");
        title.textContent = item.title;
        body.append(title);
      }
      if (item.description) {
        const description = document.createElement("span");
        description.className = "external-link-preview-description";
        description.textContent = item.description;
        body.append(description);
      }
      preview.append(body);
      if (item.poster) {
        const image = document.createElement("img");
        image.alt = "";
        image.loading = "lazy";
        image.referrerPolicy = "no-referrer";
        deferMediaSource(image, item.poster);
        preview.append(image);
      }
      container.append(preview);
    } else if (["video", "round_video", "animation"].includes(item.type)) {
      if (["video", "animation"].includes(item.type) && shouldRenderCollage) {
        if (!collageRendered) renderVisualCollage(container, collageItems, post);
        collageRendered = true;
        continue;
      }
      const isAnimation = item.type === "animation";
      const isRoundVideo = item.type === "round_video";
      const isInlineVideo = item.type === "video";
      const frame = document.createElement("div");
      frame.className = `video-frame ${isRoundVideo ? "round-video-frame" : ""} ${isAnimation ? "animation-frame" : ""} ${isInlineVideo ? "comment-video-frame" : ""}`.trim();
      const video = document.createElement("video");
      if (!isAnimation) video.dataset.sharedAudio = "true";
      if (!isRoundVideo && container.closest(".post-card")) {
        frame.classList.add("feed-video-frame");
        fitFeedVideoFrame(frame, video, item.poster || "");
      }
      video.controls = !isAnimation
        && !isInlineVideo
        && !isRoundVideo
        && !usesInAppVideoFullscreen();
      video.preload = "none";
      video.playsInline = true;
      if (isAnimation) {
        video.autoplay = true;
        video.loop = true;
        video.muted = true;
        video.disablePictureInPicture = true;
        video.setAttribute("aria-label", "Открыть GIF-анимацию");
        video.addEventListener("loadedmetadata", () => {
          if (!video.videoWidth || !video.videoHeight) return;
          const aspectRatio = video.videoWidth / video.videoHeight;
          const displayWidth = Math.min(500, video.videoWidth, 520 * aspectRatio);
          frame.style.setProperty("--animation-display-width", `${displayWidth}px`);
        });
        const keepAnimationPlaying = () => {
          if (!video.isConnected || document.hidden || !video.paused) return;
          video.play().catch(() => {});
        };
        video.addEventListener("loadeddata", keepAnimationPlaying);
        video.addEventListener("canplay", keepAnimationPlaying);
      }
      addTelegramMediaFallback(video, item.url, item.telegram_fallback_url);
      addFreshPostMediaFallback(video, post, item, mediaIndex);
      if (isAnimation) deferMediaSource(video, item.url, item.poster || "");
      else deferVideoUntilRequested(
        video,
        item.url,
        item.poster || "",
        videoThumbnailFallback(post, item),
        () => refreshPostMediaItem(post, mediaIndex, item),
      );
      let telegramMediaLoader = null;
      if (!isAnimation) {
        frame.classList.add("video-paused");
        telegramMediaLoader = document.createElement("span");
        telegramMediaLoader.className = "telegram-media-loader";
        telegramMediaLoader.classList.add("is-ready");
        telegramMediaLoader.setAttribute("aria-label", "Загружаем видео");
        telegramMediaLoader.innerHTML = "<i></i><i></i><i></i>";
        const setVideoLoading = () => {
          frame.classList.add("video-loading");
          telegramMediaLoader?.classList.remove("is-ready");
        };
        const setVideoReady = () => {
          frame.classList.remove("video-loading");
          telegramMediaLoader?.classList.add("is-ready");
        };
        video.addEventListener("loadstart", setVideoLoading);
        video.addEventListener("waiting", setVideoLoading);
        video.addEventListener("canplay", setVideoReady);
        video.addEventListener("error", setVideoReady);
        video.addEventListener("play", () => frame.classList.remove("video-paused"));
        video.addEventListener("pause", () => frame.classList.add("video-paused"));
        video.addEventListener("ended", () => frame.classList.add("video-paused"));
      }
      if (isInlineVideo) {
        video.autoplay = false;
        video.loop = false;
        const savedInlineAudio = getSavedVideoAudio();
        video.volume = savedInlineAudio.volume;
        video.muted = true;
        video.setAttribute("aria-label", "Открыть видео в плеере");
        const status = document.createElement("div");
        status.className = "comment-video-status";
        const duration = document.createElement("span");
        const progress = document.createElement("span");
        progress.className = "comment-video-progress";
        const previewState = bindVideoPreviewState(video, duration, progress, item);
        const updatePreviewProgress = () => {
          const current = Number.isFinite(video.currentTime) ? video.currentTime : 0;
          const total = Number.isFinite(video.duration) && video.duration > 0
            ? video.duration
            : previewState.duration;
          previewState.update(current, total);
        };
        video.addEventListener("loadedmetadata", updatePreviewProgress);
        video.addEventListener("durationchange", updatePreviewProgress);
        video.addEventListener("timeupdate", updatePreviewProgress);
        const openInlineVideo = () => {
          if (usesInAppVideoFullscreen()) {
            openVideoInFullscreen(
              item.url,
              video,
              false,
              item.telegram_fallback_url,
            );
            return;
          }
          openPhotoViewer(
            item.url,
            "video",
            video,
            null,
            0,
            false,
            item.telegram_fallback_url,
          );
        };
        const previewPlay = document.createElement("button");
        previewPlay.className = "video-play-overlay";
        previewPlay.type = "button";
        previewPlay.setAttribute("aria-label", "Открыть и воспроизвести видео");
        previewPlay.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l10-7L8 5Z"/></svg>';
        video.addEventListener("click", openInlineVideo);
        previewPlay.addEventListener("click", openInlineVideo);
        status.append(duration);
        frame.append(status, progress, previewPlay);
        attachVideoDownloadControl(frame, previewState);
      } else if (isRoundVideo) {
        video.classList.add("round-video-media");
        video.controls = false;
        video.loop = false;
        const savedRoundAudio = getSavedVideoAudio();
        video.volume = savedRoundAudio.volume;
        video.muted = savedRoundAudio.muted;
        video.disablePictureInPicture = true;
        video.setAttribute("controlslist", "nofullscreen nodownload noplaybackrate");
        video.setAttribute("aria-label", "Видеосообщение: воспроизвести или поставить на паузу");

        const roundPlay = document.createElement("button");
        roundPlay.className = "round-video-play";
        roundPlay.type = "button";
        roundPlay.setAttribute("aria-label", "Воспроизвести видеосообщение");
        roundPlay.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l10-7L8 5Z"/></svg>';
        const roundTimer = document.createElement("span");
        const roundProgress = document.createElement("span");
        const roundPreviewState = bindVideoPreviewState(
          video,
          roundTimer,
          roundProgress,
          item,
        );
        roundPreviewState.downloadMediaLabel = "Видеосообщение";
        const updateRoundPreviewState = () => roundPreviewState.update(
          Number.isFinite(video.currentTime) ? video.currentTime : 0,
          Number.isFinite(video.duration) && video.duration > 0
            ? video.duration
            : roundPreviewState.duration,
        );
        video.addEventListener("loadedmetadata", updateRoundPreviewState);
        video.addEventListener("durationchange", updateRoundPreviewState);
        video.addEventListener("timeupdate", updateRoundPreviewState);
        const roundLabel = container.closest(".post-card")?.querySelector(".channel-title")?.textContent
          || container.closest(".comment-card")?.querySelector(".comment-author")?.textContent
          || "Видеосообщение";
        const showRoundPlay = () => {
          frame.classList.remove("round-video-playing", "round-video-controls-hidden");
          roundPlay.setAttribute("aria-label", "Воспроизвести видеосообщение");
        };
        const hideRoundPlay = () => {
          frame.classList.add("round-video-playing", "round-video-controls-hidden");
        };
        let roundPlayRequested = false;
        let roundPlaybackTimer = null;
        let roundRestoreAudio = false;
        const clearRoundPlaybackTimer = () => {
          if (roundPlaybackTimer !== null) clearTimeout(roundPlaybackTimer);
          roundPlaybackTimer = null;
        };
        const requestRoundPlayback = (delay = 0) => {
          clearRoundPlaybackTimer();
          if (!roundPlayRequested || video.dataset.playRequested !== "true") return;
          roundPlaybackTimer = setTimeout(() => {
            roundPlaybackTimer = null;
            if (!roundPlayRequested || video.dataset.playRequested !== "true" || !video.paused) return;
            video.play().catch(() => {
              // Loading a deferred Telegram range can abort the play promise
              // on desktop Chromium. Keep the original Play command alive
              // until media is actually playing or the user cancels it.
              requestRoundPlayback(160);
            });
          }, delay);
        };
        const cancelRoundVideo = () => {
          roundPlayRequested = false;
          video.dataset.playRequested = "false";
          roundRestoreAudio = false;
          clearRoundPlaybackTimer();
          showRoundPlay();
        };
        const startRoundVideo = () => {
          roundPlayRequested = true;
          video.dataset.playRequested = "true";
          // Bootstrap muted on every platform. Desktop Chromium can reject an
          // unmuted play after the deferred Telegram source calls load(). The
          // saved sound state is restored immediately after `playing`.
          roundRestoreAudio = !savedRoundAudio.muted;
          video.autoplay = true;
          video.defaultMuted = true;
          video.muted = true;
          video.setAttribute("autoplay", "");
          video.setAttribute("muted", "");
          video.setAttribute("playsinline", "");
          if (video.dataset.deferredSrc) loadDeferredMedia(video);
          if (video.ended) video.currentTime = 0;
          hideRoundPlay();
          requestRoundPlayback();
        };
        const toggleRoundVideo = (event) => {
          event?.preventDefault();
          event?.stopPropagation();
          if (!video.paused) {
            cancelRoundVideo();
            video.pause();
          } else if (roundPlayRequested) {
            cancelRoundVideo();
            video.pause();
          } else {
            startRoundVideo();
          }
        };
        video.addEventListener("click", toggleRoundVideo);
        roundPlay.addEventListener("click", toggleRoundVideo);
        video.addEventListener("roundvideocancel", cancelRoundVideo);
        video.addEventListener("roundvideoplayrequest", startRoundVideo);
        video.addEventListener("play", () => {
          if (video.dataset.playRequested !== "true") {
            video.pause();
            return;
          }
          roundPlayRequested = true;
          clearRoundPlaybackTimer();
          hideRoundPlay();
          activateVoicePlayer(video, roundLabel);
          updateVoicePlayer(video);
        });
        video.addEventListener("playing", () => {
          if (!roundPlayRequested || video.dataset.playRequested !== "true") return;
          clearRoundPlaybackTimer();
          if (roundRestoreAudio) {
            roundRestoreAudio = false;
            video.defaultMuted = false;
            video.muted = false;
            video.removeAttribute("muted");
          }
          updateVoicePlayer(video);
        });
        video.addEventListener("pause", () => {
          if (roundPlayRequested && video.dataset.playRequested === "true") {
            requestRoundPlayback(100);
          } else if (!roundPlayRequested) {
            showRoundPlay();
          }
          updateVoicePlayer(video);
        });
        video.addEventListener("ended", () => {
          cancelRoundVideo();
          updateVoicePlayer(video);
        });
        video.addEventListener("canplay", () => {
          if (roundPlayRequested && video.dataset.playRequested === "true" && video.paused) {
            requestRoundPlayback();
          }
        });
        video.addEventListener("error", () => {
          if (roundPlayRequested && video.dataset.telegramFallbackAttempted === "true") {
            requestRoundPlayback(180);
          } else {
            cancelRoundVideo();
          }
        });
        for (const eventName of ["loadedmetadata", "timeupdate", "volumechange", "ratechange"]) {
          video.addEventListener(eventName, () => updateVoicePlayer(video));
        }
        video.addEventListener("volumechange", () => saveSharedAudioSettings(video));
        frame.append(roundPlay);
        attachVideoDownloadControl(frame, roundPreviewState);
      }
      if (isAnimation) {
        video.addEventListener("click", () => openPhotoViewer(
          item.url,
          "video",
          video,
          null,
          0,
          true,
          item.telegram_fallback_url,
        ));
      } else if (!isInlineVideo && !isRoundVideo) {
        const openFullscreenFromPreview = () => openVideoInFullscreen(
          item.url,
          video,
          false,
          item.telegram_fallback_url,
        );
        video.addEventListener("click", (event) => {
          if (!usesInAppVideoFullscreen()) return;
          event.preventDefault();
          event.stopPropagation();
          openFullscreenFromPreview();
        });
        video.addEventListener("dblclick", (event) => {
          event.preventDefault();
          openFullscreenFromPreview();
        });
        let previewTouchStart = null;
        let lastPreviewTouchTap = null;
        video.addEventListener("pointerdown", (event) => {
          if (event.pointerType !== "touch") return;
          previewTouchStart = { x: event.clientX, y: event.clientY };
        });
        video.addEventListener("pointerup", (event) => {
          if (event.pointerType !== "touch" || !previewTouchStart) return;
          const moved = Math.hypot(
            event.clientX - previewTouchStart.x,
            event.clientY - previewTouchStart.y,
          );
          previewTouchStart = null;
          if (moved > 14) return;
          const now = performance.now();
          const isDoubleTap = lastPreviewTouchTap
            && now - lastPreviewTouchTap.at < 330
            && Math.hypot(event.clientX - lastPreviewTouchTap.x, event.clientY - lastPreviewTouchTap.y) < 32;
          if (!isDoubleTap) {
            lastPreviewTouchTap = { at: now, x: event.clientX, y: event.clientY };
            return;
          }
          lastPreviewTouchTap = null;
          event.preventDefault();
          event.stopPropagation();
          openFullscreenFromPreview();
        });
      }
      video.addEventListener("wheel", (event) => {
        if (isRoundVideo) return;
        if (!event.ctrlKey) return;
        event.preventDefault();
        openPhotoViewer(item.url, "video", video, null, 0, isAnimation, item.telegram_fallback_url);
        changePhotoZoom(event.deltaY < 0 ? 1.18 : 0.85);
      }, { passive: false });
      frame.append(video);
      if (telegramMediaLoader) frame.append(telegramMediaLoader);
      if (!isAnimation && !isInlineVideo && !isRoundVideo) {
        const expand = document.createElement("button");
        expand.className = "video-expand";
        expand.type = "button";
        expand.textContent = "⛶";
        expand.title = "Увеличить видео";
        expand.setAttribute("aria-label", "Увеличить видео");
        expand.addEventListener("click", () => {
          if (usesInAppVideoFullscreen()) {
            openVideoInFullscreen(item.url, video, false, item.telegram_fallback_url);
            return;
          }
          openPhotoViewer(item.url, "video", video, null, 0, false, item.telegram_fallback_url);
        });
        frame.append(expand);
      }
      attachVideoFileDownload(frame, post, item);
      attachTelegramMediaSpoiler(frame, item);
      container.append(frame);
    } else if (item.type === "voice" || item.type === "audio") {
      createVoiceMessage(container, item, post);
    } else if (item.type === "document") {
      const telegramAuthRequired = Boolean(item.auth_required || item.telegram_file);
      const link = document.createElement(telegramAuthRequired ? "div" : "a");
      link.className = "document-frame";
      const mediaIndex = post?.media?.indexOf(item);
      if (telegramAuthRequired) {
        link.classList.add("telegram-auth-required");
        link.tabIndex = 0;
        link.setAttribute("role", "button");
        link.title = "Авторизоваться в Telegram";
        link.addEventListener("click", openTelegramAuthFromMedia);
        link.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") openTelegramAuthFromMedia(event);
        });
      } else {
        link.href = Number.isInteger(mediaIndex) && mediaIndex >= 0 && post?.id
          ? `/api/posts/${post.id}/media/${mediaIndex}/download`
          : item.url;
        link.download = item.name || "file";
        link.title = "Скачать файл";
      }
      const icon = document.createElement("span");
      icon.className = "document-icon";
      if (telegramAuthRequired) {
        icon.setAttribute("aria-hidden", "true");
        icon.innerHTML = '<svg viewBox="0 0 24 24"><path d="M21.6 3.4 18.4 20c-.2 1.2-.9 1.5-1.9.9l-4.9-3.6-2.4 2.3c-.3.3-.5.5-1 .5l.4-5 9.1-8.2c.4-.4-.1-.6-.6-.2L5.8 13.8 1 12.3c-1-.3-1-1 .2-1.5L20 3.5c.9-.3 1.7.2 1.6-.1Z"/></svg>';
      } else {
        icon.textContent = "↓";
      }
      const body = document.createElement("span");
      body.className = "document-body";
      const title = document.createElement("strong");
      title.textContent = item.name || "Файл";
      const meta = document.createElement("span");
      meta.textContent = telegramAuthRequired
        ? "Нужна авторизация в Telegram"
        : ([item.format, item.size].filter(Boolean).join(" · ") || "Открыть файл в Telegram");
      body.append(title, meta);
      if (telegramAuthRequired) {
        const details = document.createElement("span");
        details.className = "document-auth-details";
        details.textContent = [item.format, item.size].filter(Boolean).join(" · ") || "Войдите, чтобы открыть оригинал";
        body.append(details);
      }
      link.append(icon, body);
      if (telegramAuthRequired) link.append(createTelegramAuthActions(item, post, { compact: true }));
      container.append(link);
    }
  }
}

async function copyText(value) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const input = document.createElement("textarea");
  input.value = value;
  input.setAttribute("readonly", "");
  input.style.position = "fixed";
  input.style.opacity = "0";
  document.body.append(input);
  input.select();
  const copied = document.execCommand("copy");
  input.remove();
  if (!copied) throw new Error("copy failed");
}

function updateFavoriteButton(button, isFavorite) {
  button.classList.toggle("active", isFavorite);
  button.setAttribute("aria-pressed", String(isFavorite));
  button.setAttribute(
    "aria-label",
    isFavorite ? "Убрать из закладок" : "Добавить в закладки",
  );
  button.title = isFavorite ? "Убрать из закладок" : "Добавить в закладки";
}

async function toggleFavorite(post, button, card) {
  button.disabled = true;
  try {
    const result = await api(`/api/posts/${post.id}/favorite`, { method: "POST" });
    for (const feed of Object.values(state.feeds)) {
      const storedPost = feed.posts.find((item) => item.id === post.id);
      if (storedPost) storedPost.is_favorite = result.is_favorite;
    }
    post.is_favorite = result.is_favorite;
    updateFavoriteButton(button, result.is_favorite);
    showToast(result.is_favorite ? "Добавлено в закладки" : "Убрано из закладок");

    if (state.activeTab === "bookmarks" && !result.is_favorite) {
      await loadPosts("bookmarks", { reset: true });
    }
  } catch (error) {
    alert(error.message);
  } finally {
    button.disabled = false;
  }
}

const photoZoom = {
  scale: 1,
  x: 0,
  y: 0,
  type: "photo",
  element: photoViewerImage,
  sourceVideo: null,
  isAnimation: false,
  pointers: new Map(),
  pinchDistance: 0,
  pinchScale: 1,
  dragStart: null,
  gallery: [],
  galleryIndex: 0,
  videoTapStart: null,
  lastVideoTouchTap: null,
  singleVideoTouchTimer: null,
  emptyAreaTapStart: null,
  ignoreVideoClickUntil: 0,
  videoSwipeStart: null,
  gallerySwipeStart: null,
  videoSwipeAnimationTimer: null,
  mobileFullscreenSession: false,
  suppressControlsUntil: 0,
};

function applyPhotoTransform() {
  const transform = `translate(${photoZoom.x}px, ${photoZoom.y}px) scale(${photoZoom.scale})`;
  photoViewerTransform.style.transform = transform;
  photoViewerScale.textContent = `${Math.round(photoZoom.scale * 100)}%`;
  positionPhotoViewerNavigation();
}

function setPhotoZoom(nextScale) {
  photoZoom.scale = Math.min(6, Math.max(1, nextScale));
  if (photoZoom.scale === 1) {
    photoZoom.x = 0;
    photoZoom.y = 0;
  }
  applyPhotoTransform();
}

function changePhotoZoom(factor) {
  setPhotoZoom(photoZoom.scale * factor);
}

function updatePhotoViewerNavigation() {
  const isGallery = photoZoom.gallery.length > 1 && !viewerIsFullscreen();
  photoViewerPrev.classList.toggle("hidden", !isGallery);
  photoViewerNext.classList.toggle("hidden", !isGallery);
  photoViewerPrev.disabled = !isGallery || photoZoom.galleryIndex <= 0;
  photoViewerNext.disabled = !isGallery || photoZoom.galleryIndex >= photoZoom.gallery.length - 1;
  positionPhotoViewerNavigation();
}

function positionPhotoViewerNavigation() {
  // Navigation belongs to the viewport, not to an individual collage tile.
  // Clearing old calculated coordinates also fixes crooked arrows after
  // switching between portrait and landscape media.
  for (const button of [photoViewerPrev, photoViewerNext]) button.style.removeProperty("top");
  photoViewerPrev.style.removeProperty("left");
  photoViewerNext.style.removeProperty("right");
}

function formatViewerVideoTime(value) {
  const totalSeconds = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${String(minutes).padStart(2, "0")}:${seconds}`;
}

function closeViewerSpeedMenu() {
  viewerSpeedMenu.classList.add("hidden");
  viewerSpeedToggle.setAttribute("aria-expanded", "false");
}

function setViewerPlaybackRate(value) {
  const rate = Math.min(3, Math.max(0.1, Math.round(Number(value) * 10) / 10));
  photoViewerVideo.playbackRate = rate;
  viewerSpeedRange.value = String(rate);
  viewerSpeedRange.style.setProperty("--range-fill", `${((rate - 0.1) / 2.9) * 100}%`);
  viewerSpeedValue.textContent = `${rate.toFixed(1)}x`;
  document.querySelectorAll("[data-viewer-speed]").forEach((button) => {
    button.classList.toggle("active", Math.abs(Number(button.dataset.viewerSpeed) - rate) < 0.01);
  });
}

function updateViewerVideoControls() {
  const duration = Number.isFinite(photoViewerVideo.duration) ? photoViewerVideo.duration : 0;
  const current = Number.isFinite(photoViewerVideo.currentTime) ? photoViewerVideo.currentTime : 0;
  const progress = duration > 0 ? Math.min(1, Math.max(0, current / duration)) : 0;
  const previewState = photoZoom.sourceVideo?.videoPreviewState;
  const bufferProgress = Math.max(
    progress,
    getContiguousMediaBufferProgress(photoViewerVideo, duration),
    Number(previewState?.downloadProgress) || 0,
  );
  viewerVideoPlay.classList.toggle("playing", !photoViewerVideo.paused);
  viewerVideoPlay.setAttribute("aria-label", photoViewerVideo.paused ? "Воспроизвести" : "Пауза");
  viewerVideoMute.classList.toggle("muted", photoViewerVideo.muted || photoViewerVideo.volume === 0);
  viewerVideoMute.setAttribute("aria-label", photoViewerVideo.muted ? "Включить звук" : "Выключить звук");
  viewerVideoVolume.value = String(photoViewerVideo.muted ? 0 : photoViewerVideo.volume);
  viewerVideoVolume.style.setProperty("--range-fill", `${(photoViewerVideo.muted ? 0 : photoViewerVideo.volume) * 100}%`);
  viewerVideoCurrent.textContent = formatViewerVideoTime(current);
  viewerVideoRemaining.textContent = `−${formatViewerVideoTime(Math.max(0, duration - current))}`;
  viewerVideoSeek.value = duration > 0 ? String(Math.round((current / duration) * 1000)) : "0";
  viewerVideoSeek.style.setProperty("--range-fill", `${progress * 100}%`);
  viewerVideoSeek.style.setProperty("--buffer-fill", `${bufferProgress * 100}%`);
}

function showViewerVideoControls() {
  if (photoZoom.type !== "video" || photoZoom.isAnimation) return;
  if (viewerControlsTimer) clearTimeout(viewerControlsTimer);
  viewerControlsTimer = null;
  viewerVideoControls.classList.remove("is-idle");
}

function scheduleViewerVideoControlsHide() {
  if (viewerControlsTimer) clearTimeout(viewerControlsTimer);
  viewerControlsTimer = null;
  // On a phone controls stay visible after opening. A tap on the video is
  // the only action that hides them; playback itself never does.
  if (usesInAppVideoFullscreen()) return;
  if (
    photoZoom.type !== "video"
    || photoZoom.isAnimation
    || photoViewerVideo.paused
    || !viewerSpeedMenu.classList.contains("hidden")
  ) return;
  viewerControlsTimer = setTimeout(() => {
    viewerControlsTimer = null;
    if (!photoViewerVideo.paused && viewerSpeedMenu.classList.contains("hidden")) {
      viewerVideoControls.classList.add("is-idle");
    }
  }, 1000);
}

function usesInAppVideoFullscreen() {
  return window.matchMedia?.("(hover: none), (pointer: coarse), (max-width: 640px)")?.matches;
}

function viewerIsFullscreen() {
  return document.fullscreenElement === photoViewer
    || photoViewer.classList.contains("soft-fullscreen")
    || photoViewerVideo.webkitDisplayingFullscreen === true;
}

function clearViewerSwipeVisual({ animate = false } = {}) {
  if (photoZoom.videoSwipeAnimationTimer) clearTimeout(photoZoom.videoSwipeAnimationTimer);
  photoZoom.videoSwipeAnimationTimer = null;
  photoViewer.classList.remove("mobile-video-swiping", "mobile-video-swipe-closing");
  if (!animate) {
    photoViewer.classList.remove("mobile-video-swipe-resetting");
    photoViewer.style.removeProperty("--viewer-swipe-x");
    photoViewer.style.removeProperty("--viewer-swipe-y");
    photoViewer.style.removeProperty("--viewer-swipe-opacity");
    return;
  }
  photoViewer.classList.add("mobile-video-swipe-resetting");
  photoViewer.style.setProperty("--viewer-swipe-x", "0px");
  photoViewer.style.setProperty("--viewer-swipe-y", "0px");
  photoViewer.style.setProperty("--viewer-swipe-opacity", "1");
  photoZoom.videoSwipeAnimationTimer = setTimeout(() => {
    photoZoom.videoSwipeAnimationTimer = null;
    photoViewer.classList.remove("mobile-video-swipe-resetting");
    photoViewer.style.removeProperty("--viewer-swipe-x");
    photoViewer.style.removeProperty("--viewer-swipe-y");
    photoViewer.style.removeProperty("--viewer-swipe-opacity");
  }, 190);
}

function moveViewerWithSwipe(offset) {
  const distance = Number(offset) || 0;
  const progress = Math.min(1, Math.abs(distance) / Math.max(180, window.innerHeight * 0.34));
  if (photoZoom.videoSwipeAnimationTimer) clearTimeout(photoZoom.videoSwipeAnimationTimer);
  photoZoom.videoSwipeAnimationTimer = null;
  photoViewer.classList.remove("mobile-video-swipe-resetting", "mobile-video-swipe-closing");
  photoViewer.classList.add("mobile-video-swiping");
  photoViewer.style.setProperty("--viewer-swipe-x", "0px");
  photoViewer.style.setProperty("--viewer-swipe-y", `${distance}px`);
  photoViewer.style.setProperty("--viewer-swipe-opacity", String(1 - progress * 0.42));
}

function moveViewerGallerySwipe(offset) {
  const distance = Number(offset) || 0;
  const progress = Math.min(1, Math.abs(distance) / Math.max(150, window.innerWidth * 0.42));
  if (photoZoom.videoSwipeAnimationTimer) clearTimeout(photoZoom.videoSwipeAnimationTimer);
  photoZoom.videoSwipeAnimationTimer = null;
  photoViewer.classList.remove("mobile-video-swipe-resetting", "mobile-video-swipe-closing");
  photoViewer.classList.add("mobile-video-swiping");
  photoViewer.style.setProperty("--viewer-swipe-x", `${distance}px`);
  photoViewer.style.setProperty("--viewer-swipe-y", "0px");
  photoViewer.style.setProperty("--viewer-swipe-opacity", String(1 - progress * 0.22));
}

function finishViewerSwipeClose(offset) {
  if (photoZoom.videoSwipeAnimationTimer) clearTimeout(photoZoom.videoSwipeAnimationTimer);
  photoZoom.videoSwipeAnimationTimer = null;
  photoViewer.classList.remove("mobile-video-swiping", "mobile-video-swipe-resetting");
  photoViewer.classList.add("mobile-video-swipe-closing");
  const direction = Number(offset) < 0 ? -1 : 1;
  photoViewer.style.setProperty("--viewer-swipe-x", "0px");
  photoViewer.style.setProperty(
    "--viewer-swipe-y",
    `${direction * Math.max(window.innerHeight * 1.04, Math.abs(Number(offset) || 0) + 260)}px`,
  );
  photoViewer.style.setProperty("--viewer-swipe-opacity", "0");
  photoZoom.videoSwipeAnimationTimer = setTimeout(() => {
    photoZoom.videoSwipeAnimationTimer = null;
    closePhotoViewer();
  }, 170);
}

function viewerShouldUseLandscapeOrientation() {
  if (photoZoom.type !== "video" || photoZoom.isAnimation) return false;
  const width = Number(photoViewerVideo.videoWidth) || 0;
  const height = Number(photoViewerVideo.videoHeight) || 0;
  if (!width || !height) return false;
  // Square and horizontal clips use the available screen width better. A
  // genuinely vertical clip keeps its natural orientation.
  return width >= height;
}

function syncViewerFullscreenOrientation() {
  if (viewerOrientationTimer) {
    clearTimeout(viewerOrientationTimer);
    viewerOrientationTimer = null;
  }
  const orientation = window.screen?.orientation;
  if (!orientation?.lock) return;
  const isNativeFullscreen = document.fullscreenElement === photoViewer
    || photoViewerVideo.webkitDisplayingFullscreen === true;
  const shouldUseLandscape = usesInAppVideoFullscreen()
    && isNativeFullscreen
    && viewerShouldUseLandscapeOrientation();
  if (shouldUseLandscape) {
    // Let the browser finish the fullscreen transition first. Locking during
    // that transition can make some mobile browsers immediately exit it.
    viewerOrientationTimer = setTimeout(() => {
      viewerOrientationTimer = null;
      const stillFullscreen = document.fullscreenElement === photoViewer
        || photoViewerVideo.webkitDisplayingFullscreen === true;
      if (stillFullscreen && usesInAppVideoFullscreen() && viewerShouldUseLandscapeOrientation()) {
        orientation.lock("landscape").catch(() => {});
      }
    }, 180);
  } else {
    try { orientation.unlock?.(); } catch (_error) { /* unsupported browser */ }
  }
}

function finishViewerFullscreenTransition() {
  viewerFullscreenTransition = false;
  if (viewerFullscreenRecoveryTimer) clearTimeout(viewerFullscreenRecoveryTimer);
  viewerFullscreenRecoveryTimer = null;
}

function restoreViewerAfterFullscreenExit() {
  finishViewerFullscreenTransition();
  viewerVideoFullscreen.classList.remove("active");
  photoViewer.classList.remove("soft-fullscreen");
  photoZoom.pointers.clear();
  photoZoom.dragStart = null;
  photoZoom.emptyAreaTapStart = null;
  photoZoom.videoTapStart = null;
  photoZoom.videoSwipeStart = null;
  clearViewerSwipeVisual();
  closeViewerSpeedMenu();
  if (!photoViewer.classList.contains("hidden")) {
    // The viewer stays open after the browser leaves fullscreen, but its
    // controls must immediately accept touches again.
    document.body.style.overflow = "hidden";
    showViewerVideoControls();
  }
}

function beginViewerFullscreenTransition() {
  viewerFullscreenTransition = true;
  if (viewerFullscreenRecoveryTimer) clearTimeout(viewerFullscreenRecoveryTimer);
  viewerFullscreenRecoveryTimer = setTimeout(() => {
    viewerFullscreenRecoveryTimer = null;
    if (!viewerIsFullscreen()) restoreViewerAfterFullscreenExit();
    else finishViewerFullscreenTransition();
  }, 1600);
}

function isViewerVideoEmptyArea(event) {
  if (!photoViewerVideo.videoWidth || !photoViewerVideo.videoHeight) return false;
  const rect = photoViewerVideo.getBoundingClientRect();
  const elementRatio = rect.width / rect.height;
  const videoRatio = photoViewerVideo.videoWidth / photoViewerVideo.videoHeight;
  let visibleWidth = rect.width;
  let visibleHeight = rect.height;
  if (videoRatio > elementRatio) visibleHeight = rect.width / videoRatio;
  else visibleWidth = rect.height * videoRatio;
  const left = rect.left + (rect.width - visibleWidth) / 2;
  const top = rect.top + (rect.height - visibleHeight) / 2;
  return event.clientX < left
    || event.clientX > left + visibleWidth
    || event.clientY < top
    || event.clientY > top + visibleHeight;
}

function revealViewerVideoControls() {
  showViewerVideoControls();
  scheduleViewerVideoControlsHide();
}

function scheduleViewerChromeHide() {
  if (viewerChromeTimer) clearTimeout(viewerChromeTimer);
  viewerChromeTimer = setTimeout(() => {
    viewerChromeTimer = null;
    if (!photoViewer.classList.contains("hidden")) {
      photoViewer.classList.add("viewer-chrome-hidden");
    }
  }, 2000);
}

function revealViewerChrome(event = null) {
  photoViewer.classList.remove("viewer-chrome-hidden");
  scheduleViewerChromeHide();
  const touchZoomGesture = event?.pointerType === "touch" && (
    photoZoom.pointers.size >= 2
    || Boolean(photoZoom.pinchDistance)
    || performance.now() < photoZoom.suppressControlsUntil
  );
  if (!touchZoomGesture) revealViewerVideoControls();
}

function setPhotoViewerLoading(isLoading) {
  photoViewerLoading.classList.toggle("is-visible", Boolean(isLoading));
}

function openPhotoViewer(source, type = "photo", sourceVideo = null, gallery = null, galleryIndex = 0, isAnimation = false, fallbackSource = "") {
  const target = type === "video" ? photoViewerVideo : photoViewerImage;
  const shouldReset = photoViewer.classList.contains("hidden") || photoZoom.element !== target || target.src !== source;
  if (shouldReset) {
    photoZoom.scale = 1;
    photoZoom.x = 0;
    photoZoom.y = 0;
  }
  photoZoom.type = type;
  photoZoom.element = target;
  photoZoom.sourceVideo = sourceVideo;
  photoZoom.isAnimation = type === "video" && isAnimation;
  photoZoom.gallery = Array.isArray(gallery) && gallery.length
    ? gallery
    : type === "photo" ? [source] : [];
  photoZoom.galleryIndex = Math.max(0, Math.min(Number(galleryIndex) || 0, Math.max(0, photoZoom.gallery.length - 1)));
  photoViewerImage.classList.toggle("hidden", type !== "photo");
  photoViewerVideo.classList.toggle("hidden", type !== "video");
  photoViewerZoomControls.classList.toggle("hidden", type === "video");
  viewerVideoControls.classList.toggle("hidden", type !== "video" || isAnimation);
  viewerVideoControls.classList.remove("is-idle");
  photoViewer.classList.remove("viewer-chrome-hidden");
  closeViewerSpeedMenu();

  // The fixed viewer already fills a phone screen. Entering native fullscreen
  // during the opening tap makes Android briefly anchor video at the bottom.
  photoZoom.mobileFullscreenSession = false;
  photoViewer.classList.remove("mobile-fullscreen-entering");

  // Make the media element visible before calling video.play(). Browsers can
  // reject Play for an element inside `display: none`; retrying after metadata
  // then happens outside the user's click and is blocked as autoplay.
  photoViewer.classList.remove("hidden");
  revealViewerChrome();
  document.body.classList.add("media-viewer-open");
  document.body.style.overflow = "hidden";
  if (type === "video") {
    if (viewerAutoplayRetryTimer) clearTimeout(viewerAutoplayRetryTimer);
    viewerAutoplayRetryTimer = null;
    const videoFallbackSource = String(fallbackSource || "");
    const savedAudio = getSavedVideoAudio();
    const previewState = sourceVideo?.videoPreviewState;
    if (!isAnimation && previewState) {
      activateVideoDownloadTracking(previewState);
      controlVideoDownload(previewState, "resume");
    }
    const preview = sourceVideo?.poster || previewState?.poster || "";
    if (preview) photoViewerVideo.poster = preview;
    else photoViewerVideo.removeAttribute("poster");
    setPhotoViewerLoading(true);
    const hideViewerLoading = () => setPhotoViewerLoading(false);
    photoViewerVideo.addEventListener("loadeddata", hideViewerLoading, { once: true });
    photoViewerVideo.addEventListener("canplay", hideViewerLoading, { once: true });
    photoViewerVideo.addEventListener("playing", hideViewerLoading, { once: true });
    photoViewerVideo.addEventListener("error", hideViewerLoading, { once: true });
    photoViewerVideo.controls = false;
    photoViewerVideo.preload = "auto";
    photoViewerVideo.loop = isAnimation;
    photoViewerVideo.autoplay = false;
    photoViewerVideo.defaultMuted = false;
    photoViewerVideo.removeAttribute("autoplay");
    photoViewerVideo.removeAttribute("muted");
    photoViewerVideo.muted = isAnimation || savedAudio.muted;
    photoViewerVideo.volume = isAnimation ? 0 : savedAudio.volume;
    photoViewerVideo.disablePictureInPicture = isAnimation;
    setViewerPlaybackRate(isAnimation ? 1 : (previewState?.playbackRate || sourceVideo?.playbackRate || 1));
    const sourceTime = Number.isFinite(previewState?.currentTime)
      ? previewState.currentTime
      : sourceVideo?.currentTime || 0;
    // GIF-анимация должна продолжать играть и в исходной карточке, и в окне
    // просмотра. Пауза исходного video здесь останавливала GIF уже от простого
    // нажатия на неё.
    const shouldAutoplay = true;
    const mobileMutedBootstrap = !isAnimation
      && window.matchMedia?.("(hover: none), (pointer: coarse)")?.matches;
    if (mobileMutedBootstrap) {
      photoViewerVideo.autoplay = true;
      photoViewerVideo.defaultMuted = true;
      photoViewerVideo.muted = true;
      photoViewerVideo.setAttribute("autoplay", "");
      photoViewerVideo.setAttribute("muted", "");
      photoViewerVideo.setAttribute("playsinline", "");
      photoViewerVideo.addEventListener("playing", () => {
        photoViewerVideo.defaultMuted = false;
        photoViewerVideo.removeAttribute("muted");
        applySavedAudioSettings(photoViewerVideo);
        updateViewerVideoControls();
      }, { once: true });
    }
    const autoplayToken = `${performance.now()}-${Math.random()}`;
    photoViewerVideo.dataset.autoplayToken = autoplayToken;
    if (!isAnimation && typeof sourceVideo?.pause === "function") sourceVideo.pause();
    const loadFallbackVideo = () => {
      if (photoViewerVideo.dataset.autoplayToken !== autoplayToken
        || photoViewer.classList.contains("hidden")
        || !videoFallbackSource
        || videoFallbackSource === source
        || photoViewerVideo.dataset.telegramFallbackSource === videoFallbackSource) return;
      photoViewerVideo.dataset.telegramFallbackSource = videoFallbackSource;
      photoViewerVideo.src = videoFallbackSource;
      photoViewerVideo.load();
    };
    photoViewerVideo.addEventListener("error", loadFallbackVideo, { once: true });
    if (photoViewerVideo.src !== source) {
      delete photoViewerVideo.dataset.telegramFallbackSource;
      photoViewerVideo.src = source;
      photoViewerVideo.load();
    }
    const playIfStillRequested = async () => {
      if (photoViewerVideo.dataset.autoplayToken !== autoplayToken) return;
      try {
        await photoViewerVideo.play();
      } catch (_) {
        if (
          photoViewerVideo.dataset.autoplayToken !== autoplayToken
          || photoViewer.classList.contains("hidden")
        ) return;
        // A delayed unmuted play is blocked on a number of mobile browsers.
        // Start muted instead of leaving a fully loaded video on Pause.
        photoViewerVideo.muted = true;
        updateViewerVideoControls();
        await photoViewerVideo.play().catch(() => {});
      }
    };
    if (viewerAutoplayRecoveryHandler) {
      photoViewerVideo.removeEventListener("pause", viewerAutoplayRecoveryHandler);
    }
    const autoplayDeadline = performance.now() + 18_000;
    let lastObservedPlaybackTime = Number(photoViewerVideo.currentTime) || 0;
    let lastPlaybackAdvanceAt = performance.now();
    let forcedPlaybackRestarts = 0;
    const stopAutoplayRetries = () => {
      if (viewerAutoplayRetryTimer) clearTimeout(viewerAutoplayRetryTimer);
      viewerAutoplayRetryTimer = null;
    };
    const keepAutoplayAlive = () => {
      stopAutoplayRetries();
      if (
        photoViewerVideo.dataset.autoplayToken !== autoplayToken
        || photoViewer.classList.contains("hidden")
        || performance.now() >= autoplayDeadline
      ) return;
      const now = performance.now();
      const currentTime = Number(photoViewerVideo.currentTime) || 0;
      if (Math.abs(currentTime - lastObservedPlaybackTime) >= 0.035) {
        lastObservedPlaybackTime = currentTime;
        lastPlaybackAdvanceAt = now;
        forcedPlaybackRestarts = 0;
      }
      if (photoViewerVideo.paused) {
        void playIfStillRequested();
      } else if (
        !photoViewerVideo.ended
        && !photoViewerVideo.seeking
        && photoViewerVideo.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA
        && now - lastPlaybackAdvanceAt >= 1100
        && forcedPlaybackRestarts < 4
      ) {
        // Some mobile fullscreen implementations keep `paused === false`
        // while the decoded frame clock is actually frozen. A real restart is
        // required there; another play() call alone is a no-op.
        forcedPlaybackRestarts += 1;
        lastPlaybackAdvanceAt = now;
        photoViewerVideo.pause();
        void playIfStillRequested();
      }
      viewerAutoplayRetryTimer = setTimeout(keepAutoplayAlive, 420);
    };
    viewerAutoplayRecoveryHandler = () => {
      if (
        photoViewerVideo.dataset.autoplayToken !== autoplayToken
        || photoViewer.classList.contains("hidden")
      ) return;
      lastPlaybackAdvanceAt = performance.now();
      if (photoViewerVideo.paused) void playIfStillRequested();
      keepAutoplayAlive();
    };
    photoViewerVideo.addEventListener("pause", viewerAutoplayRecoveryHandler);
    // Request playback while the original click/tap still grants browser
    // activation. Starting only after metadata arrives can be rejected and
    // leaves an already loaded video paused.
    if (shouldAutoplay) {
      void playIfStillRequested();
      keepAutoplayAlive();
      photoViewerVideo.addEventListener("loadeddata", () => {
        viewerAutoplayRecoveryHandler?.();
      }, { once: true });
      photoViewerVideo.addEventListener("canplay", () => {
        viewerAutoplayRecoveryHandler?.();
      }, { once: true });
    }
    const syncVideo = () => {
      if (Number.isFinite(sourceTime) && sourceTime > 0.05) photoViewerVideo.currentTime = sourceTime;
      if (shouldAutoplay) playIfStillRequested();
      updateViewerVideoControls();
    };
    if (photoViewerVideo.readyState >= 1) {
      syncVideo();
      if (photoViewerVideo.readyState >= 3) hideViewerLoading();
    } else photoViewerVideo.addEventListener("loadedmetadata", syncVideo, { once: true });
  } else {
    if (viewerAutoplayRetryTimer) clearTimeout(viewerAutoplayRetryTimer);
    viewerAutoplayRetryTimer = null;
    delete photoViewerVideo.dataset.autoplayToken;
    photoViewerVideo.pause();
    const requestedSource = String(source || "");
    const photoCandidates = [];
    const rememberPhotoCandidate = (candidate) => {
      const normalized = String(candidate || "");
      if (!normalized || photoCandidates.includes(normalized)) return;
      photoCandidates.push(normalized);
    };
    rememberPhotoCandidate(requestedSource);
    if (/^https:\/\//i.test(requestedSource)) {
      rememberPhotoCandidate(`/api/image-proxy?url=${encodeURIComponent(requestedSource)}`);
    }
    rememberPhotoCandidate(fallbackSource);
    const activePhotoEntry = photoZoom.gallery?.[photoZoom.galleryIndex];
    const requestToken = `${performance.now()}-${Math.random()}`;
    if (photoViewerImage.viewerErrorHandler) {
      photoViewerImage.removeEventListener("error", photoViewerImage.viewerErrorHandler);
      photoViewerImage.viewerErrorHandler = null;
    }
    photoViewerImage.dataset.viewerRequest = requestToken;
    photoViewerImage.classList.add("is-switching");
    setPhotoViewerLoading(true);
    let photoCandidateIndex = 0;
    let photoRefreshAttempted = false;
    const refreshPhotoCandidates = async () => {
      if (
        photoRefreshAttempted
        || !activePhotoEntry
        || typeof activePhotoEntry !== "object"
        || !activePhotoEntry.post?.id
        || !Number.isInteger(activePhotoEntry.mediaIndex)
        || activePhotoEntry.mediaIndex < 0
      ) return false;
      photoRefreshAttempted = true;
      try {
        const freshItem = await refreshPostMediaItem(
          activePhotoEntry.post,
          activePhotoEntry.mediaIndex,
          activePhotoEntry.item,
        );
        if (photoViewerImage.dataset.viewerRequest !== requestToken || !freshItem?.url) return false;
        activePhotoEntry.item = freshItem;
        activePhotoEntry.source = freshItem.url;
        activePhotoEntry.fallbackSource = freshItem.telegram_fallback_url || "";
        // Prefer the stable local proxy, then retain Telegram sources as fallbacks.
        rememberPhotoCandidate(currentImageViewerSource(null, freshItem.url));
        rememberPhotoCandidate(freshItem.url);
        rememberPhotoCandidate(freshItem.telegram_fallback_url);
        return photoCandidateIndex < photoCandidates.length;
      } catch (_) {
        return false;
      }
    };
    const finishPhotoLoading = () => {
      if (photoViewerImage.dataset.viewerRequest !== requestToken) return;
      photoViewerImage.removeEventListener("error", tryNextPhotoCandidate);
      if (photoViewerImage.viewerErrorHandler === tryNextPhotoCandidate) {
        photoViewerImage.viewerErrorHandler = null;
      }
      photoViewerImage.classList.remove("is-switching");
      setPhotoViewerLoading(false);
      positionPhotoViewerNavigation();
    };
    const loadNextPhotoCandidate = async () => {
      if (photoViewerImage.dataset.viewerRequest !== requestToken) return;
      const candidate = photoCandidates[photoCandidateIndex++];
      if (!candidate) {
        if (await refreshPhotoCandidates()) {
          if (photoViewerImage.dataset.viewerRequest === requestToken) void loadNextPhotoCandidate();
          return;
        }
        finishPhotoLoading();
        return;
      }
      if (photoViewerImage.getAttribute("src") !== candidate) {
        photoViewerImage.removeAttribute("src");
      }
      photoViewerImage.src = candidate;
      if (photoViewerImage.complete && photoViewerImage.naturalWidth > 0) {
        requestAnimationFrame(finishPhotoLoading);
      }
    };
    function tryNextPhotoCandidate() {
      if (photoViewerImage.dataset.viewerRequest !== requestToken) return;
      void loadNextPhotoCandidate();
    }
    photoViewerImage.addEventListener("load", finishPhotoLoading, { once: true });
    photoViewerImage.viewerErrorHandler = tryNextPhotoCandidate;
    photoViewerImage.addEventListener("error", tryNextPhotoCandidate);
    // Clearing the old bitmap makes a slow Telegram download visible instead
    // of leaving the previous collage item on screen as if navigation failed.
    void loadNextPhotoCandidate();
  }
  updatePhotoViewerNavigation();
  applyPhotoTransform();
  if (type === "video" && !isAnimation) revealViewerVideoControls();
}

function openVideoInFullscreen(source, sourceVideo = null, isAnimation = false, fallbackSource = "") {
  openPhotoViewer(source, "video", sourceVideo, null, 0, isAnimation, fallbackSource);
  if (!isAnimation) {
    const mobileFullscreen = usesInAppVideoFullscreen();
    photoZoom.mobileFullscreenSession = mobileFullscreen;
    if (mobileFullscreen) {
      // A native Fullscreen API transition is unreliable on Android Chromium:
      // portrait video can be laid out against the old viewport and taps stop
      // restoring our controls. The fixed viewer already occupies the visual
      // viewport, so use that stable fullscreen surface on phones.
      activateSoftViewerFullscreen({ autoplay: true });
      return;
    }
    void toggleViewerFullscreen({ autoplay: true });
  }
}

function toggleMobileViewerVideoControls() {
  if (!usesInAppVideoFullscreen() || photoZoom.type !== "video" || photoZoom.isAnimation) return;
  if (viewerVideoControls.classList.contains("is-idle")) {
    showViewerVideoControls();
  } else {
    closeViewerSpeedMenu();
    viewerVideoControls.classList.add("is-idle");
  }
}

function showAdjacentPhoto(direction) {
  if (photoZoom.gallery.length < 2) return;
  const nextIndex = photoZoom.galleryIndex + direction;
  if (nextIndex < 0 || nextIndex >= photoZoom.gallery.length) return;
  const entry = photoZoom.gallery[nextIndex];
  if (typeof entry === "string") {
    openPhotoViewer(entry, "photo", null, photoZoom.gallery, nextIndex);
    return;
  }
  openPhotoViewer(
    entry.type === "photo"
      ? currentImageViewerSource(entry.sourceElement, entry.source)
      : entry.source,
    entry.type || "photo",
    entry.sourceVideo || null,
    photoZoom.gallery,
    nextIndex,
    Boolean(entry.isAnimation),
    entry.fallbackSource || "",
  );
}

function closePhotoViewer() {
  photoZoom.mobileFullscreenSession = false;
  photoViewer.classList.remove("mobile-fullscreen-entering");
  clearViewerSwipeVisual();
  delete photoViewerVideo.dataset.autoplayToken;
  if (viewerAutoplayRetryTimer) clearTimeout(viewerAutoplayRetryTimer);
  viewerAutoplayRetryTimer = null;
  if (viewerAutoplayRecoveryHandler) {
    photoViewerVideo.removeEventListener("pause", viewerAutoplayRecoveryHandler);
    viewerAutoplayRecoveryHandler = null;
  }
  if (document.fullscreenElement === photoViewer) {
    document.exitFullscreen().catch(() => {});
  }
  try { window.screen?.orientation?.unlock?.(); } catch (_error) { /* unsupported browser */ }
  if (viewerOrientationTimer) clearTimeout(viewerOrientationTimer);
  viewerOrientationTimer = null;
  finishViewerFullscreenTransition();
  photoViewer.classList.remove("soft-fullscreen");
  viewerVideoFullscreen.classList.remove("active");
  if (viewerControlsTimer) clearTimeout(viewerControlsTimer);
  viewerControlsTimer = null;
  if (viewerChromeTimer) clearTimeout(viewerChromeTimer);
  viewerChromeTimer = null;
  if (photoZoom.type === "video") {
    const sourceVideo = photoZoom.sourceVideo;
    const previewState = sourceVideo?.videoPreviewState;
    const viewerTime = Number.isFinite(photoViewerVideo.currentTime)
      ? photoViewerVideo.currentTime
      : previewState?.currentTime || 0;
    const viewerDuration = Number.isFinite(photoViewerVideo.duration) && photoViewerVideo.duration > 0
      ? photoViewerVideo.duration
      : previewState?.duration || 0;
    if (previewState && !photoZoom.isAnimation) {
      previewState.playbackRate = photoViewerVideo.playbackRate;
      previewState.update(viewerTime, viewerDuration);
      controlVideoDownload(previewState, "pause");
    }
    if (sourceVideo instanceof HTMLMediaElement) {
      const isDeferredPreview = sourceVideo.classList.contains("video-preview");
      const isCommentAutoplay = sourceVideo.dataset.commentAutoplay === "true";
      if (isDeferredPreview && !photoZoom.isAnimation && !isCommentAutoplay) {
        // Keep the remembered position in previewState, but leave the preview
        // itself without src so it cannot continue downloading in the feed.
        const deferredSource = sourceVideo.dataset.deferredSrc
          || sourceVideo.currentSrc
          || sourceVideo.getAttribute("src");
        sourceVideo.pause();
        if (!sourceVideo.dataset.deferredSrc && deferredSource) {
          sourceVideo.removeAttribute("src");
          sourceVideo.dataset.deferredSrc = deferredSource;
          sourceVideo.load();
        }
      } else if (Number.isFinite(viewerTime)) {
        sourceVideo.currentTime = viewerTime;
        sourceVideo.playbackRate = photoViewerVideo.playbackRate;
        sourceVideo.volume = photoViewerVideo.volume;
        sourceVideo.muted = isCommentAutoplay ? true : photoViewerVideo.muted;
        if (photoZoom.isAnimation || isCommentAutoplay) sourceVideo.play().catch(() => {});
      }
    }
    photoViewerVideo.pause();
    // Остановка с очисткой src отменяет дальнейшую подгрузку большого видео.
    photoViewerVideo.preload = "none";
    photoViewerVideo.removeAttribute("src");
    delete photoViewerVideo.dataset.telegramFallbackSource;
    photoViewerVideo.load();
  }
  setPhotoViewerLoading(false);
  closeViewerSpeedMenu();
  photoViewer.classList.add("hidden");
  photoViewer.classList.remove("viewer-chrome-hidden");
  document.body.classList.remove("media-viewer-open");
  document.body.style.overflow = "";
  photoZoom.pointers.clear();
  photoZoom.dragStart = null;
  photoZoom.emptyAreaTapStart = null;
  photoZoom.lastVideoTouchTap = null;
  photoZoom.videoSwipeStart = null;
  photoZoom.gallerySwipeStart = null;
  photoZoom.sourceVideo = null;
  photoZoom.suppressControlsUntil = 0;
  if (photoZoom.singleVideoTouchTimer) clearTimeout(photoZoom.singleVideoTouchTimer);
  photoZoom.singleVideoTouchTimer = null;
}

function pointerDistance(points) {
  const [first, second] = [...points.values()];
  return Math.hypot(second.x - first.x, second.y - first.y);
}

// Keep two-finger zoom for the media viewer's own pointer gestures, but do not
// let mobile browsers scale the complete feed or comments interface.
document.addEventListener("touchmove", (event) => {
  if (event.touches.length > 1 && photoViewer.classList.contains("hidden")) {
    event.preventDefault();
  }
}, { passive: false });
for (const eventName of ["gesturestart", "gesturechange"]) {
  document.addEventListener(eventName, (event) => {
    if (photoViewer.classList.contains("hidden")) event.preventDefault();
  }, { passive: false });
}

let viewerGalleryWheelAt = 0;
photoViewerStage.addEventListener("wheel", (event) => {
  event.preventDefault();
  if (photoZoom.gallery.length > 1 && photoZoom.scale === 1) {
    const mediaRect = photoZoom.element.getBoundingClientRect();
    const overActualMedia = event.clientX >= mediaRect.left
      && event.clientX <= mediaRect.right
      && event.clientY >= mediaRect.top
      && event.clientY <= mediaRect.bottom;
    if (!overActualMedia) {
      const now = performance.now();
      if (now - viewerGalleryWheelAt >= 180) {
        viewerGalleryWheelAt = now;
        showAdjacentPhoto(event.deltaY > 0 ? 1 : -1);
      }
      return;
    }
  }
  changePhotoZoom(event.deltaY < 0 ? 1.2 : 0.84);
}, { passive: false });

photoViewerStage.addEventListener("pointerdown", (event) => {
  const firstMediaPointer = photoZoom.pointers.size === 0;
  const firstVideoPointer = photoZoom.type === "video"
    && firstMediaPointer;
  if (!firstVideoPointer) {
    event.preventDefault();
    photoViewerStage.setPointerCapture(event.pointerId);
  }
  photoZoom.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  const startedOnEmptyVideoArea = event.target === photoViewerVideo
    && isViewerVideoEmptyArea(event);
  if (
    event.target === photoViewerStage
    || startedOnEmptyVideoArea
  ) {
    photoZoom.emptyAreaTapStart = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      moved: false,
    };
  } else {
    photoZoom.emptyAreaTapStart = null;
  }
  if (firstVideoPointer) {
    photoZoom.videoTapStart = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
  }
  if (
    firstMediaPointer
    && event.pointerType === "touch"
    && usesInAppVideoFullscreen()
    && photoZoom.scale === 1
  ) {
    photoZoom.videoSwipeStart = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      currentX: event.clientX,
      currentY: event.clientY,
      active: false,
    };
    if (photoZoom.gallery.length > 1) {
      photoZoom.gallerySwipeStart = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        active: false,
      };
    }
  }
  if (photoZoom.pointers.size === 2) {
    photoZoom.emptyAreaTapStart = null;
    photoZoom.videoSwipeStart = null;
    photoZoom.gallerySwipeStart = null;
    clearViewerSwipeVisual();
    photoZoom.pinchDistance = pointerDistance(photoZoom.pointers);
    photoZoom.pinchScale = photoZoom.scale;
    photoZoom.dragStart = null;
    photoZoom.suppressControlsUntil = performance.now() + 900;
    if (photoZoom.type === "video" && !photoZoom.isAnimation) {
      viewerVideoControls.classList.add("is-idle");
    }
  } else if (photoZoom.pointers.size === 1) {
    photoZoom.dragStart = {
      pointerX: event.clientX,
      pointerY: event.clientY,
      imageX: photoZoom.x,
      imageY: photoZoom.y,
    };
  }
});

photoViewerStage.addEventListener("pointermove", (event) => {
  if (!photoZoom.pointers.has(event.pointerId)) return;
  if (photoZoom.gallerySwipeStart?.pointerId === event.pointerId) {
    const swipe = photoZoom.gallerySwipeStart;
    const deltaX = event.clientX - swipe.x;
    const deltaY = event.clientY - swipe.y;
    if (!swipe.active && Math.abs(deltaX) > 8 && Math.abs(deltaX) > Math.abs(deltaY) * 1.12) {
      swipe.active = true;
      photoZoom.videoSwipeStart = null;
      photoZoom.emptyAreaTapStart = null;
    }
    if (swipe.active) {
      event.preventDefault();
      moveViewerGallerySwipe(deltaX);
    }
  }
  if (photoZoom.videoSwipeStart?.pointerId === event.pointerId) {
    const swipe = photoZoom.videoSwipeStart;
    swipe.currentX = event.clientX;
    swipe.currentY = event.clientY;
    const deltaX = event.clientX - swipe.x;
    const deltaY = event.clientY - swipe.y;
    const canCloseUp = deltaY < -8;
    const canCloseDown = photoZoom.type === "video" && deltaY > 8;
    if (!swipe.active && (canCloseUp || canCloseDown) && Math.abs(deltaY) > Math.abs(deltaX) * 1.12) {
      swipe.active = true;
      photoZoom.gallerySwipeStart = null;
      photoZoom.videoTapStart = null;
      if (photoZoom.emptyAreaTapStart?.pointerId === event.pointerId) {
        photoZoom.emptyAreaTapStart.moved = true;
      }
    }
    if (swipe.active) {
      event.preventDefault();
      moveViewerWithSwipe(deltaY);
    }
  }
  if (photoZoom.emptyAreaTapStart?.pointerId === event.pointerId) {
    const moved = Math.hypot(
      event.clientX - photoZoom.emptyAreaTapStart.x,
      event.clientY - photoZoom.emptyAreaTapStart.y,
    );
    // Не сбрасываем сам объект: pointerup должен знать, что это было именно
    // перетаскивание, а не клик по пустому месту вокруг изображения.
    // При увеличенном медиа даже небольшое смещение — это drag, а не попытка
    // закрыть просмотр. Для обычного клика по фону оставляем более широкий
    // допуск, чтобы не ломать закрытие от микродрожания мыши.
    if (moved > (photoZoom.scale > 1 ? 2 : 8)) photoZoom.emptyAreaTapStart.moved = true;
  }
  if (photoZoom.videoTapStart?.pointerId === event.pointerId) {
    const moved = Math.hypot(
      event.clientX - photoZoom.videoTapStart.x,
      event.clientY - photoZoom.videoTapStart.y,
    );
    if (moved > 6) {
      photoZoom.videoTapStart = null;
      photoZoom.ignoreVideoClickUntil = performance.now() + 350;
    }
  }
  photoZoom.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (photoZoom.pointers.size >= 2 && photoZoom.pinchDistance) {
    event.preventDefault();
    const distance = pointerDistance(photoZoom.pointers);
    setPhotoZoom(photoZoom.pinchScale * (distance / photoZoom.pinchDistance));
  } else if (photoZoom.pointers.size === 1 && photoZoom.dragStart && photoZoom.scale > 1) {
    event.preventDefault();
    photoZoom.x = photoZoom.dragStart.imageX + event.clientX - photoZoom.dragStart.pointerX;
    photoZoom.y = photoZoom.dragStart.imageY + event.clientY - photoZoom.dragStart.pointerY;
    applyPhotoTransform();
  }
});

function releasePhotoPointer(event) {
  const wasPinching = photoZoom.pointers.size >= 2 || Boolean(photoZoom.pinchDistance);
  const emptyAreaTap = photoZoom.emptyAreaTapStart;
  const shouldCloseFromEmptyArea = event.type !== "pointercancel"
    && emptyAreaTap?.pointerId === event.pointerId
    && !emptyAreaTap.moved;
  const videoTapStart = photoZoom.videoTapStart;
  const isTouchVideoTap = event.type === "pointerup"
    && event.pointerType === "touch"
    && videoTapStart?.pointerId === event.pointerId
    && event.target === photoViewerVideo
    && !isViewerVideoEmptyArea(event);
  const videoSwipe = photoZoom.videoSwipeStart?.pointerId === event.pointerId
    ? photoZoom.videoSwipeStart
    : null;
  const gallerySwipe = photoZoom.gallerySwipeStart?.pointerId === event.pointerId
    ? photoZoom.gallerySwipeStart
    : null;
  const swipeX = videoSwipe ? event.clientX - videoSwipe.x : 0;
  const swipeY = videoSwipe ? event.clientY - videoSwipe.y : 0;
  const swipeThreshold = Math.max(64, Math.min(110, window.innerHeight * 0.11));
  const shouldCloseFromSwipe = event.type === "pointerup"
    && event.pointerType === "touch"
    && videoSwipe
    && videoSwipe.active
    && (swipeY <= -swipeThreshold || (
      photoZoom.type === "video"
      && viewerIsFullscreen()
      && swipeY >= swipeThreshold
    ))
    && Math.abs(swipeY) > Math.abs(swipeX) * 1.2;
  const gallerySwipeX = gallerySwipe ? event.clientX - gallerySwipe.x : 0;
  const shouldChangeGallery = event.type === "pointerup"
    && event.pointerType === "touch"
    && gallerySwipe?.active
    && Math.abs(gallerySwipeX) >= Math.max(48, Math.min(88, window.innerWidth * 0.14));
  if (emptyAreaTap?.pointerId === event.pointerId) photoZoom.emptyAreaTapStart = null;
  if (photoZoom.videoTapStart?.pointerId === event.pointerId) {
    photoZoom.videoTapStart = null;
  }
  if (photoZoom.videoSwipeStart?.pointerId === event.pointerId) {
    photoZoom.videoSwipeStart = null;
  }
  if (photoZoom.gallerySwipeStart?.pointerId === event.pointerId) {
    photoZoom.gallerySwipeStart = null;
  }
  photoZoom.pointers.delete(event.pointerId);
  photoZoom.pinchDistance = 0;
  if (wasPinching) photoZoom.suppressControlsUntil = performance.now() + 900;
  if (photoZoom.pointers.size === 1) {
    const remaining = [...photoZoom.pointers.values()][0];
    photoZoom.dragStart = {
      pointerX: remaining.x,
      pointerY: remaining.y,
      imageX: photoZoom.x,
      imageY: photoZoom.y,
    };
  } else {
    photoZoom.dragStart = null;
  }
  if (gallerySwipe?.active) {
    event.preventDefault();
    event.stopPropagation();
    if (shouldChangeGallery) showAdjacentPhoto(gallerySwipeX < 0 ? 1 : -1);
    clearViewerSwipeVisual({ animate: !shouldChangeGallery });
    return;
  }
  if (shouldCloseFromSwipe) {
    photoZoom.lastVideoTouchTap = null;
    if (photoZoom.singleVideoTouchTimer) clearTimeout(photoZoom.singleVideoTouchTimer);
    photoZoom.singleVideoTouchTimer = null;
    event.preventDefault();
    event.stopPropagation();
    finishViewerSwipeClose(swipeY);
    return;
  }
  if (videoSwipe?.active) {
    event.preventDefault();
    event.stopPropagation();
    clearViewerSwipeVisual({ animate: true });
    return;
  }
  if (isTouchVideoTap) {
    const now = performance.now();
    photoZoom.lastVideoTouchTap = null;
    photoZoom.ignoreVideoClickUntil = now + 480;
    event.preventDefault();
    event.stopPropagation();
    toggleMobileViewerVideoControls();
    return;
  }
  if (shouldCloseFromEmptyArea) {
    // Keep the overlay alive through this pointer sequence so the click cannot
    // land on a button in the feed after the viewer disappears.
    event.preventDefault();
    event.stopPropagation();
    setTimeout(closePhotoViewer, 0);
  }
}

photoViewerStage.addEventListener("pointerup", releasePhotoPointer);
photoViewerStage.addEventListener("pointercancel", releasePhotoPointer);
document.querySelector("#photoViewerClose").addEventListener("click", closePhotoViewer);
photoViewerPrev.addEventListener("click", (event) => {
  event.currentTarget.blur();
  showAdjacentPhoto(-1);
});
photoViewerNext.addEventListener("click", (event) => {
  event.currentTarget.blur();
  showAdjacentPhoto(1);
});
photoViewerImage.addEventListener("load", positionPhotoViewerNavigation);
photoViewerVideo.addEventListener("loadedmetadata", positionPhotoViewerNavigation);
window.addEventListener("resize", positionPhotoViewerNavigation, { passive: true });
document.querySelector("#zoomOutButton").addEventListener("click", () => changePhotoZoom(0.8));
document.querySelector("#zoomInButton").addEventListener("click", () => changePhotoZoom(1.25));
photoViewerScale.addEventListener("click", () => setPhotoZoom(1));
viewerVideoPlay.addEventListener("click", () => {
  if (photoViewerVideo.paused) photoViewerVideo.play().catch(() => {});
  else {
    delete photoViewerVideo.dataset.autoplayToken;
    photoViewerVideo.pause();
  }
});
viewerVideoMute.addEventListener("click", () => {
  photoViewerVideo.muted = !photoViewerVideo.muted;
  saveVideoAudio();
  updateViewerVideoControls();
});
viewerVideoVolume.addEventListener("input", () => {
  photoViewerVideo.volume = Number(viewerVideoVolume.value);
  photoViewerVideo.muted = photoViewerVideo.volume === 0;
  saveVideoAudio();
  updateViewerVideoControls();
});
viewerVideoSeek.addEventListener("input", () => {
  if (!Number.isFinite(photoViewerVideo.duration) || photoViewerVideo.duration <= 0) return;
  photoViewerVideo.currentTime = (Number(viewerVideoSeek.value) / 1000) * photoViewerVideo.duration;
  updateViewerVideoControls();
});
viewerVideoFullscreen.addEventListener("pointerdown", (event) => {
  // On phones this must not become a tap on the video behind the button.
  event.stopPropagation();
});

function activateSoftViewerFullscreen({ autoplay = false } = {}) {
  photoViewer.classList.add("soft-fullscreen");
  photoViewer.classList.remove("mobile-fullscreen-entering");
  viewerVideoFullscreen.classList.add("active");
  updatePhotoViewerNavigation();
  finishViewerFullscreenTransition();
  if (autoplay && !photoZoom.isAnimation) photoViewerVideo.play().catch(() => {});
  showViewerVideoControls();
  scheduleViewerVideoControlsHide();
}

async function toggleViewerFullscreen({ autoplay = false } = {}) {
  if (photoZoom.type !== "video" || photoViewer.classList.contains("hidden")) return;
  if (viewerFullscreenTransition) return;
  try {
    if (photoViewerVideo.webkitDisplayingFullscreen === true && document.fullscreenElement !== photoViewer) {
      beginViewerFullscreenTransition();
      photoViewerVideo.webkitExitFullscreen?.();
      return;
    }
    if (document.fullscreenElement === photoViewer) {
      beginViewerFullscreenTransition();
      await document.exitFullscreen();
      return;
    }
    if (photoViewer.classList.contains("soft-fullscreen")) {
      photoViewer.classList.remove("soft-fullscreen");
      viewerVideoFullscreen.classList.remove("active");
      updatePhotoViewerNavigation();
      try { window.screen?.orientation?.unlock?.(); } catch (_error) { /* unsupported browser */ }
      scheduleViewerVideoControlsHide();
      return;
    }
    if (document.fullscreenElement) return;
    // На телефоне нужен настоящий fullscreen, а не увеличение элемента в
    // пределах страницы. Старый soft-fullscreen оставляем только запасным
    // вариантом для браузеров без Fullscreen API.
    const requestFullscreen = photoViewer.requestFullscreen
      || photoViewer.webkitRequestFullscreen
      || photoViewer.msRequestFullscreen;
    if (requestFullscreen) {
      beginViewerFullscreenTransition();
      if (autoplay && !photoZoom.isAnimation) photoViewerVideo.play().catch(() => {});
      await requestFullscreen.call(photoViewer);
      return;
    }
    if (photoViewerVideo.webkitEnterFullscreen) {
      beginViewerFullscreenTransition();
      if (autoplay && !photoZoom.isAnimation) photoViewerVideo.play().catch(() => {});
      photoViewerVideo.webkitEnterFullscreen();
      return;
    }
  } catch (_error) {
    // Some mobile browsers expose requestFullscreen() but reject it for a
    // container element. Keep the same one-tap flow with an in-page fullscreen
    // instead of dropping back to the small viewer or leaving it half-open.
    if (usesInAppVideoFullscreen() && !photoViewer.classList.contains("hidden")) {
      photoZoom.mobileFullscreenSession = true;
      activateSoftViewerFullscreen({ autoplay });
      return;
    }
    photoViewer.classList.remove("mobile-fullscreen-entering");
    photoZoom.mobileFullscreenSession = false;
    restoreViewerAfterFullscreenExit();
    return;
  }
  // Only browsers without any Fullscreen API use the in-page fallback.
  beginViewerFullscreenTransition();
  activateSoftViewerFullscreen({ autoplay });
}
viewerVideoFullscreen.addEventListener("click", (event) => {
  event.preventDefault();
  event.stopPropagation();
  if (usesInAppVideoFullscreen() && viewerIsFullscreen()) {
    closePhotoViewer();
    return;
  }
  void toggleViewerFullscreen();
});
document.addEventListener("fullscreenchange", () => {
  photoViewer.classList.remove("mobile-fullscreen-entering");
  finishViewerFullscreenTransition();
  viewerVideoFullscreen.classList.toggle("active", viewerIsFullscreen());
  photoViewer.classList.toggle("viewer-native-fullscreen", viewerIsFullscreen());
  updatePhotoViewerNavigation();
  syncViewerFullscreenOrientation();
  if (viewerIsFullscreen()) {
    if (photoViewerVideo.dataset.autoplayToken) {
      photoViewerVideo.play().catch(() => {});
      viewerAutoplayRecoveryHandler?.();
    }
    showViewerVideoControls();
    scheduleViewerVideoControlsHide();
  } else if (photoZoom.mobileFullscreenSession && !photoViewer.classList.contains("hidden")) {
    closePhotoViewer();
  } else {
    restoreViewerAfterFullscreenExit();
    scheduleViewerVideoControlsHide();
  }
});
document.addEventListener("fullscreenerror", () => {
  if (
    usesInAppVideoFullscreen()
    && photoZoom.mobileFullscreenSession
    && !photoViewer.classList.contains("hidden")
  ) {
    activateSoftViewerFullscreen({ autoplay: true });
    return;
  }
  restoreViewerAfterFullscreenExit();
});
photoViewerVideo.addEventListener("webkitbeginfullscreen", () => {
  photoViewer.classList.remove("mobile-fullscreen-entering");
  finishViewerFullscreenTransition();
  viewerVideoFullscreen.classList.add("active");
  syncViewerFullscreenOrientation();
  if (photoViewerVideo.dataset.autoplayToken) {
    photoViewerVideo.play().catch(() => {});
    viewerAutoplayRecoveryHandler?.();
  }
});
photoViewerVideo.addEventListener("webkitendfullscreen", () => {
  if (photoZoom.mobileFullscreenSession && !photoViewer.classList.contains("hidden")) {
    closePhotoViewer();
  } else {
    restoreViewerAfterFullscreenExit();
  }
  syncViewerFullscreenOrientation();
});
photoViewerVideo.addEventListener("loadedmetadata", syncViewerFullscreenOrientation);
viewerSpeedToggle.addEventListener("click", (event) => {
  event.stopPropagation();
  const opening = viewerSpeedMenu.classList.contains("hidden");
  viewerSpeedMenu.classList.toggle("hidden", !opening);
  viewerSpeedToggle.setAttribute("aria-expanded", String(opening));
  if (opening) showViewerVideoControls();
  else scheduleViewerVideoControlsHide();
});
viewerSpeedMenu.addEventListener("click", (event) => event.stopPropagation());
viewerSpeedRange.addEventListener("input", () => setViewerPlaybackRate(viewerSpeedRange.value));
document.querySelectorAll("[data-viewer-speed]").forEach((button) => {
  button.addEventListener("click", () => {
    setViewerPlaybackRate(button.dataset.viewerSpeed);
    closeViewerSpeedMenu();
    scheduleViewerVideoControlsHide();
  });
});
photoViewerVideo.addEventListener("click", (event) => {
  if (isViewerVideoEmptyArea(event)) {
    event.preventDefault();
    event.stopPropagation();
    closePhotoViewer();
    return;
  }
  if (photoZoom.isAnimation) return;
  if (performance.now() < photoZoom.ignoreVideoClickUntil) return;
  if (usesInAppVideoFullscreen()) {
    event.preventDefault();
    event.stopPropagation();
    toggleMobileViewerVideoControls();
    return;
  }
  const touchTap = photoZoom.lastVideoTouchTap;
  if (touchTap && performance.now() - touchTap.at < 360) {
    if (photoZoom.singleVideoTouchTimer) clearTimeout(photoZoom.singleVideoTouchTimer);
    photoZoom.singleVideoTouchTimer = setTimeout(() => {
      photoZoom.singleVideoTouchTimer = null;
      if (photoZoom.lastVideoTouchTap !== touchTap) return;
      photoZoom.lastVideoTouchTap = null;
      if (photoViewerVideo.paused) photoViewerVideo.play().catch(() => {});
      else {
        delete photoViewerVideo.dataset.autoplayToken;
        photoViewerVideo.pause();
      }
    }, 340);
    return;
  }
  if (photoViewerVideo.paused) photoViewerVideo.play().catch(() => {});
  else {
    delete photoViewerVideo.dataset.autoplayToken;
    photoViewerVideo.pause();
  }
});
photoViewerVideo.addEventListener("dblclick", (event) => {
  if (photoZoom.type !== "video" || photoZoom.isAnimation) return;
  event.preventDefault();
  event.stopPropagation();
  if (usesInAppVideoFullscreen()) return;
  photoZoom.ignoreVideoClickUntil = performance.now() + 360;
  if (usesInAppVideoFullscreen() && viewerIsFullscreen()) {
    closePhotoViewer();
  } else {
    void toggleViewerFullscreen({ autoplay: true });
  }
});
for (const eventName of ["loadedmetadata", "loadeddata", "durationchange", "progress", "canplay", "timeupdate", "volumechange", "ratechange"]) {
  photoViewerVideo.addEventListener(eventName, updateViewerVideoControls);
}
photoViewerVideo.addEventListener("play", () => {
  if (photoViewer.classList.contains("hidden")) {
    photoViewerVideo.pause();
    return;
  }
  updateViewerVideoControls();
  scheduleViewerVideoControlsHide();
});
photoViewerVideo.addEventListener("pause", () => {
  updateViewerVideoControls();
  showViewerVideoControls();
});
photoViewer.addEventListener("pointermove", revealViewerChrome);
viewerVideoControls.addEventListener("pointermove", revealViewerChrome);
viewerVideoControls.addEventListener("click", (event) => event.stopPropagation());
photoViewer.addEventListener("click", (event) => {
  if (!viewerSpeedMenu.classList.contains("hidden") && !event.target.closest(".viewer-speed-wrap")) {
    closeViewerSpeedMenu();
  }
  // Закрытие по фону обрабатывается в pointerup у сцены: там можно отличить
  // настоящий клик от drag. Здесь не закрываем, иначе последующий click после
  // перетаскивания снова прятал бы увеличенное фото.
});

function cachedCommentPreview(postId) {
  if (!commentPreviewCache.has(postId)) return null;
  const value = commentPreviewCache.get(postId);
  commentPreviewCache.delete(postId);
  commentPreviewCache.set(postId, value);
  return value;
}

function storeCommentPreview(postId, result) {
  commentPreviewCache.delete(postId);
  commentPreviewCache.set(postId, result);
  while (commentPreviewCache.size > COMMENT_PREVIEW_CACHE_LIMIT) {
    commentPreviewCache.delete(commentPreviewCache.keys().next().value);
  }
}

function pumpCommentPreviewQueue() {
  while (commentPreviewActive < COMMENT_PREVIEW_CONCURRENCY && commentPreviewQueue.length) {
    const job = commentPreviewQueue.shift();
    commentPreviewActive += 1;
    Promise.resolve()
      .then(job.task)
      .then(job.resolve, job.reject)
      .finally(() => {
        commentPreviewActive -= 1;
        pumpCommentPreviewQueue();
      });
  }
}

function enqueueCommentPreview(task) {
  return new Promise((resolve, reject) => {
    commentPreviewQueue.push({ task, resolve, reject });
    pumpCommentPreviewQueue();
  });
}

function requestCommentPreview(postId) {
  const cached = cachedCommentPreview(postId);
  if (cached) return Promise.resolve(cached);
  if (commentPreviewRequests.has(postId)) return commentPreviewRequests.get(postId);
  const request = enqueueCommentPreview(() => {
    const slot = document.querySelector(`[data-comment-preview-post-id="${postId}"]`);
    if (!slot) return null;
    return api(`/api/posts/${postId}/comments/preview`);
  })
    .then((result) => {
      if (result) storeCommentPreview(postId, result);
      return result;
    })
    .finally(() => commentPreviewRequests.delete(postId));
  commentPreviewRequests.set(postId, request);
  return request;
}

function commentCountText(total) {
  const value = Math.max(0, Number(total) || 0);
  const lastTwo = value % 100;
  const last = value % 10;
  const word = lastTwo >= 11 && lastTwo <= 14
    ? "комментариев"
    : last === 1 ? "комментарий" : [2, 3, 4].includes(last) ? "комментария" : "комментариев";
  return `${value} ${word}`;
}

function commentMediaLabel(comment) {
  const types = new Set((comment.media || []).map((item) => item.type));
  if (types.has("sticker")) return "Стикер";
  if (types.has("animation")) return "GIF";
  if (types.has("video") || types.has("round_video")) return "Видео";
  if (types.has("photo")) return "Изображение";
  if (types.has("voice")) return "Голосовое сообщение";
  if (types.has("audio")) return "Аудио";
  return "Комментарий без текста";
}

function bindPostCommentPreviewActions(bar, post, discussionUrl = "") {
  let longPressTimer = null;
  let longPressStart = null;
  let suppressPreviewClickUntil = 0;
  let suppressNativeContextUntil = 0;
  const clearLongPress = () => {
    clearTimeout(longPressTimer);
    longPressTimer = null;
    longPressStart = null;
  };
  const openDiscussionMenu = (clientX, clientY) => {
    const url = String(discussionUrl || post?.original_url || "").trim();
    if (!url) {
      showToast("Ссылка на обсуждение недоступна");
      return;
    }
    openPostContextMenu(post, bar.closest(".post-card"), clientX, clientY, { discussionUrl: url });
  };
  bar.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    clearLongPress();
    if (performance.now() < suppressNativeContextUntil) return;
    suppressPreviewClickUntil = performance.now() + 700;
    openDiscussionMenu(event.clientX, event.clientY);
  });
  bar.addEventListener("pointerdown", (event) => {
    if (event.pointerType !== "touch" || event.button !== 0) return;
    clearLongPress();
    longPressStart = { x: event.clientX, y: event.clientY };
    try { bar.setPointerCapture(event.pointerId); } catch (_) {}
    longPressTimer = setTimeout(() => {
      const menuPoint = longPressStart;
      longPressTimer = null;
      longPressStart = null;
      suppressPreviewClickUntil = performance.now() + 750;
      suppressNativeContextUntil = performance.now() + 750;
      openDiscussionMenu(menuPoint?.x ?? event.clientX, menuPoint?.y ?? event.clientY);
    }, 480);
  });
  bar.addEventListener("pointermove", (event) => {
    if (!longPressStart) return;
    if (
      Math.abs(event.clientX - longPressStart.x) > 8
      || Math.abs(event.clientY - longPressStart.y) > 8
    ) clearLongPress();
  });
  bar.addEventListener("pointerup", clearLongPress);
  bar.addEventListener("pointercancel", clearLongPress);
  bar.addEventListener("click", (event) => {
    if (performance.now() < suppressPreviewClickUntil) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    // A preview shows the most useful comment, but opening the discussion
    // itself must always start at the top in chronological order. Targeted
    // navigation is reserved for Saved/My comments.
    openComments(post, null, event.currentTarget);
  });
}

function renderPostCommentPreview(slot, result) {
  slot.classList.remove("pending", "failed");
  slot.replaceChildren();
  const available = result?.available !== false;
  if (!available) {
    renderPostCommentsEntry(slot);
    return;
  }
  const total = Math.max(0, Number(result?.total) || 0);
  const post = slot._commentPreviewPost;
  const commenters = result.commenters?.length
    ? result.commenters.slice(0, 3)
    : result.comment ? [{ author: result.comment.author, avatar_url: result.comment.avatar_url }] : [];

  const bar = document.createElement("button");
  bar.className = "post-comments-bar";
  bar.type = "button";
  bar.setAttribute("aria-label", `Открыть ${commentCountText(total)}`);

  const avatars = document.createElement("span");
  avatars.className = "post-comments-bar-avatars";
  for (const commenter of commenters) {
    const avatarWrap = document.createElement("span");
    avatarWrap.className = "post-comments-bar-avatar-wrap";
    const fallback = document.createElement("span");
    fallback.className = "post-comments-bar-avatar post-comments-bar-avatar-fallback";
    fallback.textContent = (commenter.author || "T").slice(0, 2).toUpperCase();
    avatarWrap.append(fallback);
    if (commenter.avatar_url) {
      const avatar = document.createElement("img");
      avatar.className = "post-comments-bar-avatar";
      avatar.src = commenter.avatar_url;
      avatar.alt = "";
      avatar.loading = "lazy";
      avatar.referrerPolicy = "no-referrer";
      avatar.addEventListener("error", () => avatar.remove());
      avatarWrap.append(avatar);
    }
    avatars.append(avatarWrap);
  }

  const count = document.createElement("span");
  count.className = "post-comments-bar-count";
  count.textContent = commentCountText(total);
  const arrow = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  arrow.classList.add("post-comments-bar-arrow");
  arrow.setAttribute("viewBox", "0 0 24 24");
  arrow.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "m9 5 7 7-7 7");
  arrow.append(path);
  bar.append(avatars, count, arrow);
  bindPostCommentPreviewActions(bar, post, result?.comment?.original_url);
  slot.append(bar);
}

function renderPostCommentPreviewLoading(slot) {
  slot.classList.remove("failed", "loading");
  slot.classList.add("pending");
  slot.replaceChildren();

  const bar = document.createElement("div");
  bar.className = "post-comments-bar skeleton-comments-bar";
  bar.setAttribute("aria-hidden", "true");
  const avatars = document.createElement("span");
  avatars.className = "feed-skeleton-comment-avatars";
  avatars.append(
    createSkeletonShape("feed-skeleton-comment-avatar"),
    createSkeletonShape("feed-skeleton-comment-avatar"),
    createSkeletonShape("feed-skeleton-comment-avatar"),
  );
  bar.append(
    avatars,
    createSkeletonShape("feed-skeleton-comment-count"),
    createCommentPreviewArrow(),
  );
  slot.append(bar);
}

function renderPostCommentsEntry(slot) {
  slot.classList.remove("pending", "failed", "loading");
  slot.replaceChildren();
  const post = slot._commentPreviewPost;
  if (!post) return;
  const bar = document.createElement("button");
  bar.className = "post-comments-bar post-comments-entry";
  bar.type = "button";
  bar.setAttribute("aria-label", "Открыть комментарии");
  const label = document.createElement("span");
  label.className = "post-comments-bar-count";
  label.textContent = "Комментарии";
  const arrow = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  arrow.classList.add("post-comments-bar-arrow");
  arrow.setAttribute("viewBox", "0 0 24 24");
  arrow.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "m9 5 7 7-7 7");
  arrow.append(path);
  bar.append(label, arrow);
  bindPostCommentPreviewActions(bar, post);
  slot.append(bar);
}

function refreshRenderedCommentPreviews(postId, result) {
  for (const slot of document.querySelectorAll(`[data-comment-preview-post-id="${postId}"]`)) {
    renderPostCommentPreview(slot, result);
  }
}

function previewFromComments(result) {
  const sourceItems = [...(result.items || [])];
  const items = [...sourceItems].sort((first, second) => {
    const reactionDifference = commentReactionTotal(second) - commentReactionTotal(first);
    if (reactionDifference) return reactionDifference;
    const firstTime = Date.parse(first.published_at || "") || 0;
    const secondTime = Date.parse(second.published_at || "") || 0;
    return (secondTime - firstTime) || (second.id - first.id);
  });
  const commenters = [];
  const seenCommenters = new Set();
  const newestItems = [...sourceItems].sort((first, second) => {
    const firstTime = Date.parse(first.published_at || "") || 0;
    const secondTime = Date.parse(second.published_at || "") || 0;
    return (secondTime - firstTime) || (second.id - first.id);
  });
  for (const item of newestItems) {
    const author = item.author || "Telegram";
    const key = item.avatar_url || normalizedSearchText(author);
    if (seenCommenters.has(key)) continue;
    seenCommenters.add(key);
    commenters.push({ author, avatar_url: item.avatar_url || null });
    if (commenters.length >= 3) break;
  }
  return {
    comment: items[0] || null,
    commenters,
    total: result.total || 0,
    loaded: result.loaded || items.length,
    has_more: Boolean(result.has_more),
    refreshed_at: result.refreshed_at,
  };
}

async function loadPostCommentPreview(slot) {
  const post = slot._commentPreviewPost;
  if (!post) return;
  slot.classList.add("loading");
  try {
    const result = await requestCommentPreview(post.id);
    if (result && slot.isConnected) renderPostCommentPreview(slot, result);
  } catch (_) {
    if (slot.isConnected) renderPostCommentsEntry(slot);
  } finally {
    slot.classList.remove("loading");
    if (!slot.childElementCount) slot.classList.remove("pending");
  }
}

function ensureCommentPreviewObserver() {
  if (commentPreviewObserver || !("IntersectionObserver" in window)) return;
  commentPreviewObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      commentPreviewObserver.unobserve(entry.target);
      loadPostCommentPreview(entry.target);
    }
  }, { rootMargin: TOUCH_OPTIMIZED_LAYOUT ? "460px 0px" : "760px 0px" });
}

function observeCommentPreviews(cards) {
  ensureCommentPreviewObserver();
  for (const card of cards) {
    const slot = card.querySelector(".post-comment-preview-slot");
    if (!slot) continue;
    const cached = cachedCommentPreview(Number(slot.dataset.commentPreviewPostId));
    if (cached) renderPostCommentPreview(slot, cached);
    else if (commentPreviewObserver) {
      if (!slot.classList.contains("pending")) renderPostCommentPreviewLoading(slot);
      commentPreviewObserver.observe(slot);
    } else {
      if (!slot.classList.contains("pending")) renderPostCommentPreviewLoading(slot);
      loadPostCommentPreview(slot);
    }
  }
}

function unobserveCommentPreviews(root) {
  root.querySelectorAll(".post-comment-preview-slot").forEach((slot) => {
    commentPreviewObserver?.unobserve(slot);
  });
}

function scrollToComment(commentId, { pauseAutoLoad = false } = {}) {
  const targetId = String(commentId || "");
  if (!targetId) return;
  const navigationRequest = storedCommentNavigationRequest;
  const navigationIsCurrent = () => navigationRequest === storedCommentNavigationRequest;
  if (commentsState && pauseAutoLoad) commentsState.pauseAutoLoad = true;
  clearTimeout(commentNavigationFinishTimer);
  commentNavigationInProgress = true;
  commentsLoadMoreObserver?.disconnect();
  const finishNavigation = (delay = 0) => {
    if (!navigationIsCurrent()) return;
    clearTimeout(commentNavigationFinishTimer);
    commentNavigationFinishTimer = setTimeout(() => {
      commentNavigationInProgress = false;
      requestAnimationFrame(observeCommentsLoadMore);
    }, delay);
  };
  const findTarget = () => [...commentsList.querySelectorAll(".comment-card")]
    .find((card) => card.dataset.commentId === targetId);
  const revealTarget = () => {
    if (!navigationIsCurrent()) return;
    let target = findTarget();
    if (!target) {
      finishNavigation();
      return;
    }
    document.body.classList.add("comment-reply-jump");
    commentsFloatingScrollbar?.suppressForAutoNavigation();
    const highlight = () => {
      if (!navigationIsCurrent()) return;
      target = findTarget() || target;
      if (!target?.isConnected) {
        finishNavigation();
        return;
      }
      target.classList.remove("reply-target");
      void target.offsetWidth;
      target.classList.add("reply-target");
      setTimeout(() => target.classList.remove("reply-target"), 2600);
      finishNavigation(2600);
    };
    const listRect = commentsList.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const needsScroll = targetRect.top < listRect.top || targetRect.bottom > listRect.bottom;
    if (!needsScroll) {
      requestAnimationFrame(() => requestAnimationFrame(highlight));
      return;
    }

    // Scroll the discussion itself. scrollIntoView() can choose the page behind
    // the overlay on some browsers, which opens the right post but leaves the
    // saved comment outside the visible part of the discussion.
    const centeredTop = commentsList.scrollTop
      + targetRect.top
      - listRect.top
      - Math.max(0, (commentsList.clientHeight - targetRect.height) / 2);
    // Keep navigation one-shot. A long native smooth scroll can continue to
    // reclaim the position after the reader already started moving elsewhere.
    commentsList.scrollTo({ top: Math.max(0, centeredTop), behavior: "auto" });
    requestAnimationFrame(() => requestAnimationFrame(highlight));
  };

  if (!findTarget() && commentsState?.items.some((item) => String(item.id) === targetId)) {
    commentsSearch.value = "";
    renderComments();
    requestAnimationFrame(revealTarget);
    return;
  }
  if (!findTarget() && commentsState?.hasMore) {
    void loadCommentsUntilComment(targetId, { navigationRequest });
    return;
  }
  if (!findTarget()) {
    finishNavigation();
    return;
  }
  revealTarget();
}

async function loadCommentsUntilComment(
  targetId,
  { navigate = true, navigationRequest = null } = {},
) {
  const postId = Number(commentsState?.post?.id);
  if (!postId) return false;
  const navigationIsCurrent = () => (
    navigationRequest === null || navigationRequest === storedCommentNavigationRequest
  );
  clearTimeout(commentNavigationFinishTimer);
  commentNavigationInProgress = true;
  commentsLoadMoreObserver?.disconnect();
  let attempts = 0;
  while (
    commentsState
    && Number(commentsState.post.id) === postId
    && commentsState.hasMore
    && !commentsState.items.some((item) => String(item.id) === String(targetId))
    && navigationIsCurrent()
    && attempts < 500
  ) {
    if (commentsState.loading) {
      await new Promise((resolve) => setTimeout(resolve, 80));
      continue;
    }
    attempts += 1;
    // Do not rebuild the whole discussion after every requested page. Apart
    // from being expensive, those intermediate rebuilds repeatedly reset the
    // reader to the top while an older target is being searched.
    const loaded = await loadComments({ preserve: true, deferRender: true });
    if (!loaded) break;
  }
  if (!navigationIsCurrent()) {
    commentNavigationInProgress = false;
    requestAnimationFrame(observeCommentsLoadMore);
    return false;
  }
  if (
    commentsState
    && Number(commentsState.post.id) === postId
    && commentsState.items.some((item) => String(item.id) === String(targetId))
  ) {
    if (![...commentsList.querySelectorAll(".comment-card")]
      .some((card) => card.dataset.commentId === String(targetId))) {
      renderComments({ preserveScroll: true });
    }
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (navigate) scrollToComment(targetId);
    return true;
  }
  commentNavigationInProgress = false;
  requestAnimationFrame(observeCommentsLoadMore);
  return false;
}

function updateCommentReactionState(commentId, reactions) {
  const comment = commentsState?.items.find((item) => String(item.id) === String(commentId));
  if (comment) comment.reactions = reactions;
}

async function toggleCommentReaction(comment, value, container) {
  const postId = Number(commentsState?.post?.id);
  const parts = reactionParts(value);
  if (!postId || !comment?.id || (!parts.emojiId && !parts.emoji)) return;
  container.classList.add("updating");
  container.querySelectorAll("button.comment-reaction").forEach((button) => {
    button.disabled = true;
  });
  try {
    const result = await api(`/api/posts/${postId}/comments/${comment.id}/reactions`, {
      method: "POST",
      body: JSON.stringify(
        parts.emojiId
          ? { emoji_id: parts.emojiId, remove: parts.chosen }
          : { emoji: parts.emoji, remove: parts.chosen },
      ),
    });
    const reactions = Array.isArray(result?.reactions) ? result.reactions : [];
    comment.reactions = reactions;
    updateCommentReactionState(comment.id, reactions);
    container.replaceChildren();
    renderCommentReactions(container, comment);
    showToast(result.removed ? "Реакция убрана" : "Реакция добавлена");
  } catch (error) {
    showToast(error.message || "Не удалось обновить реакцию");
  } finally {
    container.classList.remove("updating");
    container.querySelectorAll("button.comment-reaction").forEach((button) => {
      button.disabled = false;
    });
  }
}

async function deleteOwnComment(comment) {
  const postId = Number(commentsState?.post?.id);
  const commentId = Number(comment?.id);
  if (!postId || !commentId || !comment?.is_own) return;
  if (!window.confirm("Удалить этот комментарий?")) return;

  try {
    await api(`/api/posts/${postId}/comments/${commentId}`, { method: "DELETE" });
    commentsState.items = commentsState.items.filter((item) => Number(item.id) !== commentId);
    commentsState.total = Math.max(0, Number(commentsState.total || 0) - 1);
    forgetOwnCommentId(postId, commentId);
    removeStoredCommentRecord(`${postId}:${commentId}`, SAVED_COMMENT_STORAGE_KEY);
    renderComments();
    showToast("Комментарий удалён");
  } catch (error) {
    showToast(error.message || "Не удалось удалить комментарий");
  }
}

const CONTEXT_MENU_CLOSE_MS = 220;

function clearClosedMenuStyles(menu, properties) {
  setTimeout(() => {
    if (!menu?.classList.contains("hidden")) return;
    for (const property of properties) menu.style[property] = "";
  }, CONTEXT_MENU_CLOSE_MS);
}

function closeCommentActionMenus() {
  commentContextRequest += 1;
  commentContextComment = null;
  commentProfileUrl = "";
  document.querySelectorAll(".comment-card.context-selected").forEach((card) => {
    card.classList.remove("context-selected");
  });
  for (const menu of [commentContextMenu, commentProfileMenu]) {
    menu.classList.add("hidden");
    clearClosedMenuStyles(menu, ["left", "top", "width"]);
  }
}

function placeCommentFloatingMenu(menu, anchor, point = null) {
  menu.classList.remove("hidden");
  menu.style.visibility = "hidden";
  const box = anchor?.getBoundingClientRect();
  const viewport = visibleViewportBounds();
  const margin = 8;
  const menuBox = menu.getBoundingClientRect();
  const preferredLeft = point?.x ?? box?.left ?? margin;
  const preferredTop = point?.y ?? box?.bottom ?? margin;
  const left = Math.min(
    viewport.right - menuBox.width - margin,
    Math.max(viewport.left + margin, preferredLeft),
  );
  const fitsBelow = preferredTop + menuBox.height + margin <= viewport.bottom;
  const top = fitsBelow
    ? preferredTop + (point ? 2 : 6)
    : Math.max(viewport.top + margin, (box?.top ?? preferredTop) - menuBox.height - 6);
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.style.visibility = "";
}

function createCommentContextAction(title, hint, callback, { danger = false, disabled = false } = {}) {
  const button = document.createElement("button");
  button.className = "comment-context-action menu-card-action";
  button.classList.toggle("danger", danger);
  button.disabled = disabled;
  button.type = "button";
  button.setAttribute("role", "menuitem");
  const icon = document.createElement("span");
  icon.className = "menu-card-icon";
  icon.setAttribute("aria-hidden", "true");
  const iconPath = /удал/i.test(title)
    ? '<path d="M4 7h16M9 7V4h6v3M7 7l1 14h8l1-14M10 11v6M14 11v6"/>'
    : /ответ/i.test(title)
      ? '<path d="m10 7-6 5 6 5v-3c5.2 0 8 1.5 10 5-.4-6.3-3.5-10-10-10V7Z"/>'
      : /сохран|избран/i.test(title)
        ? '<path d="M6 3.5h12v17l-6-3.8-6 3.8v-17Z"/>'
        : /редакт/i.test(title)
          ? '<path d="m4 16.5-.7 4.2 4.2-.7L19 8.5 15.5 5 4 16.5ZM13.8 6.7l3.5 3.5"/>'
          : /профил/i.test(title)
            ? '<circle cx="12" cy="8" r="4"/><path d="M4.5 21a7.5 7.5 0 0 1 15 0"/>'
            : /ссыл/i.test(title)
              ? '<path d="M10 13a5 5 0 0 0 7.1 0l2-2A5 5 0 0 0 12 3.9l-1.2 1.2M14 11a5 5 0 0 0-7.1 0l-2 2A5 5 0 0 0 12 20.1l1.2-1.2"/>'
              : '<rect x="4" y="4" width="12" height="12" rx="2"/><path d="M8 8h12v12H8"/>';
  icon.innerHTML = `<svg viewBox="0 0 24 24">${iconPath}</svg>`;
  const copy = document.createElement("span");
  copy.className = "menu-card-copy";
  const heading = document.createElement("strong");
  heading.textContent = title;
  const description = document.createElement("small");
  description.textContent = hint;
  copy.append(heading, description);
  button.append(icon, copy);
  button.addEventListener("click", () => {
    closeCommentActionMenus();
    callback();
  });
  return button;
}

async function copyCommentText(comment) {
  const text = String(comment?.text || "").trim();
  if (!text) {
    showToast("В комментарии нет текста");
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    showToast("Текст комментария скопирован");
  } catch {
    const helper = document.createElement("textarea");
    helper.value = text;
    helper.readOnly = true;
    helper.style.cssText = "position:fixed;opacity:0;pointer-events:none";
    document.body.append(helper);
    helper.select();
    document.execCommand("copy");
    helper.remove();
    showToast("Текст комментария скопирован");
  }
}

async function copyCommentLink(comment) {
  const url = String(comment?.original_url || "").trim();
  if (!url) {
    showToast("Ссылка на комментарий недоступна");
    return;
  }
  try {
    await copyText(url);
    showToast("Ссылка на комментарий скопирована");
  } catch (_) {
    showToast("Не удалось скопировать ссылку");
  }
}

function fillCommentContextMenu(comment, isOwn) {
  const saved = isSavedComment(commentsState?.post, comment);
  const commonActions = [
    createCommentContextAction("Ответить", "Написать ответ на это сообщение", () => setCommentComposerReply(comment)),
    createCommentContextAction("Копировать текст", "Скопировать текст сообщения", () => copyCommentText(comment)),
    createCommentContextAction(
      saved ? "Убрать из сохранённых" : "Сохранить комментарий",
      saved ? "Удалить из списка сохранённых комментариев" : "Добавить в «Прочее»",
      () => toggleSavedComment(comment),
    ),
  ];
  const personalActions = isOwn
    ? [
      createCommentContextAction("Редактировать сообщение", "Изменить текст в Telegram", () => editOwnComment(comment)),
      createCommentContextAction("Удалить сообщение", "Удалить у всех", () => deleteOwnComment(comment), { danger: true }),
    ]
    : [
      createCommentContextAction(
        "Скопировать ссылку",
        "Скопировать ссылку на комментарий",
        () => copyCommentLink(comment),
      ),
    ];
  commentContextMenu.replaceChildren(...commonActions, ...personalActions);
}

function openCommentContextMenu(comment, anchor, point = null) {
  const postId = Number(commentsState?.post?.id);
  if (!postId || !comment?.id) return;
  if (!commentContextMenu.classList.contains("hidden") && Number(commentContextComment?.id) === Number(comment.id)) {
    closeCommentActionMenus();
    return;
  }
  closeCommentActionMenus();
  const requestId = ++commentContextRequest;
  const isOwn = Boolean(comment.is_own || ownCommentIdsForPost(postId).has(Number(comment.id)));
  comment.is_own = isOwn;
  commentContextComment = comment;
  anchor?.closest?.(".comment-card")?.classList.add("context-selected");
  fillCommentContextMenu(comment, isOwn);
  placeCommentFloatingMenu(commentContextMenu, anchor, point);

  if (isOwn) return;
  api(`/api/posts/${postId}/comments/${comment.id}/actions`)
    .then((result) => {
      if (
        requestId !== commentContextRequest
        || commentContextMenu.classList.contains("hidden")
        || !commentsState
        || Number(commentsState.post.id) !== postId
      ) return;
      const verifiedOwn = Boolean(result?.is_own);
      comment.is_own = verifiedOwn;
      if (verifiedOwn) {
        rememberOwnCommentIds(postId, [comment.id]);
        rememberOwnCommentHistory(commentsState.post, comment);
      }
      fillCommentContextMenu(comment, verifiedOwn);
      placeCommentFloatingMenu(commentContextMenu, anchor, point);
    })
    .catch(() => {
      // The immediately shown reply actions are still useful without a session.
    });
}

function openCommentProfileMenu(comment, anchor) {
  if (!comment) return;
  const profileKey = comment.author_url || `unavailable:${comment.id || comment.author || "profile"}`;
  if (!commentProfileMenu.classList.contains("hidden") && commentProfileUrl === profileKey) {
    closeCommentActionMenus();
    return;
  }
  closeCommentActionMenus();
  commentProfileUrl = profileKey;
  const action = comment.author_url
    ? createCommentContextAction("Перейти на профиль", comment.author || "Открыть в Telegram", () => {
      window.open(comment.author_url, "_blank", "noopener,noreferrer");
    })
    : createCommentContextAction("Профиль недоступен", "Telegram не передал ссылку на этот профиль", () => {}, { disabled: true });
  commentProfileMenu.replaceChildren(action);
  placeCommentFloatingMenu(commentProfileMenu, anchor);
}

function renderCommentComposerReply() {
  const reply = commentComposerReply;
  commentsComposerReply.classList.toggle("hidden", !reply);
  if (!reply) {
    commentsComposerReplyAuthor.textContent = "";
    commentsComposerReplyText.textContent = "";
    return;
  }
  commentsComposerReplyAuthor.textContent = `Ответ: ${reply.author || "Telegram"}`;
  commentsComposerReplyText.textContent = reply.text || "Сообщение";
}

async function setCommentComposerReply(comment) {
  const postId = Number(commentsState?.post?.id);
  if (!postId || !comment?.id) return;
  if (!commentComposerCapabilities?.enabled) await loadCommentComposer();
  if (!commentComposerCapabilities?.enabled) {
    showToast("В этом обсуждении нельзя отправлять сообщения");
    return;
  }
  commentComposerReply = {
    id: Number(comment.id),
    author: comment.author || "Telegram",
    text: String(comment.text || "").trim() || comment.media?.[0]?.type || "Сообщение",
  };
  renderCommentComposerReply();
  commentsComposerText.focus();
}

async function editOwnComment(comment) {
  const postId = Number(commentsState?.post?.id);
  if (!postId || !comment?.id || !comment.is_own) return;
  const currentText = String(comment.text || "");
  const nextText = window.prompt("Изменить сообщение", currentText);
  if (nextText === null) return;
  const text = nextText.trim();
  if (!text) {
    showToast("Комментарий не может быть пустым");
    return;
  }
  if (text === currentText.trim()) return;
  try {
    await api(`/api/posts/${postId}/comments/${comment.id}`, {
      method: "PATCH",
      body: JSON.stringify({ text }),
    });
    comment.text = text;
    comment.text_html = "";
    comment.edited = true;
    renderComments();
    showToast("Комментарий изменён");
  } catch (error) {
    showToast(error.message || "Не удалось изменить комментарий");
  }
}

function bindCommentContextGestures(card, comment) {
  let longPressStart = null;
  const cancelLongPress = () => {
    if (commentLongPressTimer) clearTimeout(commentLongPressTimer);
    commentLongPressTimer = null;
    longPressStart = null;
  };
  const isInteractiveTarget = (target) => target instanceof Element && Boolean(target.closest(
    "button, a, input, textarea, video, .comment-reply, .comment-media, .post-media",
  ));
  card.addEventListener("pointerdown", (event) => {
    if (performance.now() < suppressCommentInteractionUntil) return;
    if (event.button !== 0 || isInteractiveTarget(event.target)) return;
    const startX = event.clientX;
    const startY = event.clientY;
    cancelLongPress();
    longPressStart = { x: startX, y: startY };
    commentLongPressTimer = setTimeout(() => {
      commentLongPressTimer = null;
      suppressCommentContextClickUntil = performance.now() + 350;
      if (navigator.vibrate) navigator.vibrate(10);
      openCommentContextMenu(comment, card, { x: startX, y: startY });
    }, 460);
  });
  card.addEventListener("pointermove", (event) => {
    if (!longPressStart) return;
    if (
      Math.abs(event.clientX - longPressStart.x) > 8
      || Math.abs(event.clientY - longPressStart.y) > 8
    ) cancelLongPress();
  });
  card.addEventListener("pointerup", cancelLongPress);
  card.addEventListener("pointercancel", cancelLongPress);
  card.addEventListener("click", (event) => {
    if (
      performance.now() < suppressCommentContextClickUntil
      || performance.now() < suppressCommentInteractionUntil
    ) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.defaultPrevented || isInteractiveTarget(event.target)) return;
    const selection = window.getSelection?.()?.toString().trim();
    if (selection) return;
    event.stopPropagation();
    openCommentContextMenu(comment, card, { x: event.clientX, y: event.clientY });
  });
  card.addEventListener("contextmenu", (event) => {
    if (performance.now() < suppressCommentInteractionUntil) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const avatar = event.target.closest(".comment-avatar-link");
    if (avatar) {
      event.preventDefault();
      event.stopPropagation();
      cancelLongPress();
      openCommentProfileMenu(comment, avatar);
      return;
    }
    if (isInteractiveTarget(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    cancelLongPress();
    openCommentContextMenu(comment, card, { x: event.clientX, y: event.clientY });
  }, true);

  const avatar = card.querySelector("button.comment-avatar-link");
  if (!avatar) return;
  let avatarLongPressTimer = null;
  let avatarPointerId = null;
  let avatarStart = null;
  const cancelAvatarLongPress = () => {
    if (avatarLongPressTimer) clearTimeout(avatarLongPressTimer);
    avatarLongPressTimer = null;
    avatarPointerId = null;
    avatarStart = null;
  };
  avatar.addEventListener("pointerdown", (event) => {
    if (event.pointerType !== "touch" || event.button !== 0) return;
    cancelAvatarLongPress();
    avatarPointerId = event.pointerId;
    avatarStart = { x: event.clientX, y: event.clientY };
    avatarLongPressTimer = setTimeout(() => {
      avatarLongPressTimer = null;
      suppressCommentAvatarClickUntil = performance.now() + 500;
      navigator.vibrate?.(8);
      openCommentProfileMenu(comment, avatar);
    }, 430);
  });
  avatar.addEventListener("pointermove", (event) => {
    if (event.pointerId !== avatarPointerId || !avatarStart) return;
    if (Math.hypot(event.clientX - avatarStart.x, event.clientY - avatarStart.y) > 10) cancelAvatarLongPress();
  });
  for (const eventName of ["pointerup", "pointercancel", "lostpointercapture"]) {
    avatar.addEventListener(eventName, (event) => {
      if (event.pointerId === avatarPointerId) cancelAvatarLongPress();
    });
  }
}

function renderCommentReactions(container, comment, { interactive = true } = {}) {
  for (const value of comment.reactions || []) {
    const parts = reactionParts(value);
    const canReact = Boolean(interactive && comment?.id && (parts.emojiId || parts.emoji));
    const reaction = document.createElement(canReact ? "button" : "span");
    reaction.className = "comment-reaction";
    reaction.classList.toggle("chosen", parts.chosen);
    if (canReact) {
      reaction.type = "button";
      reaction.setAttribute("aria-pressed", String(parts.chosen));
      reaction.setAttribute(
        "aria-label",
        `${parts.chosen ? "Убрать" : "Поставить"} реакцию ${parts.emoji || "кастомную"}`,
      );
      reaction.addEventListener("click", () => toggleCommentReaction(comment, value, container));
    }
    fillReaction(reaction, value, "comment");
    container.append(reaction);
  }
}

function renderComment(comment, { bindGestures = true, reactionsInteractive = true, post = null } = {}) {
  const card = document.createElement("article");
  card.className = "comment-card";
  card.dataset.commentId = String(comment.id);
  const commentMedia = comment.media || [];
  const isAnimationComment = commentMedia.some((item) => item.type === "animation");
  const isPhotoComment = commentMedia.length > 0 && commentMedia.every((item) => item.type === "photo");
  const isPhotoWithoutCaption = isPhotoComment && !String(comment.text || "").trim();
  const isVideoComment = commentMedia.length > 0 && commentMedia.every((item) => item.type === "video");
  const isVideoWithoutCaption = isVideoComment && !String(comment.text || "").trim();
  const isRoundVideoComment = commentMedia.length > 0 && commentMedia.every((item) => item.type === "round_video");
  const isAudioComment = commentMedia.length > 0 && commentMedia.every((item) => item.type === "audio");
  const isVoiceComment = commentMedia.length > 0 && commentMedia.every((item) => item.type === "voice");
  const isVoiceWithoutCaption = isVoiceComment && !String(comment.text || "").trim();
  const isStickerComment = commentMedia.length > 0 && commentMedia.every((item) => item.type === "sticker");
  const hasReplyContext = Boolean(comment.reply && (comment.reply.author || comment.reply.text));
  const isPlainStickerComment = isStickerComment
    && !String(comment.text || "").trim()
    && !hasReplyContext;
  const isCompactTextComment = commentMedia.length === 0 && !comment.reactions?.length;
  const authorColors = ["#ff9f43", "#f1b477", "#e58b4e", "#ffc078", "#d97b3f", "#e8a15f"];
  const telegramAuthorColor = String(comment.accent_color || "").trim();
  card.style.setProperty(
    "--comment-author-color",
    /^#[0-9a-f]{6}$/i.test(telegramAuthorColor)
      ? telegramAuthorColor
      : authorColors[Math.abs(Number(comment.id) || 0) % authorColors.length],
  );

  const avatarLink = document.createElement("button");
  avatarLink.className = "comment-avatar-link";
  avatarLink.type = "button";
  avatarLink.title = `Открыть профиль ${comment.author || "Telegram"}`;
  avatarLink.setAttribute("aria-label", `Открыть профиль ${comment.author || "Telegram"}`);
  avatarLink.addEventListener("click", (event) => {
    event.stopPropagation();
    if (performance.now() < suppressCommentAvatarClickUntil) {
      event.preventDefault();
      return;
    }
    openCommentProfileMenu(comment, avatarLink);
  });
  if (comment.avatar_url) {
    const avatar = document.createElement("img");
    avatar.className = "comment-avatar";
    avatar.src = comment.avatar_url;
    avatar.alt = "";
    avatar.loading = "lazy";
    avatar.referrerPolicy = "no-referrer";
    avatar.addEventListener("error", () => {
      avatar.remove();
      if (avatarLink.querySelector(".comment-avatar-fallback")) return;
      const fallback = document.createElement("span");
      fallback.className = "comment-avatar comment-avatar-fallback";
      fallback.textContent = (comment.author || "T").slice(0, 2).toUpperCase();
      avatarLink.append(fallback);
    }, { once: true });
    avatarLink.append(avatar);
  } else {
    const fallback = document.createElement("span");
    fallback.className = "comment-avatar comment-avatar-fallback";
    fallback.textContent = (comment.author || "T").slice(0, 2).toUpperCase();
    avatarLink.append(fallback);
  }

  const bubble = document.createElement("div");
  bubble.className = "comment-bubble";
  const header = document.createElement("header");
  header.className = "comment-bubble-header";
  const author = document.createElement("strong");
  author.className = "comment-author";
  renderTelegramIdentityName(
    author,
    comment.author || "Telegram",
    comment,
    commentsSearch.value,
  );
  header.append(author);
  bubble.append(header);

  if (hasReplyContext) {
    const reply = document.createElement("div");
    reply.className = "comment-reply";
    applyTelegramReplyAppearance(reply, comment.reply);
    if (comment.reply.comment_id) {
      reply.classList.add("clickable");
      reply.tabIndex = 0;
      reply.setAttribute("role", "button");
      reply.setAttribute("aria-label", "Перейти к исходному комментарию");
      reply.title = "Перейти к исходному комментарию";
      reply.addEventListener("click", () => scrollToComment(comment.reply.comment_id));
      reply.addEventListener("keydown", (event) => {
        if (!["Enter", " "].includes(event.key)) return;
        event.preventDefault();
        scrollToComment(comment.reply.comment_id);
      });
    }
    const replyAuthor = document.createElement("strong");
    renderTelegramIdentityName(
      replyAuthor,
      comment.reply.author || "Ответ",
      comment.reply,
    );
    reply.append(replyAuthor);
    if (comment.reply.text) {
      const replyText = document.createElement("span");
      replyText.textContent = comment.reply.text;
      reply.append(replyText);
    }
    highlightSearchMatches(reply, commentsSearch.value);
    bubble.append(reply);
  }

  const text = document.createElement("div");
  text.className = "comment-text post-text";
  renderFormattedText(text, comment.text_html, comment.text, commentsSearch.value);
  if (!isPhotoComment && !isAudioComment && !isVoiceComment) bubble.append(text);

  let stickerTimeBadge = null;
  if (comment.media?.length) {
    if (comment.media.some((item) => item.type === "sticker")) {
      bubble.classList.add("sticker-comment");
    }
    const media = document.createElement("div");
    media.className = "comment-media post-media";
    renderMedia(media, comment.media, post);
    if (isPhotoComment) {
      bubble.classList.add("photo-comment");
      bubble.classList.toggle("photo-without-caption", isPhotoWithoutCaption);
      if (commentMedia.length === 1) {
        const photoImage = media.querySelector("img");
        const fitPhotoBubble = () => {
          if (!photoImage?.naturalWidth || !photoImage.naturalHeight) return;
          const aspectRatio = photoImage.naturalWidth / photoImage.naturalHeight;
          const displayWidth = Math.min(500, 430 * aspectRatio);
          bubble.style.setProperty("--photo-display-width", `${displayWidth}px`);
        };
        photoImage?.addEventListener("load", fitPhotoBubble, { once: true });
        if (photoImage?.complete) fitPhotoBubble();
      }
      if (isPhotoWithoutCaption) {
        const photoTime = document.createElement("span");
        photoTime.className = "comment-photo-time";
        photoTime.textContent = `${formatCommentDate(comment.published_at)}${comment.edited ? " · изм." : ""}`;
        media.append(photoTime);
      }
    }
    if (isStickerComment) {
      bubble.classList.toggle("plain-sticker-comment", isPlainStickerComment);
      bubble.classList.toggle("reply-sticker-comment", hasReplyContext);
      const stickerFormat = document.createElement("span");
      stickerFormat.className = "comment-sticker-format";
      stickerFormat.textContent = "STICKER";
      stickerTimeBadge = document.createElement("span");
      stickerTimeBadge.className = "comment-sticker-time";
      stickerTimeBadge.textContent = `${formatCommentDate(comment.published_at)}${comment.edited ? " · изм." : ""}`;
      media.append(stickerFormat);
    }
    if (isAnimationComment) {
      bubble.classList.add("animation-comment");
      const gifFormat = document.createElement("span");
      gifFormat.className = "comment-gif-format";
      gifFormat.textContent = "GIF";
      const gifTime = document.createElement("span");
      gifTime.className = "comment-gif-time";
      gifTime.textContent = `${formatCommentDate(comment.published_at)}${comment.edited ? " · изм." : ""}`;
      media.append(gifFormat, gifTime);
    }
    if (isVideoComment) {
      bubble.classList.add("video-comment");
      bubble.classList.toggle("video-without-caption", isVideoWithoutCaption);
      if (isVideoWithoutCaption) {
        const videoTime = document.createElement("span");
        videoTime.className = "comment-video-time";
        videoTime.textContent = `${formatCommentDate(comment.published_at)}${comment.edited ? " · изм." : ""}`;
        media.append(videoTime);
      }
    }
    if (isRoundVideoComment) {
      bubble.classList.add("round-video-comment");
      const roundVideoTime = document.createElement("span");
      roundVideoTime.className = "comment-round-video-time";
      roundVideoTime.textContent = `${formatCommentDate(comment.published_at)}${comment.edited ? " · изм." : ""}`;
      media.append(roundVideoTime);
    }
    if (isAudioComment) bubble.classList.add("audio-comment");
    if (isVoiceComment) {
      bubble.classList.add("voice-comment");
      bubble.classList.toggle("voice-without-caption", isVoiceWithoutCaption);
    }
    bubble.append(media);
    if (stickerTimeBadge) bubble.append(stickerTimeBadge);
  }

  if (isVoiceComment) bubble.append(text);

  const footer = document.createElement("footer");
  footer.className = "comment-footer";
  if (comment.reactions?.length) {
    const reactions = document.createElement("div");
    reactions.className = "comment-reactions";
    renderCommentReactions(reactions, comment, { interactive: reactionsInteractive });
    footer.append(reactions);
  }
  const date = document.createElement("span");
  date.className = "comment-date";
  date.textContent = `${formatCommentDate(comment.published_at)}${comment.edited ? " · изм." : ""}`;
  if (isPhotoComment) {
    if (!isPhotoWithoutCaption) {
      const caption = document.createElement("div");
      caption.className = "comment-photo-caption";
      caption.append(text);
      if (!comment.edited) caption.append(date);
      bubble.append(caption);
      if (comment.edited) footer.append(date);
      if (comment.edited || comment.reactions?.length) bubble.append(footer);
    } else if (comment.reactions?.length) {
      footer.classList.add("comment-photo-footer");
    }
    if (isPhotoWithoutCaption && comment.reactions?.length) {
      const column = document.createElement("div");
      column.className = "comment-photo-column";
      column.append(bubble, footer);
      card.classList.add("photo-comment-card");
      card.append(avatarLink, column);
    } else {
      card.append(avatarLink, bubble);
    }
  } else if (isVideoComment && isVideoWithoutCaption) {
    if (comment.reactions?.length) {
      footer.append(date);
      footer.classList.add("comment-video-footer");
      const column = document.createElement("div");
      column.className = "comment-video-column";
      column.append(bubble, footer);
      card.classList.add("video-comment-card");
      card.append(avatarLink, column);
    } else {
      card.append(avatarLink, bubble);
    }
  } else if (isAnimationComment) {
    footer.append(date);
    const column = document.createElement("div");
    column.className = "comment-gif-column";
    column.append(bubble);
    if (comment.reactions?.length) {
      footer.classList.add("comment-gif-footer");
      column.append(footer);
    }
    card.classList.add("animation-comment-card");
    card.append(avatarLink, column);
  } else if (isRoundVideoComment) {
    const column = document.createElement("div");
    column.className = "comment-round-video-column";
    column.append(bubble);
    if (comment.reactions?.length) {
      footer.classList.add("comment-round-video-footer");
      column.append(footer);
    }
    card.classList.add("round-video-comment-card");
    card.append(avatarLink, column);
  } else if (isStickerComment) {
    const column = document.createElement("div");
    column.className = "comment-sticker-column";
    column.append(bubble);
    if (comment.reactions?.length) {
      footer.classList.add("comment-sticker-footer");
      column.append(footer);
    }
    card.classList.add("sticker-comment-card");
    card.append(avatarLink, column);
  } else if (isCompactTextComment) {
    footer.append(date);
    const textMetaRow = document.createElement("div");
    textMetaRow.className = "comment-text-meta-row";
    textMetaRow.append(text, footer);
    bubble.classList.add("compact-text-comment");
    bubble.append(textMetaRow);
    card.append(avatarLink, bubble);
  } else if (isAudioComment) {
    footer.append(date);
    const textMetaRow = document.createElement("div");
    textMetaRow.className = "comment-text-meta-row audio-comment-meta-row";
    textMetaRow.append(text, footer);
    bubble.append(textMetaRow);
    card.append(avatarLink, bubble);
  } else if (isVoiceComment && comment.reactions?.length) {
    const dateFooter = document.createElement("footer");
    dateFooter.className = "comment-footer comment-voice-time-footer";
    dateFooter.append(date);
    bubble.append(dateFooter);
    footer.classList.add("comment-voice-footer");
    const column = document.createElement("div");
    column.className = "comment-voice-column";
    column.append(bubble, footer);
    card.classList.add("voice-comment-card");
    card.append(avatarLink, column);
  } else {
    footer.append(date);
    bubble.append(footer);
    card.append(avatarLink, bubble);
  }
  if (bindGestures) bindCommentContextGestures(card, comment);
  return card;
}

function normalizedSearchText(value) {
  return String(value || "").normalize("NFKC").toLocaleLowerCase("ru-RU");
}

function commentMatchesSearch(comment, query) {
  if (!query) return true;
  const searchable = [
    comment.author,
    comment.text,
    comment.reply?.author,
    comment.reply?.text,
    ...(comment.reactions || []).map((reaction) => {
      const parts = reactionParts(reaction);
      return `${parts.emoji} ${parts.count}`;
    }),
  ].join("\n");
  return normalizedSearchText(searchable).includes(query);
}

function reactionCount(value) {
  const normalized = reactionParts(value).count.replace(/\s/g, "").replace(",", ".");
  const match = normalized.match(/(\d+(?:\.\d+)?)([kmbкм])?$/i);
  if (!match) return normalized ? 1 : 0;
  const multiplier = {
    k: 1_000,
    "к": 1_000,
    m: 1_000_000,
    "м": 1_000_000,
    b: 1_000_000_000,
  }[match[2]?.toLocaleLowerCase("ru-RU")] || 1;
  return Number(match[1]) * multiplier;
}

function commentReactionTotal(comment) {
  return (comment.reactions || []).reduce((total, reaction) => total + reactionCount(reaction), 0);
}

function compareCommentsForSort(first, second, sortMode) {
  const firstTime = Date.parse(first.published_at || "") || 0;
  const secondTime = Date.parse(second.published_at || "") || 0;
  if (sortMode === "popular") {
    const reactionDifference = commentReactionTotal(second) - commentReactionTotal(first);
    if (reactionDifference) return reactionDifference;
    return (secondTime - firstTime) || (Number(second.id) - Number(first.id));
  }
  const direction = sortMode === "oldest" ? 1 : -1;
  return direction * (
    (firstTime - secondTime)
    || (Number(first.id) - Number(second.id))
  );
}

function createCommentLoadingSkeleton(index = 0) {
  const card = document.createElement("article");
  card.className = "comment-loading-skeleton";
  card.setAttribute("aria-hidden", "true");

  const body = document.createElement("div");
  body.className = "comment-loading-skeleton-body";
  const bubble = document.createElement("div");
  bubble.className = "comment-loading-skeleton-bubble";
  bubble.append(
    createSkeletonShape("comment-loading-skeleton-author"),
    createSkeletonShape("comment-loading-skeleton-line comment-loading-skeleton-line-long"),
    createSkeletonShape(index % 3 === 1
      ? "comment-loading-skeleton-line comment-loading-skeleton-line-short"
      : "comment-loading-skeleton-line comment-loading-skeleton-line-medium"),
    createSkeletonShape("comment-loading-skeleton-time"),
  );
  body.append(bubble);
  if (index % 2 === 0) {
    const reactions = document.createElement("div");
    reactions.className = "comment-loading-skeleton-reactions";
    reactions.append(
      createSkeletonShape("comment-loading-skeleton-emoji"),
      createSkeletonShape("comment-loading-skeleton-reaction-count"),
    );
    body.append(reactions);
  }
  card.append(
    createSkeletonShape("comment-loading-skeleton-avatar"),
    body,
  );
  return card;
}

function renderCommentsLoadingSkeleton(labelText = "Загрузка комментариев") {
  releaseDeferredMedia(commentsList);
  commentsList.replaceChildren(
    ...Array.from({ length: 6 }, (_, index) => createCommentLoadingSkeleton(index)),
  );
  commentsList.scrollTop = 0;
  commentsList.setAttribute("aria-busy", "true");
  commentsList.setAttribute("aria-label", labelText);
}

function setCommentsLoading(isLoading, labelText = "Загрузка комментариев") {
  commentsDialog.classList.toggle("comments-loading", isLoading);
  if (isLoading) {
    renderCommentsLoadingSkeleton(labelText);
    commentsStatus.classList.add("hidden");
  } else {
    commentsList.removeAttribute("aria-busy");
    commentsList.removeAttribute("aria-label");
  }
}

function setStoredCommentNavigationLoading(isLoading) {
  commentsDialog.classList.toggle("comments-navigating", isLoading);
  if (isLoading) {
    const loading = document.createElement("div");
    loading.className = "comments-loading-state comments-navigation-loading-state";
    const label = document.createElement("span");
    label.textContent = "Переходим к комментарию";
    loading.append(createLoadingSquares("comments-loading-squares"), label);
    commentsStatus.replaceChildren(loading);
    commentsStatus.classList.remove("hidden");
  } else {
    commentsStatus.classList.add("hidden");
  }
}

function observeCommentsLoadMore() {
  commentsLoadMoreObserver?.disconnect();
  if (commentNavigationInProgress) return;
  if (commentsState?.pauseAutoLoad) return;
  const hasLocalMore = Boolean(commentsState?.hasUnrendered);
  if (!hasLocalMore && (!commentsState?.hasMore || !commentsState.cursor)) return;
  const sentinel = commentsList.querySelector(".comments-page-sentinel");
  if (!sentinel) return;
  if (!("IntersectionObserver" in window)) return;
  commentsLoadMoreObserver = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    if (!commentsState || commentsState.loading) return;
    commentsLoadMoreObserver?.disconnect();
    if (commentsState.hasUnrendered) {
      revealNextCommentBatch();
      return;
    }
    if (!commentsState.hasMore || !commentsState.cursor) return;
    void loadComments({ preserve: true });
  }, { root: commentsList, rootMargin: "500px 0px" });
  commentsLoadMoreObserver.observe(sentinel);
}

function maybeLoadMoreComments() {
  if (commentNavigationInProgress || commentsState?.pauseAutoLoad) return;
  const hasLocalMore = Boolean(commentsState?.hasUnrendered);
  if (!hasLocalMore && (!commentsState?.hasMore || !commentsState.cursor)) return;
  if (commentsState?.loading) return;
  const remaining = commentsList.scrollHeight - commentsList.scrollTop - commentsList.clientHeight;
  if (remaining > 650) return;
  commentsLoadMoreObserver?.disconnect();
  if (hasLocalMore) {
    revealNextCommentBatch();
    return;
  }
  void loadComments({ preserve: true });
}

function useBatchedCommentRendering() {
  return document.documentElement.classList.contains("touch-device")
    || window.matchMedia("(max-width: 620px), (pointer: coarse)").matches;
}

function initialCommentRenderLimit() {
  return useBatchedCommentRendering() ? MOBILE_COMMENTS_RENDER_BATCH : Number.POSITIVE_INFINITY;
}

function commentsForCurrentView() {
  if (!commentsState) return [];
  const query = normalizedSearchText(commentsSearch.value).trim();
  const sortMode = commentsSort.dataset.sort || "oldest";
  return [...commentsState.items]
    .filter((comment) => commentMatchesSearch(comment, query))
    .sort((first, second) => compareCommentsForSort(first, second, sortMode));
}

function revealNextCommentBatch() {
  if (!commentsState?.hasUnrendered || commentsState.loading) return false;
  const comments = commentsForCurrentView();
  const currentCount = Math.max(0, Number(commentsState.renderedCount || 0));
  const nextCount = Math.min(comments.length, currentCount + MOBILE_COMMENTS_RENDER_BATCH);
  if (nextCount <= currentCount) {
    commentsState.hasUnrendered = false;
    appendCommentsPageSentinel();
    return false;
  }

  const cards = commentsList.querySelectorAll(".comment-card");
  if (cards.length !== currentCount) {
    commentsState.renderLimit = nextCount;
    renderComments({ preserveScroll: true });
    return true;
  }

  commentsLoadMoreObserver?.disconnect();
  commentsList.querySelector(".comments-page-sentinel")?.remove();
  const fragment = document.createDocumentFragment();
  comments.slice(currentCount, nextCount)
    .forEach((comment) => fragment.append(renderComment(comment)));
  commentsList.append(fragment);
  commentsState.renderLimit = nextCount;
  commentsState.renderedCount = nextCount;
  commentsState.hasUnrendered = nextCount < comments.length;
  appendCommentsPageSentinel();
  requestAnimationFrame(() => {
    observeCommentsLoadMore();
    maybeLoadMoreComments();
  });
  return true;
}

function renderComments({ preserveScroll = false } = {}) {
  if (!commentsState) return;
  const sortMode = commentsSort.dataset.sort || "oldest";
  if (sortMode === "popular" && commentsState.popularLoading) {
    setCommentsLoading(true, "Ищем самый популярный комментарий");
    return;
  }
  const previousScrollTop = preserveScroll ? commentsList.scrollTop : 0;
  const listTop = commentsList.getBoundingClientRect().top;
  const visibleAnchor = preserveScroll
    ? [...commentsList.querySelectorAll(".comment-card")].find((card) => {
      const rect = card.getBoundingClientRect();
      return rect.bottom > listTop + 1;
    })
    : null;
  const visibleAnchorId = visibleAnchor?.dataset.commentId || "";
  const visibleAnchorOffset = visibleAnchor
    ? visibleAnchor.getBoundingClientRect().top - listTop
    : 0;
  setCommentsLoading(false);
  const query = normalizedSearchText(commentsSearch.value).trim();
  const comments = commentsForCurrentView();
  const renderLimit = useBatchedCommentRendering()
    ? Math.max(
      MOBILE_COMMENTS_RENDER_BATCH,
      Number(commentsState.renderLimit || MOBILE_COMMENTS_RENDER_BATCH),
    )
    : Number.POSITIVE_INFINITY;
  const renderedComments = comments.slice(0, renderLimit);
  commentsState.renderLimit = renderLimit;
  commentsState.renderedCount = renderedComments.length;
  commentsState.hasUnrendered = renderedComments.length < comments.length;
  releaseDeferredMedia(commentsList);
  commentsList.replaceChildren(...renderedComments.map(renderComment));
  commentsStatus.classList.add("hidden");
  commentsSummary.textContent = query
    ? `Найдено ${comments.length} из ${commentsState.items.length}`
    : commentsState.total
      ? `${commentsState.total} комментариев`
      : "Комментариев нет";
  if (!comments.length) {
    const emptyText = query
      ? "По этим символам ничего не найдено."
      : "У этого поста нет комментариев";
    const emptyNotice = document.createElement("div");
    emptyNotice.className = "comments-empty-notice";
    emptyNotice.classList.toggle("discussion-empty", !query);
    emptyNotice.textContent = emptyText;
    commentsList.append(emptyNotice);
  }

  appendCommentsPageSentinel();
  if (preserveScroll) {
    const restoredAnchor = visibleAnchorId
      ? [...commentsList.querySelectorAll(".comment-card")]
        .find((card) => card.dataset.commentId === visibleAnchorId)
      : null;
    if (restoredAnchor) {
      const nextOffset = restoredAnchor.getBoundingClientRect().top
        - commentsList.getBoundingClientRect().top;
      commentsList.scrollTop += nextOffset - visibleAnchorOffset;
    } else {
      commentsList.scrollTop = previousScrollTop;
    }
  } else {
    commentsList.scrollTop = 0;
  }
  requestAnimationFrame(() => {
    observeCommentsLoadMore();
    maybeLoadMoreComments();
  });
}

function appendCommentsPageSentinel() {
  commentsLoadMoreObserver?.disconnect();
  commentsList.querySelector(".comments-page-sentinel")?.remove();
  const hasRemoteMore = Boolean(commentsState?.hasMore && commentsState.cursor);
  if (!commentsState?.hasUnrendered && !hasRemoteMore) return;
  const sentinel = document.createElement("div");
  sentinel.className = "comments-page-sentinel";
  if (commentsState.loading) sentinel.classList.add("loading");
  sentinel.append(createLoadingSquares("comments-page-loading-squares"));
  commentsList.append(sentinel);
}

function updateLoadedCommentsSummary() {
  if (!commentsState) return;
  commentsSummary.textContent = commentsState.total
    ? `${commentsState.total} комментариев`
    : "Комментариев нет";
}

function renderIncrementalCommentPage(pageItems) {
  if (!commentsState) return false;
  const sortMode = commentsSort.dataset.sort || "oldest";
  const query = normalizedSearchText(commentsSearch.value).trim();
  if (query || sortMode === "popular") return false;

  const previousScrollTop = commentsList.scrollTop;
  const previousScrollHeight = commentsList.scrollHeight;
  commentsLoadMoreObserver?.disconnect();
  commentsList.querySelector(".comments-page-sentinel")?.remove();
  commentsList.querySelector(".comments-empty-notice")?.remove();

  const fragment = document.createDocumentFragment();
  [...pageItems]
    .sort((first, second) => compareCommentsForSort(first, second, sortMode))
    .forEach((comment) => fragment.append(renderComment(comment)));

  if (sortMode === "oldest") {
    const firstCard = commentsList.querySelector(".comment-card");
    commentsList.insertBefore(fragment, firstCard || null);
  } else {
    commentsList.append(fragment);
  }

  appendCommentsPageSentinel();
  commentsStatus.classList.add("hidden");
  updateLoadedCommentsSummary();
  if (sortMode === "oldest") {
    const addedHeight = commentsList.scrollHeight - previousScrollHeight;
    commentsList.scrollTop = Math.max(0, previousScrollTop + addedHeight);
  } else {
    commentsList.scrollTop = previousScrollTop;
  }
  commentsState.renderedCount = commentsList.querySelectorAll(".comment-card").length;
  commentsState.renderLimit = commentsState.renderedCount;
  commentsState.hasUnrendered = false;
  requestAnimationFrame(() => {
    observeCommentsLoadMore();
    maybeLoadMoreComments();
  });
  return true;
}

function reorderRenderedComments() {
  if (!commentsState || normalizedSearchText(commentsSearch.value).trim()) return false;
  const cards = [...commentsList.querySelectorAll(".comment-card")];
  if (cards.length !== commentsState.items.length) return false;
  const cardsById = new Map(cards.map((card) => [card.dataset.commentId, card]));
  if (commentsState.items.some((comment) => !cardsById.has(String(comment.id)))) return false;

  commentsLoadMoreObserver?.disconnect();
  const sortMode = commentsSort.dataset.sort || "oldest";
  const fragment = document.createDocumentFragment();
  [...commentsState.items]
    .sort((first, second) => compareCommentsForSort(first, second, sortMode))
    .forEach((comment) => fragment.append(cardsById.get(String(comment.id))));
  commentsList.replaceChildren(fragment);
  appendCommentsPageSentinel();
  commentsStatus.classList.add("hidden");
  updateLoadedCommentsSummary();
  commentsList.scrollTop = 0;
  requestAnimationFrame(() => {
    observeCommentsLoadMore();
    maybeLoadMoreComments();
  });
  return true;
}

async function loadExactPopularComments() {
  const state = commentsState;
  const postId = Number(state?.post.id);
  if (!state || !postId || state.popularLoading || !state.hasMore) return;

  state.popularLoading = true;
  state.pauseAutoLoad = true;
  commentsLoadMoreObserver?.disconnect();
  commentsList.querySelectorAll("audio, video").forEach((media) => media.pause());
  setCommentsLoading(true, "Ищем самый популярный комментарий");

  try {
    while (
      commentsState === state
      && Number(state.post.id) === postId
      && commentsSort.dataset.sort === "popular"
      && state.hasMore
    ) {
      if (state.loading) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        continue;
      }
      const loaded = await loadComments({ preserve: true, deferRender: true });
      if (!loaded) break;
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  } finally {
    if (commentsState !== state || Number(state.post.id) !== postId) return;
    state.popularLoading = false;
    state.pauseAutoLoad = false;
    renderComments();
    commentsList.scrollTop = 0;
  }
}

async function loadComments({
  force = false,
  preserve = false,
  deferRender = false,
  loadAll = false,
} = {}) {
  if (!commentsState) return;
  const postId = commentsState.post.id;
  const reset = force || !commentsState.items.length;
  if (commentsState.loading || (!reset && !commentsState.hasMore)) return;
  const requestedCursor = reset ? null : commentsState.cursor;
  commentsState.loading = true;
  if (!preserve) {
    setCommentsLoading(true);
  } else {
    commentsList.querySelector(".comments-page-sentinel")?.classList.add("loading");
  }
  let rendered = false;
  try {
    const parameters = new URLSearchParams({ limit: String(COMMENTS_PAGE_SIZE) });
    if (requestedCursor) parameters.set("before", String(requestedCursor));
    if (force) parameters.set("refresh", String(Date.now()));
    if (loadAll) parameters.set("all", "1");
    const result = await api(`/api/posts/${postId}/comments?${parameters}`);
    if (!commentsState || commentsState.post.id !== postId) return;
    const knownOwnCommentIds = ownCommentIdsForPost(postId);
    const pageItems = result.items.map((comment) => ({
      ...comment,
      is_own: Boolean(comment.is_own || knownOwnCommentIds.has(Number(comment.id))),
    }));
    let freshPageItems = pageItems;
    if (reset) {
      commentsState.items = pageItems;
      commentsState.renderLimit = initialCommentRenderLimit();
      commentsState.renderedCount = 0;
      commentsState.hasUnrendered = false;
    } else {
      const existingIds = new Set(commentsState.items.map((comment) => String(comment.id)));
      freshPageItems = pageItems.filter((comment) => !existingIds.has(String(comment.id)));
      commentsState.items.push(...freshPageItems);
    }
    commentsState.items
      .filter((comment) => comment.is_own)
      .forEach((comment) => rememberOwnCommentHistory(commentsState.post, comment));
    commentsState.total = result.total;
    commentsState.cursor = result.next_cursor || null;
    commentsState.hasMore = Boolean(result.has_more && commentsState.cursor);
    if (!reset && !pageItems.length && String(commentsState.cursor || "") === String(requestedCursor || "")) {
      commentsState.hasMore = false;
    }
    if (result.composer) setCommentComposerCapabilities(result.composer);
    const preview = previewFromComments({ ...result, items: commentsState.items });
    storeCommentPreview(postId, preview);
    refreshRenderedCommentPreviews(postId, preview);
    const summary = result.total
      ? `${result.total} комментариев`
      : "Комментариев нет";
    commentsSummary.textContent = summary;
    if (commentsState.buttonLabel && result.total) {
      commentsState.buttonLabel.textContent = `Комментарии ${result.total}`;
    }
    commentsState.loading = false;
    if (!deferRender) {
      const renderedIncrementally = !reset
        && preserve
        && renderIncrementalCommentPage(freshPageItems);
      if (!renderedIncrementally) renderComments({ preserveScroll: !reset });
    }
    rendered = true;
  } catch (error) {
    if (!commentsState || commentsState.post.id !== postId) return;
    if (!preserve) {
      setCommentsLoading(false);
      releaseDeferredMedia(commentsList);
      commentsList.replaceChildren();
      commentsStatus.textContent = error.message;
      commentsStatus.classList.remove("hidden");
    } else {
      showToast(error.message || "Не удалось загрузить следующий комментарий");
    }
  } finally {
    if (commentsState?.post.id === postId) {
      commentsState.loading = false;
      if (!rendered && preserve && !deferRender) renderComments({ preserveScroll: true });
    }
  }
  if (
    rendered
    && reset
    && !deferRender
    && commentsState?.post.id === postId
    && commentsState.hasMore
    && commentsSort.dataset.sort === "popular"
    && !commentsState.popularLoading
  ) {
    const state = commentsState;
    requestAnimationFrame(() => {
      if (commentsState === state && commentsSort.dataset.sort === "popular") {
        void loadExactPopularComments();
      }
    });
  }
  return rendered;
}

async function loadAllComments({ force = false, preserve = false } = {}) {
  const postId = Number(commentsState?.post.id);
  if (!postId) return false;
  let loaded = await loadComments({ force, preserve });
  if (!loaded) return false;
  while (
    commentsState
    && Number(commentsState.post.id) === postId
    && commentsState.hasMore
  ) {
    // Yield between batches so the first comments paint immediately. Media
    // sources remain deferred and are connected only near the viewport.
    await new Promise((resolve) => requestAnimationFrame(resolve));
    loaded = await loadComments({ preserve: true });
    if (!loaded) break;
  }
  return loaded;
}

const CLASSIC_COMMENT_EMOJIS = `😀 😃 😄 😁 😆 😅 😂 🙂 🙃 😉 😊 😇 🥰 😍 🤩 😘 😗 ☺️ 😚 😙 🥲 😋 😛 😜 🤪 😝 🤑 🤗 🤭 🫢 🫣 🤫 🤔 🫡 🤐 🤨 😐 😑 😶 🫥 😶‍🌫️ 😏 😒 🙄 😬 😮‍💨 🤥 😌 😔 😪 🤤 😴 😷 🤒 🤕 🤢 🤮 🤧 🥵 🥶 😵 😵‍💫 🤯 🤠 🥳 🥸 😎 🤓 🧐 😕 🫤 😟 🙁 ☹️ 😮 😯 😲 😳 🥺 🥹 😦 😧 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠 🤬 😈 👿 💀 ☠️ 💩 🤡 👻 👽 🤖 🎃 😺 😸 😹 😻 😼 😽 🙀 😿 😾 👋 🤚 ✋ 🖐️ 🖖 👌 🤌 🤏 ✌️ 🤞 🫰 🤟 🤘 🤙 👈 👉 👆 🖕 👇 ☝️ 👍 👎 ✊ 👊 🤛 🤜 👏 🙌 🫶 👐 🤲 🙏 💪 🫡 ✍️ 💅 ❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❤️‍🔥 ❤️‍🩹 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 ✔️ ✅ ❌ ❗ ❓ ‼️ ⁉️ 💯 🔥 ⭐ ✨ 🎉 🎊 💥 💫 💦 💨 🫂 🧠 👀 👁️ 👄 💋 🎶 🎵 🚀 💎 🍀 ☀️ 🌙 ⚡ 🌈 ☕ 🍺 🍕 🎮 🏆`.split(/\s+/);

function closeCommentComposerMenus() {
  commentsAttachMenu.classList.add("hidden");
  commentsEmojiMenu.classList.add("hidden");
  commentsBackdrop.classList.remove("mobile-attach-menu-open");
  commentsAttachToggle.setAttribute("aria-expanded", "false");
  commentsEmojiToggle.setAttribute("aria-expanded", "false");
}

function resizeCommentComposerText() {
  commentsComposerText.style.height = "auto";
  commentsComposerText.style.height = `${Math.min(110, Math.max(36, commentsComposerText.scrollHeight))}px`;
}

function updateCommentComposerControls() {
  const hasContent = Boolean(commentsComposerText.value.trim() || commentComposerAttachments.length);
  commentsComposerSend.disabled = !hasContent || !commentComposerCapabilities?.enabled;
  resizeCommentComposerText();
}

function renderCommentComposerFiles() {
  commentsComposerFiles.replaceChildren();
  commentsComposerFiles.classList.toggle("hidden", !commentComposerAttachments.length);
  commentComposerAttachments.forEach((attachment, index) => {
    const chip = document.createElement("span");
    chip.className = "comments-composer-file";
    const label = document.createElement("span");
    label.textContent = attachment.name;
    label.title = attachment.name;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Убрать файл ${attachment.name}`);
    remove.addEventListener("click", () => {
      commentComposerAttachments.splice(index, 1);
      renderCommentComposerFiles();
      updateCommentComposerControls();
    });
    chip.append(label, remove);
    commentsComposerFiles.append(chip);
  });
}

function ownCommentIdsForPost(postId) {
  const normalizedPostId = Number(postId);
  if (!ownCommentIdsByPost.has(normalizedPostId)) {
    ownCommentIdsByPost.set(normalizedPostId, new Set());
  }
  return ownCommentIdsByPost.get(normalizedPostId);
}

function persistOwnCommentIds() {
  try {
    const data = {};
    for (const [postId, ids] of ownCommentIdsByPost) {
      if (ids.size) data[String(postId)] = [...ids].slice(-200);
    }
    localStorage.setItem(OWN_COMMENT_STORAGE_KEY, JSON.stringify(data));
  } catch (_) {}
  persistSharedClientStateSoon();
}

function rememberOwnCommentIds(postId, ids) {
  const knownIds = ownCommentIdsForPost(postId);
  for (const id of ids || []) {
    const normalizedId = Number(id);
    if (Number.isInteger(normalizedId) && normalizedId > 0) knownIds.add(normalizedId);
  }
  persistOwnCommentIds();
}

function forgetOwnCommentId(postId, commentId) {
  ownCommentIdsForPost(postId).delete(Number(commentId));
  persistOwnCommentIds();
}

function storedCommentKey(post, comment) {
  return `${Number(post?.id) || 0}:${Number(comment?.id) || 0}`;
}

function createStoredCommentRecord(post, comment) {
  const key = storedCommentKey(post, comment);
  if (!key || key === "0:0") return null;
  return {
    key,
    post: {
      id: Number(post?.id) || 0,
      original_url: post?.original_url || "",
      channel: {
        id: Number(post?.channel?.id) || 0,
        title: post?.channel?.title || "Telegram",
        avatar_url: post?.channel?.avatar_url || "",
      },
    },
    comment: { ...comment },
    saved_at: new Date().toISOString(),
  };
}

function persistStoredCommentRecords(key, records) {
  try {
    localStorage.setItem(key, JSON.stringify(records.slice(0, 300)));
  } catch (_) {}
  if (key === COMMENT_HISTORY_STORAGE_KEY) persistSharedClientStateSoon();
}

function upsertStoredCommentRecord(records, record, storageKey) {
  if (!record) return records;
  const previous = records.find((item) => item.key === record.key);
  const next = [
    { ...record, saved_at: previous?.saved_at || record.saved_at },
    ...records.filter((item) => item.key !== record.key),
  ].slice(0, 300);
  persistStoredCommentRecords(storageKey, next);
  return next;
}

function removeStoredCommentRecord(key, storageKey) {
  const source = storageKey === SAVED_COMMENT_STORAGE_KEY ? savedCommentRecords : commentHistoryRecords;
  const next = source.filter((item) => item.key !== key);
  persistStoredCommentRecords(storageKey, next);
  if (storageKey === SAVED_COMMENT_STORAGE_KEY) savedCommentRecords = next;
  else commentHistoryRecords = next;
}

function rememberOwnCommentHistory(post, comment) {
  if (!comment?.is_own) return;
  const record = createStoredCommentRecord(post, comment);
  commentHistoryRecords = upsertStoredCommentRecord(
    commentHistoryRecords,
    record,
    COMMENT_HISTORY_STORAGE_KEY,
  );
  if (state.activeTab === "comment_history") renderStoredComments("comment_history");
}

function isSavedComment(post, comment) {
  const key = storedCommentKey(post, comment);
  return savedCommentRecords.some((record) => record.key === key);
}

function toggleSavedComment(comment) {
  const post = commentsState?.post;
  const record = createStoredCommentRecord(post, comment);
  if (!record) return;
  const alreadySaved = savedCommentRecords.some((item) => item.key === record.key);
  if (alreadySaved) {
    removeStoredCommentRecord(record.key, SAVED_COMMENT_STORAGE_KEY);
    showToast("Комментарий убран из сохранённых");
  } else {
    savedCommentRecords = upsertStoredCommentRecord(
      savedCommentRecords,
      record,
      SAVED_COMMENT_STORAGE_KEY,
    );
    showToast("Комментарий сохранён");
  }
  if (state.activeTab === "saved_comments") renderStoredComments("saved_comments");
}

function updateFeedTabAppearance() {
  const channelSearchActive = hasScopedFeedSource();
  document.body.classList.toggle("channel-search-active", channelSearchActive);
  const showActiveSelection = !document.body.classList.contains("comments-open") && !channelSearchActive;
  document.querySelectorAll(".tab[data-tab]").forEach((tab) => {
    tab.classList.toggle("active", showActiveSelection && tab.dataset.tab === state.activeTab);
  });
  moreMenuToggle?.classList.toggle(
    "active",
    showActiveSelection && ["channel_favorites", "new", "bookmarks", ...STORED_COMMENT_TABS].includes(state.activeTab),
  );
  moreMenu?.querySelectorAll("[data-more-tab]").forEach((item) => {
    item.classList.toggle("active", showActiveSelection && item.dataset.moreTab === state.activeTab);
  });
  if (!showActiveSelection) {
    document.querySelectorAll(".feed-mode-toggle .tab-segment, .feed-mode-toggle .more-toggle")
      .forEach((button) => button.classList.remove("active"));
  }
  updateFilterButton();
}

function placeMoreMenu() {
  if (!moreMenuToggle || !moreMenu || moreMenu.classList.contains("hidden")) return;
  const viewport = visibleViewportBounds();
  const toggleBox = moreMenuToggle.getBoundingClientRect();
  const margin = 10;
  const gap = 10;
  const width = moreMenu.offsetWidth;
  const height = moreMenu.offsetHeight;
  let left = toggleBox.left;
  if (left + width > viewport.right - margin) left = viewport.right - width - margin;
  left = Math.max(viewport.left + margin, left);
  let top = toggleBox.bottom + gap;
  if (top + height > viewport.bottom - margin) top = toggleBox.top - height - gap;
  top = Math.max(viewport.top + margin, Math.min(viewport.bottom - height - margin, top));
  moreMenu.style.left = `${Math.round(left)}px`;
  moreMenu.style.top = `${Math.round(top)}px`;
}

function closeMoreMenu() {
  if (!moreMenu) return;
  moreMenu.classList.add("hidden");
  moreMenuToggle?.setAttribute("aria-expanded", "false");
}

function toggleMoreMenu() {
  if (!moreMenu) return;
  const opening = moreMenu.classList.contains("hidden");
  if (!opening) {
    closeMoreMenu();
    return;
  }
  closeFilterMenu();
  closeSettingsMenu();
  moreMenu.classList.remove("hidden");
  moreMenuToggle?.setAttribute("aria-expanded", "true");
  placeMoreMenu();
}

function placeSettingsMenu() {
  if (!settingsToggle || !settingsMenu || settingsMenu.classList.contains("hidden")) return;
  const viewport = visibleViewportBounds();
  const toggleBox = settingsToggle.getBoundingClientRect();
  const margin = 10;
  const width = settingsMenu.offsetWidth;
  const height = settingsMenu.offsetHeight;
  const left = Math.min(
    viewport.right - width - margin,
    Math.max(viewport.left + margin, toggleBox.right - width),
  );
  let top = toggleBox.bottom + 10;
  if (top + height > viewport.bottom - margin) {
    top = Math.max(viewport.top + margin, toggleBox.top - height - 10);
  }
  settingsMenu.style.left = `${Math.round(left)}px`;
  settingsMenu.style.top = `${Math.round(top)}px`;
}

function closeSettingsMenu() {
  if (!settingsMenu) return;
  settingsMenu.classList.add("hidden");
  settingsToggle?.setAttribute("aria-expanded", "false");
}

function toggleSettingsMenu() {
  if (!settingsMenu) return;
  const opening = settingsMenu.classList.contains("hidden");
  if (!opening) {
    closeSettingsMenu();
    return;
  }
  closeFilterMenu();
  closeMoreMenu();
  settingsMenu.classList.remove("hidden");
  settingsToggle?.setAttribute("aria-expanded", "true");
  placeSettingsMenu();
}

function syncAppearanceControls() {
  const language = window.feedI18n?.language || "ru";
  const light = document.documentElement.dataset.theme === "light";
  settingsThemeToggle?.classList.toggle("light-theme-active", light);
  const languageLabel = language === "en" ? "Switch to Russian" : "Переключить на английский";
  settingsLanguageToggle?.setAttribute("aria-label", languageLabel);
  settingsLanguageToggle?.setAttribute("title", languageLabel);
  const label = light ? "Включить тёмную тему" : "Включить светлую тему";
  const title = light ? "Тёмная тема" : "Светлая тема";
  settingsThemeToggle?.setAttribute("aria-label", label);
  settingsThemeToggle?.setAttribute("title", title);
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  // Updating browser chrome can resize the visual viewport on phones. Keep
  // its dark colour stable there so the page itself never zooms or jumps.
  themeMeta?.setAttribute("content", TOUCH_OPTIMIZED_LAYOUT ? "#0b0a09" : (light ? "#f7f3ee" : "#0b0a09"));
  window.feedI18n?.apply(settingsMenu);
}

function applyInterfaceTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem(window.feedI18n?.THEME_KEY || "telegram-feed-ui-theme-v1", theme); } catch (_) {}
  window.feedI18n?.syncDesktopTheme?.(theme);
  syncAppearanceControls();
}

function setInterfaceTheme(theme, origin = null) {
  const normalized = theme === "light" ? "light" : "dark";
  if (document.documentElement.dataset.theme === normalized) return;
  const viewport = visibleViewportBounds();
  const rect = settingsThemeToggle?.getBoundingClientRect();
  const originX = Number.isFinite(origin?.x) ? origin.x : (rect ? rect.left + rect.width / 2 : viewport.width / 2);
  const originY = Number.isFinite(origin?.y) ? origin.y : (rect ? rect.top + rect.height / 2 : viewport.height / 2);
  const revealRadius = Math.max(
    Math.hypot(originX, originY),
    Math.hypot(viewport.width - originX, originY),
    Math.hypot(originX, viewport.height - originY),
    Math.hypot(viewport.width - originX, viewport.height - originY),
  );
  const root = document.documentElement;
  root.style.setProperty("--theme-origin-x", `${originX}px`);
  root.style.setProperty("--theme-origin-y", `${originY}px`);
  root.style.setProperty("--theme-reveal-radius", `${Math.ceil(revealRadius + 24)}px`);
  const layoutScrollY = Math.max(0, window.scrollY || 0);
  const requestId = ++themeTransitionRequest;
  let themeScrollLockFrame = null;
  root.classList.add("theme-layout-stable");
  const maintainThemeScroll = () => {
    if (requestId !== themeTransitionRequest) return;
    if (Math.abs(window.scrollY - layoutScrollY) > 1) {
      window.scrollTo({ top: layoutScrollY, behavior: "auto" });
    }
    themeScrollLockFrame = requestAnimationFrame(maintainThemeScroll);
  };
  maintainThemeScroll();
  const releaseThemeLayout = () => {
    if (requestId !== themeTransitionRequest) return;
    if (themeScrollLockFrame !== null) cancelAnimationFrame(themeScrollLockFrame);
    if (Math.abs(window.scrollY - layoutScrollY) > 1) {
      window.scrollTo({ top: layoutScrollY, behavior: "auto" });
    }
    root.classList.remove("theme-circle-transition", "theme-layout-stable");
    syncVisualViewportVariables();
  };

  if (
    typeof document.startViewTransition !== "function"
    || window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    applyInterfaceTheme(normalized);
    requestAnimationFrame(releaseThemeLayout);
    return;
  }

  root.classList.add("theme-circle-transition");
  const transition = document.startViewTransition(() => {
    applyInterfaceTheme(normalized);
    if (Math.abs(window.scrollY - layoutScrollY) > 1) {
      window.scrollTo({ top: layoutScrollY, behavior: "auto" });
    }
  });
  transition.finished
    .catch(() => {})
    .finally(releaseThemeLayout);
}

syncAppearanceControls();

function formatCacheBytes(bytes) {
  const size = Math.max(0, Number(bytes) || 0);
  const english = window.feedI18n?.language === "en";
  if (size < 1024) return `${Math.round(size)} ${english ? "B" : "Б"}`;
  const units = english ? ["KB", "MB", "GB"] : ["КБ", "МБ", "ГБ"];
  let value = size / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[index]}`;
}

function cacheDialogText(russian, english) {
  return window.feedI18n?.language === "en" ? english : russian;
}

function selectedCacheCategories() {
  return [...cacheCategoryList.querySelectorAll("[data-cache-category]:checked")]
    .map((input) => input.dataset.cacheCategory);
}

function updateCacheDialogSelection() {
  const selected = selectedCacheCategories();
  const unknownSize = Boolean(cacheStorageState?.unknown);
  const selectedBytes = selected.reduce(
    (total, category) => total + Number(cacheStorageState?.categories?.[category]?.bytes || 0),
    0,
  );
  cacheDialogConfirm.disabled = !selected.length || (!unknownSize && selectedBytes <= 0);
  cacheDialogConfirm.textContent = unknownSize
    ? cacheDialogText("Удалить выбранное", "Delete selected")
    : selectedBytes > 0
    ? `${cacheDialogText("Удалить", "Delete")} ${formatCacheBytes(selectedBytes)}`
    : cacheDialogText("Удалить", "Delete");
}

function renderCacheDialog(storage) {
  cacheStorageState = storage;
  const labels = window.feedI18n?.language === "en"
    ? {
        videos: "Videos and GIFs",
        music: "Music",
        voice: "Voice messages",
        files: "Other files",
        images: "Images",
        comments: "Comments",
      }
    : {
        videos: "Видео и GIF",
        music: "Музыка",
        voice: "Голосовые",
        files: "Остальные файлы",
        images: "Изображения",
        comments: "Комментарии",
      };
  cacheCategoryList.replaceChildren();
  for (const [category, label] of Object.entries(labels)) {
    const stats = storage.categories?.[category] || { files: 0, bytes: 0 };
    const row = document.createElement("label");
    row.className = "cache-category-row";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.dataset.cacheCategory = category;
    input.checked = Boolean(storage.unknown) || Number(stats.bytes) > 0;
    input.disabled = !storage.unknown && Number(stats.bytes) <= 0;
    const name = document.createElement("strong");
    name.textContent = label;
    const size = document.createElement("span");
    size.textContent = storage.unknown
      ? cacheDialogText("Размер не определён", "Size unavailable")
      : `${formatCacheBytes(stats.bytes)} · ${stats.files}`;
    input.addEventListener("change", updateCacheDialogSelection);
    row.append(input, name, size);
    cacheCategoryList.append(row);
  }
  cacheDialogHint.textContent = storage.unknown
    ? cacheDialogText(
        "Подсчёт не ответил — очистка всё равно доступна.",
        "Size check did not respond — cleanup is still available.",
      )
    : cacheDialogText(
        `Всего: ${formatCacheBytes(storage.bytes)} · файлов: ${storage.files}`,
        `Total: ${formatCacheBytes(storage.bytes)} · files: ${storage.files}`,
      );
  updateCacheDialogSelection();
}

async function loadCacheStorageSnapshot(timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await api(`/api/cache?refresh=${Date.now()}`, {
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function renderUnknownCacheDialog() {
  const categories = Object.fromEntries(
    ["videos", "music", "voice", "files", "images", "comments"]
      .map((category) => [category, { files: 0, bytes: 0 }]),
  );
  renderCacheDialog({ categories, files: 0, bytes: 0, unknown: true });
}

async function openCacheDialog() {
  closeMoreMenu();
  closeSettingsMenu();
  cacheStorageState = null;
  cacheCategoryList.replaceChildren();
  cacheDialogHint.textContent = cacheDialogText("Считаем размер…", "Calculating size…");
  cacheDialogConfirm.disabled = true;
  cacheDialogConfirm.textContent = cacheDialogText("Удалить", "Delete");
  cacheDialogBackdrop.classList.remove("hidden");
  try {
    renderCacheDialog(await loadCacheStorageSnapshot());
  } catch (_) {
    try {
      renderCacheDialog(await loadCacheStorageSnapshot());
    } catch (_) {
      renderUnknownCacheDialog();
    }
  }
}

function closeCacheDialog() {
  cacheDialogBackdrop.classList.add("hidden");
  cacheStorageState = null;
}

async function clearSelectedCache() {
  const categories = selectedCacheCategories();
  if (!categories.length) return;
  cacheDialogConfirm.disabled = true;
  cacheDialogCancel.disabled = true;
  try {
    const result = await api("/api/cache", {
      method: "DELETE",
      body: JSON.stringify({ categories }),
    });
    if (categories.includes("comments")) commentPreviewCache.clear();
    closeCacheDialog();
    const failed = Number(result.failed_files || 0);
    showToast(failed
      ? cacheDialogText(
          `Удалено ${formatCacheBytes(result.removed_bytes)}, занято файлов: ${failed}`,
          `Removed ${formatCacheBytes(result.removed_bytes)}; files in use: ${failed}`,
        )
      : cacheDialogText(
          `Удалено ${formatCacheBytes(result.removed_bytes)} кэша`,
          `Removed ${formatCacheBytes(result.removed_bytes)} of cache`,
        ));
  } catch (error) {
    cacheDialogHint.textContent = error.message;
    updateCacheDialogSelection();
  } finally {
    cacheDialogCancel.disabled = false;
  }
}

function describeStoredCommentMedia(comment) {
  const types = [...new Set((comment?.media || []).map((item) => item?.type).filter(Boolean))];
  if (!types.length) return "";
  const labels = {
    photo: "Фото",
    video: "Видео",
    animation: "GIF",
    sticker: "Стикер",
    voice: "Голосовое",
    audio: "Аудиозапись",
    document: "Файл",
  };
  return types.map((type) => labels[type] || "Вложение").join(" · ");
}

function openStoredComment(record, { reply = false, sourceElement = null } = {}) {
  if (!record?.post?.id || !record?.comment?.id) return;
  const liveChannel = state.channels.find(
    (channel) => Number(channel.id) === Number(record.post.channel?.id),
  );
  const post = {
    ...record.post,
    channel: { ...(record.post.channel || {}), ...(liveChannel || {}) },
  };
  openComments(post, null, sourceElement);
  const navigationRequest = ++storedCommentNavigationRequest;
  setStoredCommentNavigationLoading(true);
  void (async () => {
    const postId = Number(record.post.id);
    // Load older pages without intermediate DOM rebuilds, then reveal the
    // comment at its real chronological position in the discussion.
    const found = await loadCommentsUntilComment(record.comment.id, {
      navigate: false,
      navigationRequest,
    });
    if (
      navigationRequest !== storedCommentNavigationRequest
      || Number(commentsState?.post?.id) !== Number(record.post.id)
    ) return;
    if (!found) {
      // The public Telegram widget sometimes skips a message that is still
      // available through the saved snapshot. All reachable real pages have
      // already been collected, so inserting it now places it by its original
      // date among the actual discussion instead of at the end of page one.
      const storedId = String(record.comment.id);
      if (!commentsState.items.some((item) => String(item.id) === storedId)) {
        commentsState.items.push({ ...record.comment });
        commentsState.total = Math.max(Number(commentsState.total || 0), commentsState.items.length);
      }
      commentsSearch.value = "";
      renderComments({ preserveScroll: true });
    }

    setStoredCommentNavigationLoading(false);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (navigationRequest !== storedCommentNavigationRequest) return;
    scrollToComment(record.comment.id, { pauseAutoLoad: true });

    if (!reply) return;
    const target = commentsState.items.find(
      (item) => Number(item.id) === Number(record.comment.id),
    );
    if (target) setTimeout(() => setCommentComposerReply(target), 0);
  })();
}

async function deleteStoredOwnComment(record) {
  const postId = Number(record?.post?.id);
  const commentId = Number(record?.comment?.id);
  if (!postId || !commentId) return;
  if (!window.confirm("Удалить этот комментарий у всех?")) return;
  try {
    await api(`/api/posts/${postId}/comments/${commentId}`, { method: "DELETE" });
    forgetOwnCommentId(postId, commentId);
    const key = record.key || `${postId}:${commentId}`;
    removeStoredCommentRecord(key, SAVED_COMMENT_STORAGE_KEY);
    removeStoredCommentRecord(key, COMMENT_HISTORY_STORAGE_KEY);
    if (Number(commentsState?.post?.id) === postId) {
      commentsState.items = commentsState.items.filter((item) => Number(item.id) !== commentId);
      commentsState.total = Math.max(0, Number(commentsState.total || 0) - 1);
      renderComments();
    }
    if (STORED_COMMENT_TABS.has(state.activeTab)) renderStoredComments(state.activeTab);
    showToast("Комментарий удалён");
  } catch (error) {
    showToast(error.message || "Не удалось удалить комментарий");
  }
}

function createStoredCommentAction(label, callback, { danger = false } = {}) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "stored-comment-action";
  button.classList.toggle("danger", danger);
  button.textContent = label;
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    callback(event.currentTarget);
  });
  return button;
}

function storedCommentRecordsForTab(tab) {
  const isHistory = tab === "comment_history";
  return (isHistory ? commentHistoryRecords : savedCommentRecords)
    .slice()
    .sort((first, second) => new Date(second.comment?.published_at || second.saved_at || 0)
      - new Date(first.comment?.published_at || first.saved_at || 0));
}

function renderStoredComments(tab = state.activeTab, { limit = null } = {}) {
  if (!STORED_COMMENT_TABS.has(tab)) return;
  clearInitialPostSkeleton();
  const isHistory = tab === "comment_history";
  const allRecords = storedCommentRecordsForTab(tab);
  const records = Number.isInteger(limit) && limit >= 0 ? allRecords.slice(0, limit) : allRecords;
  stopViewTracking();
  releaseDeferredMedia(postList);
  postList.replaceChildren();
  feedSentinel.classList.remove("loading");
  statusBox.classList.add("hidden");

  if (!records.length) {
    statusBox.classList.remove("status-loading");
    statusBox.innerHTML = isHistory
      ? "<strong>Мои комментарии пока пусты</strong>Ваши комментарии из этого авторизованного Telegram-аккаунта появятся здесь после отправки."
      : "<strong>Сохранённых комментариев пока нет</strong>Нажмите правой кнопкой по комментарию и выберите «Сохранить комментарий».";
    statusBox.classList.remove("hidden");
    return;
  }

  const list = document.createElement("section");
  list.className = "stored-comments-list";
  for (const record of records) {
    const comment = { ...(record.comment || {}) };
    const postId = Number(record.post?.id);
    const isOwn = Boolean(comment.is_own || ownCommentIdsForPost(postId).has(Number(comment.id)));
    comment.is_own = isOwn;
    if (!comment.author && isHistory) comment.author = "Вы";

    const entry = document.createElement("article");
    entry.className = "stored-comment-entry";
    const card = renderComment(comment, {
      bindGestures: false,
      reactionsInteractive: false,
      post: record.post,
    });
    card.addEventListener("click", (event) => {
      if (event.target.closest("button, a, img, video, .comment-media, .comment-reply")) return;
      openStoredComment(record, { sourceElement: event.currentTarget });
    });

    const actions = document.createElement("footer");
    actions.className = "stored-comment-actions";
    if (!isHistory) {
      actions.append(createStoredCommentAction("Убрать из сохранённых", () => {
        removeStoredCommentRecord(record.key, SAVED_COMMENT_STORAGE_KEY);
        renderStoredComments("saved_comments");
        showToast("Комментарий убран из сохранённых");
      }));
    }
    if (isOwn) {
      actions.append(createStoredCommentAction("Удалить свой комментарий", () => deleteStoredOwnComment(record), { danger: true }));
    }
    actions.append(createStoredCommentAction("Перейти", (sourceElement) => openStoredComment(record, { sourceElement })));
    entry.append(card, actions);
    list.append(entry);
  }
  postList.append(list);
}

function clearAllNewFeedScope() {
  const hadScopedFeed = clearScopedFeedSource({ clearMediaFilters: true });
  persistFilterState();
  updateFilterButton();
  updateFeedTabAppearance();
  return hadScopedFeed;
}

async function selectMoreTab(nextTab) {
  if (!["channel_favorites", "new", "bookmarks", ...STORED_COMMENT_TABS].includes(nextTab)) return;
  closeMoreMenu();
  if (!commentsBackdrop.classList.contains("hidden")) {
    if (state.activeTab === nextTab && !hasScopedFeedSource({ includeMediaFilters: true })) {
      closeComments({ standardClose: true });
      return;
    }
    closeComments({ afterClose: () => void selectMoreTab(nextTab), standardClose: true });
    return;
  }
  if (state.activeTab === nextTab) {
    const scopeChanged = clearAllNewFeedScope();
    if (nextTab !== "new" && !scopeChanged) return;
    if (POST_FEED_TABS.has(nextTab)) {
      await Promise.all([
        loadChannels(),
        loadPosts(nextTab, { reset: true }),
      ]);
    } else {
      await loadChannels();
      renderStoredComments(nextTab);
    }
    if (scopeChanged) window.scrollTo({ top: 0, behavior: "auto" });
    rearmLoadMoreTrigger();
    return;
  }
  await selectFeedDestination(nextTab, moreMenuToggle, {
    beforeSelect: clearAllNewFeedScope,
  });
}

function clearCommentComposer() {
  commentsComposerText.value = "";
  commentsComposerText.style.height = "";
  commentComposerAttachments = [];
  commentComposerReply = null;
  commentsMediaInput.value = "";
  commentsDocumentInput.value = "";
  renderCommentComposerReply();
  renderCommentComposerFiles();
  updateCommentComposerControls();
}

function buildCommentEmojiMenu() {
  if (commentsEmojiMenu.childElementCount) return;
  const fragment = document.createDocumentFragment();
  for (const emoji of CLASSIC_COMMENT_EMOJIS) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = emoji;
    button.setAttribute("aria-label", `Добавить ${emoji}`);
    button.addEventListener("click", () => {
      const start = commentsComposerText.selectionStart ?? commentsComposerText.value.length;
      const end = commentsComposerText.selectionEnd ?? start;
      commentsComposerText.value = `${commentsComposerText.value.slice(0, start)}${emoji}${commentsComposerText.value.slice(end)}`;
      const cursor = start + emoji.length;
      commentsComposerText.focus();
      commentsComposerText.setSelectionRange(cursor, cursor);
      closeCommentComposerMenus();
      updateCommentComposerControls();
    });
    fragment.append(button);
  }
  commentsEmojiMenu.append(fragment);
}

function setCommentComposerCapabilities(capabilities) {
  if (capabilities) setCommentComposerLoading(false);
  commentComposerCapabilities = capabilities?.enabled ? capabilities : null;
  const enabled = Boolean(commentComposerCapabilities);
  const reason = String(capabilities?.reason || "");
  const showNotice = Boolean(capabilities && !enabled);
  clearTimeout(commentComposerNoticeHideTimer);
  commentComposerNoticeHideTimer = null;
  commentsComposer.classList.toggle("hidden", !enabled);
  commentsComposerNotice.classList.toggle("hidden", !showNotice);
  commentsComposerNotice.classList.remove("sliding-out");
  commentsComposerNotice.classList.toggle("join-required", showNotice && reason === "join_required");
  commentsComposerNotice.textContent = !showNotice
    ? ""
    : reason === "join_required"
      ? "Вступите в паблик, чтобы комментировать"
      : reason === "login_required"
        ? "Войдите в Telegram, чтобы комментировать"
        : "Комментарии закрыты";
  if (showNotice) {
    commentComposerNoticeHideTimer = setTimeout(() => {
      commentComposerNoticeHideTimer = null;
      commentsComposerNotice.classList.add("sliding-out");
    }, 3000);
  }
  closeCommentComposerMenus();
  if (!enabled) {
    clearCommentComposer();
    return;
  }
  const canAttach = Boolean(capabilities.can_photo || capabilities.can_video || capabilities.can_document);
  commentsAttachToggle.classList.toggle("hidden", !canAttach);
  commentsAttachOptions.forEach((option) => {
    const kind = option.dataset.commentAttach;
    const isMedia = kind === "media";
    option.classList.toggle("hidden", isMedia
      ? !(capabilities.can_photo || capabilities.can_video)
      : !capabilities.can_document);
  });
  const acceptedMedia = [];
  if (capabilities.can_photo) acceptedMedia.push("image/*");
  if (capabilities.can_video) acceptedMedia.push("video/*");
  commentsMediaInput.accept = acceptedMedia.join(",");
  buildCommentEmojiMenu();
  updateCommentComposerControls();
}

function setCommentComposerLoading(isLoading) {
  const loading = Boolean(isLoading);
  commentsComposerSkeleton.classList.toggle("hidden", !loading);
  commentsComposerSkeleton.setAttribute("aria-hidden", String(!loading));
  if (!loading) return;
  commentsComposer.classList.add("hidden");
  commentsComposerNotice.classList.add("hidden");
}

function readCommentComposerFile(file, kind) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Не удалось прочитать файл"));
    reader.onload = () => {
      const result = String(reader.result || "");
      const dataBase64 = result.includes(",") ? result.slice(result.indexOf(",") + 1) : "";
      if (!dataBase64) {
        reject(new Error("Не удалось прочитать файл"));
        return;
      }
      resolve({
        name: file.name || "file",
        mime: file.type || "application/octet-stream",
        data_base64: dataBase64,
        kind,
        size: file.size || 0,
      });
    };
    reader.readAsDataURL(file);
  });
}

async function addCommentComposerFiles(files, kind) {
  const capabilities = commentComposerCapabilities;
  if (!capabilities) return;
  const maxFileSize = 40 * 1024 * 1024;
  const maxTotalSize = 80 * 1024 * 1024;
  let totalSize = commentComposerAttachments.reduce((total, item) => total + (item.size || 0), 0);
  for (const file of [...files]) {
    if (commentComposerAttachments.length >= 10) {
      showToast("Можно прикрепить не больше 10 файлов");
      break;
    }
    const isPhoto = file.type.startsWith("image/");
    const isVideo = file.type.startsWith("video/");
    if (kind === "media" && (!isPhoto && !isVideo)) {
      showToast("Выберите фото или видео");
      continue;
    }
    if ((isPhoto && !capabilities.can_photo) || (isVideo && !capabilities.can_video)) {
      showToast("Этот тип файла запрещён в обсуждении");
      continue;
    }
    if (file.size > maxFileSize || totalSize + file.size > maxTotalSize) {
      showToast("Файл слишком большой");
      continue;
    }
    try {
      const attachment = await readCommentComposerFile(file, kind);
      commentComposerAttachments.push(attachment);
      totalSize += attachment.size;
    } catch (error) {
      showToast(error.message || "Не удалось добавить файл");
    }
  }
  renderCommentComposerFiles();
  updateCommentComposerControls();
}

async function loadCommentComposer() {
  const postId = Number(commentsState?.post?.id);
  setCommentComposerCapabilities(null);
  setCommentComposerLoading(Boolean(postId));
  if (!postId) return;
  try {
    const capabilities = await api(`/api/posts/${postId}/comment-composer`);
    if (!commentsState || Number(commentsState.post.id) !== postId) return;
    setCommentComposerCapabilities(capabilities);
  } catch (_) {
    if (commentsState && Number(commentsState.post.id) === postId) {
      setCommentComposerLoading(false);
      setCommentComposerCapabilities(null);
    }
  }
}

async function submitCommentComposer() {
  const postId = Number(commentsState?.post?.id);
  if (!postId || !commentComposerCapabilities?.enabled) return;
  const text = commentsComposerText.value.trim();
  if (!text && !commentComposerAttachments.length) return;
  commentsComposerSend.disabled = true;
  commentsComposer.classList.add("sending");
  closeCommentComposerMenus();
  try {
    const result = await api(`/api/posts/${postId}/comments`, {
      method: "POST",
      body: JSON.stringify({
        text,
        reply_to: commentComposerReply?.id || null,
        attachments: commentComposerAttachments.map(({ name, mime, data_base64, kind }) => ({
          name,
          mime,
          data_base64,
          kind,
        })),
      }),
    });
    rememberOwnCommentIds(postId, result.comment_ids);
    clearCommentComposer();
    showToast("Комментарий отправлен");
    await loadComments({ force: true, preserve: true, loadAll: true });
  } catch (error) {
    showToast(error.message || "Не удалось отправить комментарий");
    if (error.status === 401 || error.status === 403) setCommentComposerCapabilities(null);
  } finally {
    commentsComposer.classList.remove("sending");
    updateCommentComposerControls();
  }
}

function setCommentsSearchMode(active, { clear = false, fromHistory = false } = {}) {
  const wasActive = commentsHeader.classList.contains("searching");
  if (active && !wasActive && commentsHistoryActive && !fromHistory) {
    history.pushState({
      ...(history.state || {}),
      telegramFeedComments: true,
      telegramFeedCommentsSearch: true,
    }, "", location.href);
    commentsSearchHistoryActive = true;
  } else if (!active && wasActive && commentsSearchHistoryActive) {
    const returnToComments = !fromHistory && Boolean(history.state?.telegramFeedCommentsSearch);
    commentsSearchHistoryActive = false;
    if (returnToComments) history.back();
  }
  commentsHeader.classList.toggle("searching", active);
  commentsSearchRow.classList.toggle("hidden", !active);
  commentsSearchDismissLayer?.classList.toggle("hidden", !active);
  commentsSearchToggle.classList.toggle("active", active);
  commentsSearchToggle.setAttribute("aria-expanded", String(active));
  commentsSearchToggle.setAttribute("aria-label", active ? "Закрыть поиск" : "Поиск в комментариях");
  commentsSearchRow.setAttribute("aria-hidden", String(!active));
  commentsClose.setAttribute("aria-label", active ? "Закрыть поиск" : "Назад к ленте");

  if (clear && commentsSearch.value) {
    commentsSearch.value = "";
    renderComments();
  }
  if (active) requestAnimationFrame(() => commentsSearch.focus());
}

function syncCommentsViewportLayout() {
  const viewport = window.visualViewport;
  const viewportTop = Math.round(viewport?.offsetTop ?? viewport?.top ?? 0);
  const viewportLeft = Math.round(viewport?.offsetLeft ?? viewport?.left ?? 0);
  const viewportWidth = Math.round(viewport?.width || window.innerWidth);
  const viewportHeight = Math.round(viewport?.height || window.innerHeight);

  commentsBackdrop.style.top = `${viewportTop}px`;
  commentsBackdrop.style.left = `${viewportLeft}px`;
  commentsBackdrop.style.width = `${viewportWidth}px`;
  commentsBackdrop.style.height = `${viewportHeight}px`;
  commentsBackdrop.style.right = "auto";
  commentsBackdrop.style.bottom = "auto";
  const reference = postList.querySelector(".post-card") || feedLayout;
  const referenceRect = reference?.getBoundingClientRect();
  const dialogWidth = Math.min(viewportWidth, referenceRect?.width || viewportWidth);
  const dialogLeft = Math.max(0, Math.min(
    viewportWidth - dialogWidth,
    (referenceRect?.left || viewportLeft) - viewportLeft,
  ));
  commentsDialog.style.width = `${dialogWidth}px`;
  commentsDialog.style.height = `${viewportHeight}px`;
  commentsDialog.style.margin = `0 0 0 ${dialogLeft}px`;
  commentsDialog.style.removeProperty("--comments-side-padding");
  const dialogRect = commentsDialog.getBoundingClientRect();
  const buttonSize = 42;
  const buttonGap = 10;
  const outsideLeft = dialogRect.right + buttonGap;
  const fitsOutside = outsideLeft + buttonSize <= viewportLeft + viewportWidth - buttonGap;
  const buttonLeft = fitsOutside
    ? outsideLeft
    : Math.max(viewportLeft + buttonGap, dialogRect.right - buttonGap - buttonSize);
  const lowerPanel = [commentsComposer, commentsComposerNotice, commentsComposerSkeleton]
    .find((panel) => panel && !panel.classList.contains("hidden"));
  const lowerPanelRect = lowerPanel?.getBoundingClientRect();
  const desiredButtonTop = fitsOutside
    ? dialogRect.bottom - buttonSize - buttonGap
    : lowerPanelRect
      ? lowerPanelRect.top - buttonSize - buttonGap
      : dialogRect.bottom - buttonSize - buttonGap;
  const buttonTop = Math.min(
    dialogRect.bottom - buttonSize - buttonGap,
    Math.max(dialogRect.top + buttonGap, desiredButtonTop),
  );
  commentsScrollTopButton.style.left = `${buttonLeft}px`;
  commentsScrollTopButton.style.top = `${buttonTop}px`;
  commentsScrollTopButton.style.right = "auto";
  commentsScrollTopButton.style.bottom = "auto";
}

window.addEventListener("resize", () => {
  if (!commentsBackdrop.classList.contains("hidden")) syncCommentsViewportLayout();
}, { passive: true });
window.visualViewport?.addEventListener("resize", () => {
  if (!commentsBackdrop.classList.contains("hidden")) syncCommentsViewportLayout();
}, { passive: true });
window.visualViewport?.addEventListener("scroll", () => {
  if (!commentsBackdrop.classList.contains("hidden")) syncCommentsViewportLayout();
}, { passive: true });

function openComments(post, buttonLabel, sourceElement = null) {
  if (commentsClosing) return;
  storedCommentNavigationRequest += 1;
  suppressCommentInteractionUntil = performance.now() + 80;
  clearTimeout(commentNavigationFinishTimer);
  commentNavigationInProgress = false;
  commentsList.querySelectorAll(".reply-target").forEach((card) => card.classList.remove("reply-target"));
  document.body.classList.remove("comment-reply-jump");
  setStoredCommentNavigationLoading(false);
  // A post preview may remain open under the comments screen. Its floating
  // scrollbar is appended to body, so hide it explicitly while comments win.
  postPreviewFloatingScrollbar?.setOverlayHidden(true);
  if (!commentsHistoryActive) {
    history.pushState({ ...(history.state || {}), telegramFeedComments: true }, "", location.href);
    commentsHistoryActive = true;
  }
  commentsState = {
    post,
    items: [],
    total: 0,
    cursor: null,
    hasMore: true,
    loading: false,
    popularLoading: false,
    pauseAutoLoad: false,
    renderLimit: initialCommentRenderLimit(),
    renderedCount: 0,
    hasUnrendered: false,
    buttonLabel,
  };
  commentsSearch.value = "";
  updateCommentsSortSelection("oldest");
  closeCommentsSortMenu();
  setCommentsSearchMode(false, { fromHistory: true });
  commentsTitle.textContent = "Обсуждение";
  commentsChannelAvatarFallback.textContent = post.channel.title.slice(0, 2).toUpperCase();
  commentsChannelAvatarImage.classList.toggle("hidden", !post.channel.avatar_url);
  commentsChannelAvatarFallback.classList.toggle("hidden", Boolean(post.channel.avatar_url));
  commentsChannelAvatarImage.onerror = () => {
    if (Number(commentsState?.post?.id) !== Number(post.id)) return;
    commentsChannelAvatarImage.classList.add("hidden");
    commentsChannelAvatarFallback.classList.remove("hidden");
  };
  if (post.channel.avatar_url) {
    commentsChannelAvatarImage.src = post.channel.avatar_url;
    commentsChannelAvatarImage.referrerPolicy = "no-referrer";
  } else {
    commentsChannelAvatarImage.removeAttribute("src");
  }
  commentsSummary.textContent = "";
  releaseDeferredMedia(commentsList);
  commentsList.replaceChildren();
  commentsList.scrollTop = 0;
  resetCommentsScrollTopButton();
  setCommentsLoading(true);
  closeCommentActionMenus();
  commentsBackdrop.classList.remove("hidden");
  commentsPageScrollY = window.scrollY;
  document.body.style.setProperty("--comments-page-lock-top", `${-commentsPageScrollY}px`);
  document.documentElement.classList.add("comments-open");
  document.body.classList.add("comments-open");
  updateFeedTabAppearance();
  syncCommentsViewportLayout();
  // Keep the complete composer hidden until Telegram confirms that this
  // account may write in this exact discussion.
  setCommentComposerCapabilities(null);
  setCommentComposerLoading(true);
  void api(`/api/posts/${post.id}/comment-composer`)
    .then((capabilities) => {
      if (commentsState?.post.id === post.id) setCommentComposerCapabilities(capabilities);
    })
    .catch(() => {
      if (commentsState?.post.id === post.id) {
        setCommentComposerLoading(false);
        setCommentComposerCapabilities(null);
      }
    });
  // The default order is "oldest first", which is only truthful after the
  // older Telegram pages have been collected. Keep the skeleton visible and
  // open the discussion once its complete accessible thread is available.
  void loadComments({ loadAll: true });
}

function closeComments({ fromHistory = false, afterClose = null, standardClose = false } = {}) {
  if (typeof afterClose === "function") commentsAfterCloseCallbacks.push(afterClose);
  if (commentsClosing) return;
  const returnToPreviousPage = commentsHistoryActive
    && !fromHistory
    && Boolean(history.state?.telegramFeedComments);
  commentsHistoryActive = false;
  commentsSearchHistoryActive = false;
  storedCommentNavigationRequest += 1;
  clearTimeout(commentNavigationFinishTimer);
  commentNavigationInProgress = false;
  setStoredCommentNavigationLoading(false);
  closeCommentsSortMenu();
  closeCommentActionMenus();
  commentsList.querySelectorAll("audio, video").forEach((media) => media.pause());
  commentsClosing = true;

  const finishClose = () => {
    commentsBackdrop.classList.add("hidden");
    resetCommentsScrollTopButton();
    setCommentsLoading(false);
    setCommentComposerLoading(false);
    setCommentComposerCapabilities(null);
    releaseDeferredMedia(commentsList);
    commentsList.replaceChildren();
    commentsState = null;
    commentsClosing = false;
    document.documentElement.classList.remove("comments-open");
    document.body.classList.remove("comments-open", "comment-reply-jump");
    document.body.style.removeProperty("--comments-page-lock-top");
    if (TOUCH_OPTIMIZED_LAYOUT && Math.abs(window.scrollY - commentsPageScrollY) > 1) {
      window.scrollTo({ top: commentsPageScrollY, behavior: "auto" });
    }
    updateFeedTabAppearance();
    commentsFloatingScrollbar?.hideNow();
    commentsLoadMoreObserver?.disconnect();
    postPreviewFloatingScrollbar?.setOverlayHidden(false);
    const callbacks = commentsAfterCloseCallbacks.splice(0);
    for (const callback of callbacks) callback();
    if (returnToPreviousPage) history.back();
  };

  finishClose();
}

function createPost(post) {
  const fragment = document.querySelector("#postTemplate").content.cloneNode(true);
  const card = fragment.querySelector(".post-card");
  const avatarLink = fragment.querySelector(".avatar-link");
  const avatar = fragment.querySelector(".avatar");
  const fallback = fragment.querySelector(".avatar-fallback");
  const title = fragment.querySelector(".channel-title");

  card.dataset.postId = post.id;
  card.dataset.unread = post.viewed_at ? "false" : "true";
  const compactText = String(post.text || "").replace(/\s+/g, " ").trim();
  const hasBlockPostContext = Boolean(post.context?.forwarded || post.context?.reply);
  const isCompactTextPost = Boolean(
    compactText
    && compactText.length <= 88
    && !(post.media || []).length
    && !hasBlockPostContext,
  );
  const isPinnedServicePost = /(?:\bpinned\b|закреп(?:ил|ила|лено|лён))/i.test(compactText);
  const serviceMedia = (post.media || []).filter((item) => item?.type === "service");
  const compactServiceText = serviceMedia
    .map((item) => `${item?.title || ""} ${item?.description || ""}`.trim())
    .join(" ");
  const isCompactServicePost = Boolean(
    !compactText
    && serviceMedia.length === 1
    && (post.media || []).length === 1
    && serviceMedia[0]?.service === "giveaway_launch"
    && compactServiceText
    && compactServiceText.length <= 120
    && !hasBlockPostContext,
  );
  card.classList.toggle("compact-text-post", isCompactTextPost);
  card.classList.toggle("pinned-service-post", isCompactTextPost && isPinnedServicePost);
  card.classList.toggle("compact-service-post", isCompactServicePost);
  const channel = state.channels.find((item) => item.id === post.channel.id) || post.channel;
  avatarLink.removeAttribute("href");
  avatarLink.removeAttribute("target");
  avatarLink.removeAttribute("rel");
  avatarLink.dataset.channelId = String(channel.id || "");
  avatarLink.setAttribute("role", "button");
  avatarLink.tabIndex = 0;
  avatarLink.setAttribute("aria-label", `Открыть меню канала «${post.channel.title}»`);
  title.removeAttribute("href");
  title.removeAttribute("target");
  title.removeAttribute("rel");
  title.setAttribute("role", "button");
  title.tabIndex = 0;
  title.setAttribute("aria-label", `Открыть меню канала «${post.channel.title}»`);
  renderTelegramIdentityName(title, post.channel.title, post.channel, state.searchQuery);
  fallback.textContent = post.channel.title.slice(0, 2).toUpperCase();
  if (post.channel.avatar_url) {
    avatar.src = post.channel.avatar_url;
    avatar.alt = post.channel.title;
    avatar.referrerPolicy = "no-referrer";
    avatar.addEventListener("error", () => avatar.remove());
  } else {
    avatar.remove();
  }
  if (channel.is_favorite) {
    const favoriteMarker = document.createElement("span");
    favoriteMarker.className = "post-avatar-favorite-marker";
    favoriteMarker.setAttribute("aria-label", "Канал в избранном");
    favoriteMarker.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3.8 2.55 5.16 5.7.83-4.12 4.01.97 5.67L12 16.78l-5.1 2.67.97-5.67-4.12-4.01 5.7-.83L12 3.8Z"/></svg>';
    avatarLink.append(favoriteMarker);
  }
  const openPostChannelMenu = (event) => {
    event.preventDefault();
    event.stopPropagation();
    openChannelContextMenu(channel, event.currentTarget);
  };
  avatarLink.addEventListener("click", openPostChannelMenu);
  avatarLink.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") openPostChannelMenu(event);
  });
  title.addEventListener("click", openPostChannelMenu);
  title.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") openPostChannelMenu(event);
  });

  fragment.querySelector("time").textContent = formatDate(post.published_at);
  const postSignature = fragment.querySelector(".post-signature");
  const postSignatureText = String(post.context?.signature || "").trim();
  postSignature.textContent = postSignatureText;
  postSignature.classList.toggle("hidden", !postSignatureText);
  const postContext = fragment.querySelector(".post-context");
  renderPostContext(postContext, post.context);
  const postText = fragment.querySelector(".post-text");
  renderFormattedText(postText, post.text_html, post.text, state.searchQuery);
  if (isCompactTextPost && isPinnedServicePost) {
    const pinIcon = document.createElement("span");
    pinIcon.className = "pinned-service-icon";
    pinIcon.setAttribute("aria-label", "Закреплённое сообщение");
    pinIcon.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3h8m-1 0v5l3 3v2H4v-2l3-3V3m5 10v8"/></svg>';
    postText.prepend(pinIcon);
  }
  const views = fragment.querySelector(".views");
  if (post.views) {
    views.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.2 12s3.7-5.35 9.8-5.35S21.8 12 21.8 12 18.1 17.35 12 17.35 2.2 12 2.2 12Z"/><circle cx="12" cy="12" r="2.45"/></svg>';
    views.append(document.createTextNode(post.views));
    views.setAttribute("role", "button");
    views.tabIndex = 0;
    views.title = "Просмотры";
    const activateViewsEasterEgg = (event) => {
      if (event.type === "keydown" && !["Enter", " "].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      registerViewEasterClick(views);
    };
    views.addEventListener("click", activateViewsEasterEgg);
    views.addEventListener("keydown", activateViewsEasterEgg);
  } else {
    views.replaceChildren();
  }
  const postMedia = fragment.querySelector(".post-media");
  renderMedia(postMedia, post.media, post);
  // Link cards belong to the text body in Telegram. Keep them inside the
  // collapsed area, so an essay does not leave its preview after the button.
  for (const preview of [...postMedia.querySelectorAll(":scope > .external-link-preview")]) {
    postText.append(preview);
  }
  if (postMedia.children.length) {
    postText.insertAdjacentElement(
      post.media_above_text === false ? "afterend" : "beforebegin",
      postMedia,
    );
  }
  addLongPostExpander(postText, post, postMedia);
  const reactionsContainer = fragment.querySelector(".post-reactions");
  renderPostReactions(reactionsContainer, post.reactions, post);
  if (isCompactServicePost || isPinnedServicePost) {
    requestAnimationFrame(() => hydrateServicePostReactions(post, reactionsContainer));
  }

  const commentPreviewSlot = fragment.querySelector(".post-comment-preview-slot");
  commentPreviewSlot.dataset.commentPreviewPostId = String(post.id);
  commentPreviewSlot._commentPreviewPost = post;
  const cachedPreview = cachedCommentPreview(Number(post.id));
  if (cachedPreview) renderPostCommentPreview(commentPreviewSlot, cachedPreview);
  else renderPostCommentPreviewLoading(commentPreviewSlot);

  let postLongPressTimer = null;
  let postLongPressPointerId = null;
  let postLongPressStart = null;
  let postLongPressOpened = false;
  let suppressPostTouchClickUntil = 0;
  let suppressPostNativeContextUntil = 0;
  const cancelPostLongPress = () => {
    clearTimeout(postLongPressTimer);
    postLongPressTimer = null;
    postLongPressStart = null;
  };
  const ignoresPostLongPress = (target) => Boolean(target.closest(
    ".post-text, button, a, input, textarea, select, audio, video, [contenteditable='true']",
  ));

  card.addEventListener("pointerdown", (event) => {
    if (
      event.pointerType !== "touch"
      || event.button !== 0
      || !card.closest("#postList")
      || ignoresPostLongPress(event.target)
    ) return;
    cancelPostLongPress();
    postLongPressPointerId = event.pointerId;
    postLongPressStart = { x: event.clientX, y: event.clientY };
    postLongPressOpened = false;
    postLongPressTimer = setTimeout(() => {
      postLongPressTimer = null;
      if (!card.isConnected || !postLongPressStart) return;
      postLongPressOpened = true;
      suppressPostNativeContextUntil = performance.now() + 1200;
      navigator.vibrate?.(9);
      openPostContextMenu(post, card, postLongPressStart.x, postLongPressStart.y);
    }, 500);
  });
  card.addEventListener("pointermove", (event) => {
    if (event.pointerId !== postLongPressPointerId || !postLongPressStart) return;
    if (Math.hypot(
      event.clientX - postLongPressStart.x,
      event.clientY - postLongPressStart.y,
    ) > 11) cancelPostLongPress();
  });
  for (const eventName of ["pointerup", "pointercancel", "lostpointercapture"]) {
    card.addEventListener(eventName, (event) => {
      if (event.pointerId !== postLongPressPointerId) return;
      if (postLongPressOpened) {
        suppressPostTouchClickUntil = performance.now() + 750;
        suppressPostNativeContextUntil = performance.now() + 1000;
        event.preventDefault();
        event.stopPropagation();
      }
      cancelPostLongPress();
      postLongPressPointerId = null;
      postLongPressOpened = false;
    });
  }
  card.addEventListener("click", (event) => {
    if (performance.now() >= suppressPostTouchClickUntil) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  card.addEventListener("contextmenu", (event) => {
    if (!card.closest("#postList")) return;
    if (event.target.closest(".post-text") || window.getSelection?.()?.toString().trim()) return;
    event.preventDefault();
    event.stopPropagation();
    cancelPostLongPress();
    if (
      event.pointerType === "touch"
      && (postLongPressOpened || performance.now() < suppressPostNativeContextUntil)
    ) return;
    openPostContextMenu(post, card, event.clientX, event.clientY);
  });

  return fragment;
}

function showEmptyFeed(tab) {
  statusBox.classList.remove("status-loading");
  statusBox.classList.remove("hidden");
  if (hasActiveFilters()) {
    statusBox.innerHTML = "<strong>По этим фильтрам ничего не найдено</strong>Измените текст поиска, каналы или типы постов.";
  } else if (tab === "new") {
    statusBox.innerHTML = "<strong>Новых постов пока нет</strong>После обновления каналов новые публикации появятся здесь.";
  } else if (tab === "channel_favorites") {
    statusBox.innerHTML = "<strong>В избранных каналах пока нет постов</strong>Добавьте каналы в избранное через меню у аватарки.";
  } else if (tab === "bookmarks") {
    statusBox.innerHTML = "<strong>В закладках пока пусто</strong>Откройте меню поста и добавьте его в закладки.";
  } else if (state.bannedWords.length) {
    statusBox.innerHTML = "<strong>По текущему бану слов ничего не найдено</strong>Измените слова в отдельной настройке бана.";
  } else if (tab === "all") {
    statusBox.innerHTML = "<strong>Постов пока нет</strong>Добавьте публичный канал в верхней панели.";
  }
}

function createVirtualFeedState() {
  return {
    start: 0,
    end: 0,
    topHeight: 0,
    bottomHeight: 0,
    estimatedHeight: 460,
    heights: new Map(),
  };
}

function ensureVirtualFeedState(feed) {
  if (!feed.virtual) feed.virtual = createVirtualFeedState();
  return feed.virtual;
}

function virtualSpacers() {
  let top = postList.querySelector(".virtual-spacer-top");
  let bottom = postList.querySelector(".virtual-spacer-bottom");
  if (!top || !bottom) {
    top = document.createElement("div");
    top.className = "virtual-spacer virtual-spacer-top";
    top.setAttribute("aria-hidden", "true");
    bottom = document.createElement("div");
    bottom.className = "virtual-spacer virtual-spacer-bottom";
    bottom.setAttribute("aria-hidden", "true");
    postList.append(top, bottom);
  }
  return { top, bottom };
}

function updateVirtualSpacers(feed) {
  const virtual = ensureVirtualFeedState(feed);
  const { top, bottom } = virtualSpacers();
  top.style.height = `${Math.max(0, virtual.topHeight)}px`;
  bottom.style.height = `${Math.max(0, virtual.bottomHeight)}px`;
}

function resetVirtualFeed(feed) {
  if (virtualWindowFrame !== null) {
    cancelAnimationFrame(virtualWindowFrame);
    virtualWindowFrame = null;
  }
  postList.querySelectorAll("audio, video").forEach((media) => media.pause());
  unobserveCommentPreviews(postList);
  releaseDeferredMedia(postList);
  postList.querySelectorAll(".post-card").forEach((card) => cardResizeObserver?.unobserve(card));
  feed.virtual = createVirtualFeedState();
  postList.replaceChildren();
  virtualSpacers();
  updateVirtualSpacers(feed);
}

function postVirtualHeight(feed, index) {
  const virtual = ensureVirtualFeedState(feed);
  const post = feed.posts[index];
  return post ? (virtual.heights.get(post.id) || virtual.estimatedHeight) : virtual.estimatedHeight;
}

function measureVirtualCard(feed, card) {
  const virtual = ensureVirtualFeedState(feed);
  const postId = Number(card.dataset.postId);
  const measured = Math.max(POST_CARD_GAP, Math.ceil(card.getBoundingClientRect().height) + POST_CARD_GAP);
  if (postId && measured > POST_CARD_GAP) {
    virtual.heights.set(postId, measured);
    virtual.estimatedHeight = Math.round(virtual.estimatedHeight * .82 + measured * .18);
  }
  return virtual.heights.get(postId) || virtual.estimatedHeight;
}

function ensureCardResizeObserver() {
  if (cardResizeObserver || !("ResizeObserver" in window)) return;
  cardResizeObserver = new ResizeObserver((entries) => {
    const feed = state.feeds[state.activeTab];
    if (!feed?.virtual) return;
    for (const entry of entries) {
      const card = entry.target;
      const index = Number(card.dataset.feedIndex);
      if (!Number.isInteger(index) || feed.posts[index]?.id !== Number(card.dataset.postId)) continue;
      measureVirtualCard(feed, card);
    }
  });
}

function observeVirtualCards(cards) {
  ensureCardResizeObserver();
  cards.forEach((card) => cardResizeObserver?.observe(card));
  observePostCards(cards);
  observeCommentPreviews(cards);
  scheduleNearbyDeferredMedia();
}

function createVirtualRange(feed, start, end) {
  const fragment = document.createDocumentFragment();
  const cards = [];
  for (let index = start; index < end; index += 1) {
    const postFragment = createPost(feed.posts[index]);
    const card = postFragment.querySelector(".post-card");
    card.dataset.feedIndex = String(index);
    cards.push(card);
    fragment.append(postFragment);
  }
  return { fragment, cards };
}

function insertVirtualRange(feed, start, end, beforeNode) {
  if (start >= end) return [];
  const { fragment, cards } = createVirtualRange(feed, start, end);
  postList.insertBefore(fragment, beforeNode);
  observeVirtualCards(cards);
  return cards;
}

function removeVirtualCard(feed, card) {
  const postId = card.dataset.postId;
  const height = measureVirtualCard(feed, card);
  if (viewTimers.has(postId)) {
    clearTimeout(viewTimers.get(postId));
    viewTimers.delete(postId);
  }
  viewObserver?.unobserve(card);
  cardResizeObserver?.unobserve(card);
  unobserveCommentPreviews(card);
  releaseDeferredMedia(card);
  card.querySelectorAll("audio, video").forEach((media) => media.pause());
  card.remove();
  return height;
}

function detachHiddenPostCard(card) {
  if (!card) return;
  const postId = card.dataset.postId;
  if (viewTimers.has(postId)) {
    clearTimeout(viewTimers.get(postId));
    viewTimers.delete(postId);
  }
  viewObserver?.unobserve(card);
  cardResizeObserver?.unobserve(card);
  unobserveCommentPreviews(card);
  releaseDeferredMedia(card);
  card.querySelectorAll("audio, video").forEach((media) => media.pause());
  card.remove();
}

function waitForPostCardTransition(card, timeout = 330) {
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      card.removeEventListener("transitionend", onTransitionEnd);
      clearTimeout(fallback);
      resolve();
    };
    const onTransitionEnd = (event) => {
      if (event.target === card && event.propertyName === "height") finish();
    };
    const fallback = setTimeout(finish, timeout);
    card.addEventListener("transitionend", onTransitionEnd);
  });
}

async function collapseHiddenPostCard(card) {
  if (!card?.isConnected) return;
  const height = Math.ceil(card.getBoundingClientRect().height);
  const marginBottom = getComputedStyle(card).marginBottom;
  cardResizeObserver?.unobserve(card);
  viewObserver?.unobserve(card);
  card.querySelectorAll("audio, video").forEach((media) => media.pause());
  card.classList.add("post-hiding");
  card.style.height = `${height}px`;
  card.style.marginBottom = marginBottom;
  card.style.overflow = "hidden";
  void card.offsetHeight;
  requestAnimationFrame(() => {
    card.style.height = "0px";
    card.style.marginBottom = "0px";
    card.style.opacity = "0";
    card.style.transform = "translateY(30px) scale(.985)";
  });
  await waitForPostCardTransition(card);
}

function hiddenPostSnapshot(postId) {
  const entries = [];
  for (const [tab, feed] of Object.entries(state.feeds)) {
    const index = feed.posts.findIndex((post) => Number(post.id) === Number(postId));
    if (index < 0) continue;
    const virtual = ensureVirtualFeedState(feed);
    entries.push({
      tab,
      index,
      post: feed.posts[index],
      height: virtual.heights.get(Number(postId)) || virtual.estimatedHeight,
    });
  }
  return { postId: Number(postId), entries };
}

function shiftRenderedFeedIndices(fromIndex, offset) {
  postList.querySelectorAll(".post-card[data-feed-index]").forEach((card) => {
    const index = Number(card.dataset.feedIndex);
    if (Number.isInteger(index) && index >= fromIndex) {
      card.dataset.feedIndex = String(index + offset);
    }
  });
}

function removeHiddenPostFromCachedFeeds(snapshot, renderedCard) {
  const hiddenId = Number(snapshot.postId);
  detachHiddenPostCard(renderedCard);

  for (const entry of snapshot.entries) {
    const feed = state.feeds[entry.tab];
    if (!feed) continue;
    const index = feed.posts.findIndex((post) => Number(post.id) === hiddenId);
    if (index < 0) continue;
    const virtual = ensureVirtualFeedState(feed);
    const isActive = entry.tab === state.activeTab;
    const renderedBefore = Math.max(0, virtual.end - virtual.start);
    const removedFromWindow = index >= virtual.start && index < virtual.end;
    const removedHeight = virtual.heights.get(hiddenId) || entry.height || virtual.estimatedHeight;

    feed.posts.splice(index, 1);
    virtual.heights.delete(hiddenId);

    if (index < virtual.start) {
      virtual.start = Math.max(0, virtual.start - 1);
      virtual.end = Math.max(virtual.start, virtual.end - 1);
      virtual.topHeight = Math.max(0, virtual.topHeight - removedHeight);
    } else if (removedFromWindow) {
      virtual.end = Math.max(virtual.start, virtual.end - 1);
      if (isActive) shiftRenderedFeedIndices(index + 1, -1);
      const desiredRendered = Math.min(VIRTUAL_POST_LIMIT, renderedBefore);
      if (virtual.end - virtual.start < desiredRendered && virtual.end < feed.posts.length) {
        const nextHeight = postVirtualHeight(feed, virtual.end);
        virtual.bottomHeight = Math.max(0, virtual.bottomHeight - nextHeight);
        if (isActive) insertVirtualRange(feed, virtual.end, virtual.end + 1, virtualSpacers().bottom);
        virtual.end += 1;
      }
    } else if (index >= virtual.end) {
      virtual.bottomHeight = Math.max(0, virtual.bottomHeight - removedHeight);
    }

    if (isActive) updateVirtualSpacers(feed);
  }

  const activeFeed = state.feeds[state.activeTab];
  if (activeFeed && !activeFeed.posts.length) showEmptyFeed(state.activeTab);
  syncFeedScrollTopButton();
  scheduleVirtualWindowCheck();
  scheduleMetadataRefresh();
  rearmLoadMoreTrigger();
}

function insertRestoredPostCard(feed, index, post) {
  const postFragment = createPost(post);
  const card = postFragment.querySelector(".post-card");
  card.dataset.feedIndex = String(index);
  card.style.height = "auto";
  card.style.marginBottom = "";
  card.style.opacity = "0";
  card.style.transform = "translateY(30px) scale(.985)";
  card.style.overflow = "hidden";
  const beforeNode = [...postList.querySelectorAll(".post-card[data-feed-index]")]
    .find((candidate) => Number(candidate.dataset.feedIndex) > index)
    || virtualSpacers().bottom;
  postList.insertBefore(postFragment, beforeNode);
  const naturalHeight = Math.ceil(card.getBoundingClientRect().height);
  const naturalMargin = getComputedStyle(card).marginBottom;
  card.classList.add("post-restoring");
  card.style.height = "0px";
  card.style.marginBottom = "0px";
  void card.offsetHeight;
  requestAnimationFrame(() => {
    card.style.height = `${naturalHeight}px`;
    card.style.marginBottom = naturalMargin;
    card.style.opacity = "1";
    card.style.transform = "none";
  });
  return card;
}

async function finishRestoredPostCard(card) {
  await waitForPostCardTransition(card);
  card.classList.remove("post-restoring");
  card.style.height = "";
  card.style.marginBottom = "";
  card.style.opacity = "";
  card.style.transform = "";
  card.style.overflow = "";
  observeVirtualCards([card]);
  const feed = state.feeds[state.activeTab];
  if (feed) measureVirtualCard(feed, card);
}

async function restoreHiddenPostToCachedFeeds(snapshot) {
  let restoredCard = null;
  let activeFeed = null;
  for (const entry of snapshot.entries) {
    const feed = state.feeds[entry.tab];
    if (!feed || feed.posts.some((post) => Number(post.id) === Number(snapshot.postId))) continue;
    const index = Math.min(Math.max(0, entry.index), feed.posts.length);
    const virtual = ensureVirtualFeedState(feed);
    const isActive = entry.tab === state.activeTab;
    const renderedBefore = Math.max(0, virtual.end - virtual.start);
    const shouldRender = index >= virtual.start && (
      index < virtual.end
      || (index === virtual.end && renderedBefore < VIRTUAL_POST_LIMIT)
    );

    feed.posts.splice(index, 0, entry.post);
    virtual.heights.set(Number(snapshot.postId), entry.height || virtual.estimatedHeight);

    if (index < virtual.start) {
      virtual.start += 1;
      virtual.end += 1;
      virtual.topHeight += entry.height || virtual.estimatedHeight;
    } else if (shouldRender) {
      if (isActive) shiftRenderedFeedIndices(index, 1);
      virtual.end += 1;
      if (isActive) {
        restoredCard = insertRestoredPostCard(feed, index, entry.post);
        activeFeed = feed;
      }
    } else {
      virtual.bottomHeight += entry.height || virtual.estimatedHeight;
    }

    if (virtual.end - virtual.start > VIRTUAL_POST_LIMIT) {
      const overflow = virtual.end - virtual.start - VIRTUAL_POST_LIMIT;
      if (isActive) {
        const cards = [...postList.querySelectorAll(".post-card")].slice(-overflow);
        for (const card of cards) virtual.bottomHeight += removeVirtualCard(feed, card);
        virtual.end -= cards.length;
      } else {
        for (let offset = 0; offset < overflow; offset += 1) {
          virtual.bottomHeight += postVirtualHeight(feed, virtual.end - 1 - offset);
        }
        virtual.end -= overflow;
      }
    }
    if (isActive) updateVirtualSpacers(feed);
  }

  statusBox.classList.add("hidden");
  if (restoredCard) await finishRestoredPostCard(restoredCard);
  if (activeFeed) updateVirtualSpacers(activeFeed);
  syncFeedScrollTopButton();
  scheduleVirtualWindowCheck();
  scheduleMetadataRefresh();
  rearmLoadMoreTrigger();
}

function trimVirtualWindowFromTop(feed, count) {
  const virtual = ensureVirtualFeedState(feed);
  const cards = [...postList.querySelectorAll(".post-card")].slice(0, count);
  for (const card of cards) virtual.topHeight += removeVirtualCard(feed, card);
  virtual.start += cards.length;
}

function shiftVirtualWindowUp(feed) {
  const virtual = ensureVirtualFeedState(feed);
  const count = Math.min(VIRTUAL_POST_STEP, virtual.start, virtual.end - virtual.start);
  if (!count) return false;

  const rendered = [...postList.querySelectorAll(".post-card")];
  const bottomCards = rendered.slice(-count);
  for (const card of bottomCards) virtual.bottomHeight += removeVirtualCard(feed, card);
  virtual.end -= bottomCards.length;

  const nextStart = virtual.start - bottomCards.length;
  let restoredHeight = 0;
  for (let index = nextStart; index < virtual.start; index += 1) restoredHeight += postVirtualHeight(feed, index);
  virtual.topHeight = Math.max(0, virtual.topHeight - restoredHeight);
  const beforeNode = postList.querySelector(".post-card") || virtualSpacers().bottom;
  insertVirtualRange(feed, nextStart, virtual.start, beforeNode);
  virtual.start = nextStart;
  updateVirtualSpacers(feed);
  return true;
}

function shiftVirtualWindowDown(feed) {
  const virtual = ensureVirtualFeedState(feed);
  const count = Math.min(VIRTUAL_POST_STEP, feed.posts.length - virtual.end, virtual.end - virtual.start);
  if (!count) return false;

  const topCards = [...postList.querySelectorAll(".post-card")].slice(0, count);
  for (const card of topCards) virtual.topHeight += removeVirtualCard(feed, card);
  virtual.start += topCards.length;

  const nextEnd = virtual.end + topCards.length;
  let restoredHeight = 0;
  for (let index = virtual.end; index < nextEnd; index += 1) restoredHeight += postVirtualHeight(feed, index);
  virtual.bottomHeight = Math.max(0, virtual.bottomHeight - restoredHeight);
  insertVirtualRange(feed, virtual.end, nextEnd, virtualSpacers().bottom);
  virtual.end = nextEnd;
  updateVirtualSpacers(feed);
  return true;
}

function checkVirtualWindow() {
  const feed = state.feeds[state.activeTab];
  const virtual = feed?.virtual;
  if (!virtual || feed.posts.length <= VIRTUAL_POST_LIMIT) return;
  const cards = [...postList.querySelectorAll(".post-card")];
  const listTop = window.scrollY + postList.getBoundingClientRect().top;
  const targetIndex = Math.max(0, Math.min(
    feed.posts.length - 1,
    Math.floor((window.scrollY + window.innerHeight * .42 - listTop) / Math.max(1, virtual.estimatedHeight)),
  ));
  if (!cards.length) {
    renderFeedWindowAroundPost(feed, feed.posts[targetIndex]?.id);
    scheduleNearbyDeferredMedia();
    return;
  }
  const firstTop = cards[0].getBoundingClientRect().top;
  const lastBottom = cards[cards.length - 1].getBoundingClientRect().bottom;
  const jumpedPastWindow = lastBottom < -window.innerHeight * 1.5
    || firstTop > window.innerHeight * 2.5;
  if (jumpedPastWindow && (targetIndex < virtual.start || targetIndex >= virtual.end)) {
    const targetCard = renderFeedWindowAroundPost(feed, feed.posts[targetIndex]?.id);
    const targetRect = targetCard?.getBoundingClientRect();
    if (targetRect && (targetRect.bottom < 0 || targetRect.top > window.innerHeight)) {
      window.scrollTo({
        top: Math.max(0, window.scrollY + targetRect.top - window.innerHeight * .35),
        behavior: "auto",
      });
    }
    scheduleNearbyDeferredMedia();
    return;
  }
  if (virtual.start > 0 && firstTop > -900) {
    if (shiftVirtualWindowUp(feed)) scheduleVirtualWindowCheck();
    return;
  }
  if (virtual.end < feed.posts.length && lastBottom < window.innerHeight + 900) {
    if (shiftVirtualWindowDown(feed)) scheduleVirtualWindowCheck();
  }
}

function scheduleVirtualWindowCheck() {
  if (virtualWindowFrame !== null) return;
  virtualWindowFrame = requestAnimationFrame(() => {
    virtualWindowFrame = null;
    checkVirtualWindow();
  });
}

function appendPosts(posts) {
  if (!posts.length) return;
  const feed = state.feeds[state.activeTab];
  const virtual = ensureVirtualFeedState(feed);
  const previousTotal = feed.posts.length - posts.length;
  const { bottom } = virtualSpacers();

  if (virtual.end === previousTotal && virtual.bottomHeight <= 1) {
    const renderEnd = Math.min(
      feed.posts.length,
      Math.max(previousTotal, virtual.start + VIRTUAL_POST_LIMIT),
    );
    insertVirtualRange(feed, previousTotal, renderEnd, bottom);
    virtual.end = renderEnd;
    for (let index = renderEnd; index < feed.posts.length; index += 1) {
      virtual.bottomHeight += postVirtualHeight(feed, index);
    }
  } else {
    for (let index = previousTotal; index < feed.posts.length; index += 1) {
      virtual.bottomHeight += postVirtualHeight(feed, index);
    }
  }

  const overflow = virtual.end - virtual.start - VIRTUAL_POST_LIMIT;
  if (overflow > 0) trimVirtualWindowFromTop(feed, overflow);
  updateVirtualSpacers(feed);
  scheduleVirtualWindowCheck();
}

async function loadPosts(tab = state.activeTab, {
  reset = true,
  signal = null,
  limit = FEED_PAGE_SIZE,
  preserveVisible = false,
} = {}) {
  if (!POST_FEED_TABS.has(tab)) return;
  if (reset && state.activeTab === tab) clearFeedReplyReturnNavigation();
  const feed = state.feeds[tab];
  // A fresh scope (channel, search or tab) must stop after its first feed page.
  // page. Otherwise the load-more check can run between the response and the
  // next paint and immediately start another page, which is especially
  // expensive while switching away from a restored channel on mobile.
  if (reset) feed.autoLoadArmed = false;
  const cacheKey = currentFeedCacheKey();
  if (!reset && feed.cacheKey !== cacheKey) reset = true;
  const skeletonReset = reset && !signal && !preserveVisible;
  const deferredReset = reset && (Boolean(signal) || preserveVisible);
  if (reset && !deferredReset) {
    feed.generation += 1;
    feed.posts = [];
    feed.cursor = null;
    feed.hasMore = true;
    feed.loading = false;
    feed.cacheKey = cacheKey;
    feed.cacheReady = false;
    feed.excludedCount = 0;
    if (state.activeTab === tab) {
      updateSettingsBanCount();
      stopViewTracking();
      resetVirtualFeed(feed);
      showInitialFeedSkeleton(tab);
      startViewTracking();
    } else {
      feed.virtual = createVirtualFeedState();
    }
  }
  if (feed.loading || (!reset && !feed.hasMore)) return;

  let generation = feed.generation;
  const showBottomLoader = !reset;
  feed.loading = true;
  if (showBottomLoader) feedSentinel.classList.add("loading");
  try {
    const basePath = {
      all: "/api/posts/all",
      new: "/api/posts/new",
      channel_favorites: "/api/posts/channel-favorites",
      bookmarks: "/api/posts/favorites",
    }[tab];
    const parameters = new URLSearchParams({ limit: String(limit) });
    if (!reset && feed.cursor) parameters.set("cursor", feed.cursor);
    appendFeedFilters(parameters);
    const previousCursor = feed.cursor;
    const page = await api(`${basePath}?${parameters}`, { signal });
    if (signal?.aborted) return;
    if (generation !== feed.generation) return;

    if (deferredReset) {
      feed.generation += 1;
      generation = feed.generation;
      feed.posts = [];
      feed.cursor = null;
      feed.hasMore = true;
      feed.cacheKey = cacheKey;
      feed.cacheReady = false;
      feed.excludedCount = 0;
      if (state.activeTab === tab) {
        updateSettingsBanCount();
        stopViewTracking();
        resetVirtualFeed(feed);
        startViewTracking();
      } else {
        feed.virtual = createVirtualFeedState();
      }
    }

    const existingIds = new Set(feed.posts.map((post) => post.id));
    const freshItems = page.items.filter((post) => !existingIds.has(post.id));
    const responseCursor = page.next_cursor || null;
    const hasRemoteOlder = Boolean(page.has_remote_older);
    const continuationCursor = page.continuation_cursor || responseCursor || previousCursor || null;
    const madeProgress = freshItems.length > 0
      || Boolean(responseCursor && responseCursor !== previousCursor);
    feed.posts.push(...freshItems);
    feed.cursor = responseCursor || (hasRemoteOlder ? continuationCursor : null);
    feed.hasMore = Boolean(responseCursor || hasRemoteOlder) && madeProgress;
    feed.cacheKey = cacheKey;
    feed.cacheReady = true;
    if (Object.prototype.hasOwnProperty.call(page, "excluded_count")) {
      feed.excludedCount = Math.max(0, Number(page.excluded_count) || 0);
    }
    if (state.activeTab === tab) updateSettingsBanCount();

    if (state.activeTab === tab && !holdInitialFeedSkeleton) {
      if (skeletonReset) clearInitialPostSkeleton(tab);
      statusBox.classList.add("hidden");
      appendPosts(freshItems);
      if (!feed.posts.length) showEmptyFeed(tab);
    }
  } catch (error) {
    if (skeletonReset && !holdInitialFeedSkeleton) clearInitialPostSkeleton(tab);
    if (error?.name === "AbortError") return;
    if (state.activeTab === tab) {
      statusBox.classList.remove("status-loading");
      statusBox.textContent = error.message;
      statusBox.classList.remove("hidden");
    }
  } finally {
    if (generation === feed.generation) feed.loading = false;
    if (showBottomLoader) feedSentinel.classList.remove("loading");
    rearmLoadMoreTrigger();
  }
}

function renderCachedFeedStart(tab) {
  const feed = state.feeds[tab];
  if (!feed?.cacheReady || feed.cacheKey !== currentFeedCacheKey()) return false;
  const previousVirtual = feed.virtual;
  const hasSavedWindow = Number.isInteger(previousVirtual?.start)
    && Number.isInteger(previousVirtual?.end)
    && previousVirtual.end > previousVirtual.start;
  const start = hasSavedWindow
    ? Math.min(previousVirtual.start, Math.max(0, feed.posts.length - 1))
    : 0;
  const end = hasSavedWindow
    ? Math.min(feed.posts.length, Math.max(start, previousVirtual.end))
    : Math.min(feed.posts.length, VIRTUAL_POST_LIMIT);
  clearInitialPostSkeleton();
  stopViewTracking();
  resetVirtualFeed(feed);
  const virtual = ensureVirtualFeedState(feed);
  if (previousVirtual) {
    virtual.heights = previousVirtual.heights;
    virtual.estimatedHeight = previousVirtual.estimatedHeight;
  }
  virtual.start = start;
  virtual.end = end;
  virtual.topHeight = hasSavedWindow ? previousVirtual.topHeight : 0;
  virtual.bottomHeight = hasSavedWindow
    ? previousVirtual.bottomHeight
    : Math.max(0, feed.posts.length - end) * virtual.estimatedHeight;
  const { bottom } = virtualSpacers();
  insertVirtualRange(feed, start, end, bottom);
  updateVirtualSpacers(feed);
  statusBox.classList.add("hidden");
  startViewTracking();
  scheduleVirtualWindowCheck();
  if (!feed.posts.length) showEmptyFeed(tab);
  return true;
}

function updateChannelStripNavigation() {
  const maxScroll = Math.max(0, channelStrip.scrollWidth - channelStrip.clientWidth);
  const canScroll = maxScroll > 2;
  channelStripSection.classList.toggle(
    "can-scroll-left",
    canScroll && channelStrip.scrollLeft > 2,
  );
  channelStripSection.classList.toggle(
    "can-scroll-right",
    canScroll && channelStrip.scrollLeft < maxScroll - 2,
  );
}

async function loadChannels(options = {}) {
  const parameters = new URLSearchParams();
  if (state.bannedWords.length) parameters.set("exclude_words", state.bannedWords.join(","));
  const channelsPath = parameters.size ? `/api/channels?${parameters}` : "/api/channels";
  const channels = await api(channelsPath, options);
  if (options.signal?.aborted) return;
  state.channels = channels;
  state.channelIdsByUsername = new Map(
    channels.map((channel) => [channel.username.toLowerCase(), channel.id]),
  );
  const validChannelIds = new Set(channels.map((channel) => channel.id));
  const visibleChannelIds = new Set(
    channels.filter((channel) => !channel.is_ignored).map((channel) => channel.id),
  );
  const storedChannelCount = state.filterChannelIds.size;
  state.filterChannelIds = new Set(
    [...state.filterChannelIds].filter((channelId) => visibleChannelIds.has(channelId)),
  );
  if (state.filterChannelIds.size !== storedChannelCount) persistFilterState();
  if (state.selectedChannelId && !validChannelIds.has(state.selectedChannelId)) {
    state.selectedChannelId = null;
    persistFeedSession();
  }
  const selectedChannels = new Set(activeChannelIds());
  updateFilterButton();
  const list = document.querySelector("#channelStrip");
  const previousScrollLeft = list.scrollLeft;
  clearInitialChannelSkeleton();
  destroyTelegramEmojiAnimations(list);
  list.replaceChildren();

  for (const channel of channels) {
    const row = document.createElement("div");
    const isSelected = selectedChannels.has(channel.id);
    const isExclusive = state.selectedChannelId === channel.id;
    const isRefreshing = channelFeedRefresh?.channelId === channel.id;
    const hasNew = Boolean(channel.new_count) && !channel.is_ignored;
    row.className = `channel-bubble${hasNew ? " has-new" : ""}${isSelected ? " selected" : ""}${isRefreshing ? " channel-refreshing" : ""}${channel.is_favorite ? " is-channel-favorite" : ""}${channel.is_ignored ? " is-channel-ignored" : ""}`;
    row.dataset.channelId = String(channel.id);
    row.dataset.channelTitle = String(channel.title || channel.username || "паблика");
    row.dataset.channelExclusive = isExclusive ? "true" : "false";
    row.role = "button";
    row.tabIndex = 0;
    row.setAttribute("aria-busy", isRefreshing ? "true" : "false");
    row.title = isExclusive
      ? (isRefreshing
        ? `Обновляется «${channel.title}». Двойное нажатие отменит обновление`
        : `Открыта лента «${channel.title}». Двойное нажатие обновит её`)
      : `Показать посты «${channel.title}»`;

    const avatarWrap = document.createElement("span");
    avatarWrap.className = "channel-avatar-wrap";

    let avatar;
    if (channel.avatar_url) {
      avatar = document.createElement("img");
      avatar.src = channel.avatar_url;
      avatar.referrerPolicy = "no-referrer";
    } else {
      avatar = document.createElement("span");
      avatar.textContent = channel.title.slice(0, 2).toUpperCase();
    }
    avatar.className = "channel-bubble-avatar";
    avatarWrap.append(avatar);
    const refreshIndicator = document.createElement("span");
    refreshIndicator.className = "channel-refresh-indicator";
    refreshIndicator.setAttribute("aria-hidden", "true");
    avatarWrap.append(refreshIndicator);
    if (channel.is_ignored) {
      const ignoredMarker = document.createElement("span");
      ignoredMarker.className = "channel-ignore-marker";
      ignoredMarker.setAttribute("aria-label", "Канал игнорируется");
      ignoredMarker.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.4 3.4 20.6 20.6"/><path d="M10.7 5.1A10.9 10.9 0 0 1 21 12s-3.2 5.7-9 5.7a9.6 9.6 0 0 1-3.2-.6"/><path d="M6.2 6.2C4.1 7.6 3 9.8 3 12c0 0 3.2 5.7 9 5.7 1.2 0 2.3-.2 3.3-.6"/><path d="M9.8 9.8a3.1 3.1 0 0 0 4.4 4.4"/></svg>';
      avatarWrap.append(ignoredMarker);
    }

    let newBadge = null;
    if (hasNew) {
      const badge = document.createElement("span");
      badge.className = "channel-new-badge";
      badge.textContent = channel.new_count > 99 ? "99+" : channel.new_count;
      newBadge = badge;
    }

    const name = document.createElement("span");
    name.className = "channel-bubble-name";
    renderTelegramIdentityName(name, channel.title, channel);

    let favoriteMarker = null;
    if (channel.is_favorite) {
      favoriteMarker = document.createElement("span");
      favoriteMarker.className = "channel-favorite-marker";
      favoriteMarker.title = "В избранном";
      favoriteMarker.setAttribute("aria-label", `Канал «${channel.title}» в избранном`);
      favoriteMarker.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3.8 2.55 5.16 5.7.83-4.12 4.01.97 5.67L12 16.78l-5.1 2.67.97-5.67-4.12-4.01 5.7-.83L12 3.8Z"/></svg>';
    }
    const selectChannel = async () => {
      if (isExclusive) return;
      state.activeTab = "all";
      state.selectedChannelId = channel.id;
      state.filterChannelIds.clear();
      state.mediaFilters.clear();
      state.searchQuery = "";
      filterSearch.value = "";
      syncFilterSearchSubmitState();
      filterSearch.blur();
      closeMoreMenu();
      persistFilterState();
      persistFeedSession();
      scrollFeedToStart(state.activeTab);
      updateFilterButton();
      updateFeedTabAppearance();
      if (POST_FEED_TABS.has(state.activeTab)) {
        await Promise.all([
          loadChannels(),
          loadPosts(state.activeTab, { reset: true }),
        ]);
      } else {
        await loadChannels();
        renderStoredComments(state.activeTab);
      }
      updateFeedTabAppearance();
      rearmLoadMoreTrigger();
    };
    row.addEventListener("click", (event) => {
      if (performance.now() < suppressChannelSelectionUntil) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (isExclusive) return;
      if (!commentsBackdrop.classList.contains("hidden")) {
        closeComments({ afterClose: () => void selectChannel() });
        return;
      }
      void selectChannel();
    });
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        if (isExclusive) return;
        if (!commentsBackdrop.classList.contains("hidden")) {
          closeComments({ afterClose: () => void selectChannel() });
          return;
        }
        void selectChannel();
      }
    });
    row.addEventListener("pointerup", (event) => {
      if (!event.target.closest(".channel-avatar-wrap")) return;
      if (event.pointerType === "mouse" && event.button !== 0) return;
      const now = performance.now();
      const previous = channelAvatarDoubleTaps.get(channel.id);
      const currentTap = {
        time: now,
        x: event.clientX,
        y: event.clientY,
        pointerType: event.pointerType,
      };
      if (
        previous
        && previous.pointerType === currentTap.pointerType
        && now - previous.time <= 360
        && Math.hypot(event.clientX - previous.x, event.clientY - previous.y) <= 28
      ) {
        channelAvatarDoubleTaps.delete(channel.id);
        suppressChannelSelectionUntil = now + 450;
        event.preventDefault();
        event.stopPropagation();
        void toggleChannelFeedRefresh(channel);
        return;
      }
      channelAvatarDoubleTaps.set(channel.id, currentTap);
      window.setTimeout(() => {
        if (channelAvatarDoubleTaps.get(channel.id) === currentTap) {
          channelAvatarDoubleTaps.delete(channel.id);
        }
      }, 380);
    });
    addChannelLongPressMenu(row, channel);
    row.append(avatarWrap, name);
    if (newBadge) row.append(newBadge);
    if (favoriteMarker) row.append(favoriteMarker);
    list.append(row);
  }

  list.scrollLeft = previousScrollLeft;
  requestAnimationFrame(updateChannelStripNavigation);
}

function stopViewTracking() {
  if (viewObserver) viewObserver.disconnect();
  viewObserver = null;
  for (const timer of viewTimers.values()) clearTimeout(timer);
  viewTimers.clear();
}

function scheduleMetadataRefresh() {
  clearTimeout(metadataRefreshTimer);
  metadataRefreshTimer = setTimeout(async () => {
    try {
      await loadChannels();
    } catch (_) {}
  }, 350);
}

async function markPostViewed(card) {
  const postId = Number(card.dataset.postId);
  if (!postId || card.dataset.viewed === "true") return;
  card.dataset.viewed = "true";
  viewObserver?.unobserve(card);
  try {
    const result = await api(`/api/posts/${postId}/view`, { method: "POST" });
    for (const feed of Object.values(state.feeds)) {
      const post = feed.posts.find((item) => item.id === postId);
      if (post) post.viewed_at = result.viewed_at;
    }
    card.dataset.unread = "false";
    scheduleMetadataRefresh();
  } catch (_) {
    card.dataset.viewed = "false";
    viewObserver?.observe(card);
  }
}

function startViewTracking() {
  if (!["all", "new", "channel_favorites"].includes(state.activeTab) || !("IntersectionObserver" in window)) return;
  if (viewObserver) return;
  viewObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const card = entry.target;
      const postId = card.dataset.postId;
      if (entry.isIntersecting) {
        if (!viewTimers.has(postId)) {
          const timer = setTimeout(() => {
            viewTimers.delete(postId);
            markPostViewed(card);
          }, 650);
          viewTimers.set(postId, timer);
        }
      } else if (viewTimers.has(postId)) {
        clearTimeout(viewTimers.get(postId));
        viewTimers.delete(postId);
      }
    }
  }, { rootMargin: "-15% 0px -15% 0px", threshold: 0.01 });
}

function observePostCards(cards) {
  if (!["all", "new", "channel_favorites"].includes(state.activeTab)) return;
  startViewTracking();
  cards
    .filter((card) => card.dataset.unread === "true")
    .forEach((card) => viewObserver?.observe(card));
}

async function removeChannel(channel) {
  if (!confirm(`Удалить «${channel.title}» и его посты из ленты?`)) return;
  try {
    await api(`/api/channels/${channel.id}`, { method: "DELETE" });
    if (state.selectedChannelId === channel.id) {
      state.selectedChannelId = null;
    }
    state.filterChannelIds.delete(channel.id);
    persistFilterState();
    updateFilterButton();
    await Promise.all([loadChannels(), loadPosts()]);
  } catch (error) {
    alert(error.message);
  }
}

function closeChannelContextMenu() {
  channelContextMenu.classList.add("hidden");
  clearClosedMenuStyles(channelContextMenu, ["left", "top"]);
  channelContextChannel = null;
}

function closePostContextMenu() {
  postContextMenu.classList.add("hidden");
  clearClosedMenuStyles(postContextMenu, ["left", "top", "visibility"]);
  postContextTarget = null;
}

function openPostContextMenu(post, card, clientX, clientY, { discussionUrl = "" } = {}) {
  closeChannelContextMenu();
  const isDiscussionMenu = Boolean(discussionUrl);
  postContextTarget = { post, card, discussionUrl };
  postContextMenu.setAttribute("aria-label", isDiscussionMenu ? "Действия с обсуждением" : "Действия с постом");
  postContextCopyDiscussion.classList.toggle("hidden", !isDiscussionMenu);
  postContextCopyLink.classList.toggle("hidden", isDiscussionMenu);
  postContextFavorite.classList.toggle("hidden", isDiscussionMenu);
  postContextHide.classList.toggle("hidden", isDiscussionMenu);
  if (!isDiscussionMenu) {
    const isFavorite = Boolean(post?.is_favorite);
    updateFavoriteButton(postContextFavorite, isFavorite);
    postContextFavoriteTitle.textContent = isFavorite ? "Убрать из закладок" : "Добавить в закладки";
    postContextFavoriteHint.textContent = isFavorite ? "Удалить публикацию из сохранённых" : "Сохранить публикацию";
  }
  postContextMenu.classList.remove("hidden");
  postContextMenu.style.visibility = "hidden";
  const menuBox = postContextMenu.getBoundingClientRect();
  const viewport = visibleViewportBounds();
  const margin = 8;
  const left = Math.min(
    viewport.right - menuBox.width - margin,
    Math.max(viewport.left + margin, clientX),
  );
  const top = Math.min(
    viewport.bottom - menuBox.height - margin,
    Math.max(viewport.top + margin, clientY),
  );
  postContextMenu.style.left = `${Math.round(left)}px`;
  postContextMenu.style.top = `${Math.round(top)}px`;
  postContextMenu.style.visibility = "";
}

function dismissPostHideUndo() {
  clearTimeout(postHideUndoTimer);
  clearInterval(postHideUndoInterval);
  postHideUndoTimer = null;
  postHideUndoInterval = null;
  pendingHiddenPostUndo = null;
  postHideUndo.classList.remove("visible");
}

function showPostHideUndo(snapshot) {
  dismissPostHideUndo();
  pendingHiddenPostUndo = snapshot;
  const deadline = Date.now() + 5000;
  const updateSeconds = () => {
    postHideUndoSeconds.textContent = String(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
  };
  updateSeconds();
  postHideUndo.classList.add("visible");
  postHideUndoInterval = setInterval(updateSeconds, 150);
  postHideUndoTimer = setTimeout(dismissPostHideUndo, 5000);
}

async function hidePostFromFeed(target) {
  const postId = Number(target?.post?.id);
  if (!postId) return;
  const snapshot = hiddenPostSnapshot(postId);
  if (!snapshot.entries.length) return;
  await api(`/api/posts/${postId}/hidden`, { method: "POST" });
  const renderedCard = postList.querySelector(`.post-card[data-post-id="${postId}"]`);
  await collapseHiddenPostCard(renderedCard);
  removeHiddenPostFromCachedFeeds(snapshot, renderedCard);
  showPostHideUndo(snapshot);
}

async function undoLastHiddenPost() {
  const snapshot = pendingHiddenPostUndo;
  if (!snapshot) return;
  dismissPostHideUndo();
  postHideUndoButton.disabled = true;
  try {
    await api(`/api/posts/${snapshot.postId}/hidden`, { method: "DELETE" });
    await restoreHiddenPostToCachedFeeds(snapshot);
    showToast("Пост возвращён");
  } catch (error) {
    showToast(error.message || "Не удалось вернуть пост");
  } finally {
    postHideUndoButton.disabled = false;
  }
}

async function openChannelNewPosts(channel) {
  if (!channel?.id) return;
  state.activeTab = "new";
  state.selectedChannelId = Number(channel.id);
  state.filterChannelIds.clear();
  state.mediaFilters.clear();
  state.searchQuery = "";
  filterSearch.value = "";
  syncFilterSearchSubmitState();
  persistFilterState();
  persistFeedSession();
  updateFeedTabAppearance();
  await loadPosts("new", { reset: true });
  rearmLoadMoreTrigger();
}

function openChannelContextMenu(channel, anchor) {
  closePostContextMenu();
  const resolvedChannel = state.channels.find((item) => item.id === channel.id) || channel;
  if (
    !channelContextMenu.classList.contains("hidden")
    && channelContextChannel?.id === resolvedChannel.id
  ) {
    closeChannelContextMenu();
    return;
  }
  channelContextChannel = resolvedChannel;
  const isFavorite = Boolean(channelContextChannel.is_favorite);
  const favoriteTitle = isFavorite ? "Убрать из избранного" : "Добавить в избранное";
  const favoriteHint = isFavorite
    ? "Вернуть канал в обычный список"
    : "Показывать канал в начале списка";
  const isIgnored = Boolean(channelContextChannel.is_ignored);
  const ignoreTitle = isIgnored ? "Убрать игнор канала" : "Игнор канала";
  const ignoreHint = isIgnored
    ? "Снова показывать посты этого канала"
    : "Не показывать посты этого канала";
  channelContextFavorite.querySelector("strong").textContent = favoriteTitle;
  channelContextFavorite.querySelector(".menu-card-copy small").textContent = favoriteHint;
  channelContextIgnore.querySelector("strong").textContent = ignoreTitle;
  channelContextIgnore.querySelector(".menu-card-copy small").textContent = ignoreHint;
  const channelNewCount = Number(channelContextChannel.new_count || 0);
  channelContextNew.querySelector(".menu-card-copy small").textContent = channelNewCount
    ? `Непрочитанных: ${channelNewCount}`
    : "Новых постов пока нет";
  channelContextNew.setAttribute("aria-label", `Новые посты канала «${channelContextChannel.title}»`);
  channelContextOpen.setAttribute("aria-label", `Открыть канал «${channelContextChannel.title}» в Telegram`);
  channelContextOpen.disabled = !channelContextChannel.username;
  channelContextFavorite.setAttribute("aria-label", `${favoriteTitle}: «${channelContextChannel.title}»`);
  channelContextIgnore.setAttribute("aria-label", `${ignoreTitle}: «${channelContextChannel.title}»`);
  channelContextRemove.setAttribute("aria-label", `Удалить канал «${channelContextChannel.title}»`);

  channelContextMenu.classList.remove("hidden");
  channelContextMenu.style.visibility = "hidden";
  const titleAnchor = anchor.closest(".post-header")?.querySelector(".channel-title");
  const anchorBox = (titleAnchor || anchor).getBoundingClientRect();
  const menuBox = channelContextMenu.getBoundingClientRect();
  const viewport = visibleViewportBounds();
  const margin = 8;
  const preferredLeft = anchorBox.left;
  const left = Math.min(
    viewport.right - menuBox.width - margin,
    Math.max(viewport.left + margin, preferredLeft),
  );
  const fitsBelow = anchorBox.bottom + menuBox.height + margin <= viewport.bottom;
  const top = fitsBelow
    ? anchorBox.bottom + 6
    : Math.max(viewport.top + margin, anchorBox.top - menuBox.height - 6);
  channelContextMenu.style.left = `${Math.round(left)}px`;
  channelContextMenu.style.top = `${Math.round(top)}px`;
  channelContextMenu.style.visibility = "";
}

async function toggleChannelFavorite(channel) {
  const result = await api(`/api/channels/${channel.id}/favorite`, { method: "POST" });
  for (const storedChannel of state.channels) {
    if (storedChannel.id === channel.id) storedChannel.is_favorite = result.is_favorite;
  }
  for (const feed of Object.values(state.feeds)) {
    for (const post of feed.posts) {
      if (post.channel?.id === channel.id) post.channel.is_favorite = result.is_favorite;
    }
  }
  document.querySelectorAll(`.avatar-link[data-channel-id="${channel.id}"]`).forEach((avatarLink) => {
    avatarLink.querySelector(".post-avatar-favorite-marker")?.remove();
    if (!result.is_favorite) return;
    const marker = document.createElement("span");
    marker.className = "post-avatar-favorite-marker";
    marker.setAttribute("aria-label", "Канал в избранном");
    marker.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3.8 2.55 5.16 5.7.83-4.12 4.01.97 5.67L12 16.78l-5.1 2.67.97-5.67-4.12-4.01 5.7-.83L12 3.8Z"/></svg>';
    avatarLink.append(marker);
  });
  showToast(result.is_favorite ? "Канал добавлен в избранное" : "Канал убран из избранного");
  await loadChannels();
  channelStrip.scrollTo({ left: 0, behavior: "auto" });
}

async function toggleChannelIgnore(channel) {
  const result = await api(`/api/channels/${channel.id}/ignore`, { method: "POST" });
  const isIgnored = Boolean(result.is_ignored);
  for (const storedChannel of state.channels) {
    if (storedChannel.id === channel.id) storedChannel.is_ignored = isIgnored;
  }
  for (const feed of Object.values(state.feeds)) {
    for (const post of feed.posts) {
      if (post.channel?.id === channel.id) post.channel.is_ignored = isIgnored;
    }
  }
  if (isIgnored) {
    if (state.selectedChannelId === channel.id) {
      state.selectedChannelId = null;
    }
    state.filterChannelIds.delete(channel.id);
    persistFilterState();
    persistFeedSession();
    updateFilterButton();
  }
  showToast(isIgnored ? "Канал скрыт из ленты" : "Канал снова показывается в ленте");
  await loadChannels();
  if (POST_FEED_TABS.has(state.activeTab)) {
    await loadPosts(state.activeTab, { reset: true });
    rearmLoadMoreTrigger();
  }
}

function addChannelLongPressMenu(row, channel) {
  let pointerId = null;
  let startX = 0;
  let startY = 0;
  let longPressOpened = false;
  let suppressNativeContextUntil = 0;

  const cancelLongPress = () => {
    clearTimeout(channelLongPressTimer);
    channelLongPressTimer = null;
  };

  row.addEventListener("pointerdown", (event) => {
    if (event.pointerType !== "touch" || event.button !== 0) return;
    pointerId = event.pointerId;
    startX = event.clientX;
    startY = event.clientY;
    longPressOpened = false;
    cancelLongPress();
    channelLongPressTimer = setTimeout(() => {
      channelLongPressTimer = null;
      longPressOpened = true;
      navigator.vibrate?.(8);
      openChannelContextMenu(channel, row);
    }, 520);
  });
  row.addEventListener("pointermove", (event) => {
    if (event.pointerId !== pointerId) return;
    if (Math.hypot(event.clientX - startX, event.clientY - startY) > 12) cancelLongPress();
  });
  for (const eventName of ["pointerup", "pointercancel", "lostpointercapture"]) {
    row.addEventListener(eventName, (event) => {
      if (event.pointerId !== pointerId) return;
      if (longPressOpened) {
        // The synthetic click comes only after the finger is lifted.  Start
        // suppressing it here rather than when the hold originally fired.
        suppressChannelSelectionUntil = performance.now() + 750;
        suppressNativeContextUntil = performance.now() + 900;
        event.preventDefault();
      }
      cancelLongPress();
      pointerId = null;
      longPressOpened = false;
    });
  }
  row.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    if (longPressOpened || performance.now() < suppressNativeContextUntil) {
      suppressChannelSelectionUntil = performance.now() + 750;
      return;
    }
    suppressChannelSelectionUntil = performance.now() + 800;
    openChannelContextMenu(channel, row);
  });
}

function openModal({ focusChannel = true, mode = "channels" } = {}) {
  const dialog = modalBackdrop.querySelector(".modal");
  dialog.dataset.mode = mode;
  dialog.setAttribute("aria-label", mode === "auth" ? "Авторизация в Telegram" : "Добавление каналов");
  if (mode === "auth") telegramAuthPanel.classList.add("hidden");
  modalBackdrop.classList.remove("hidden");
  formError.classList.add("hidden");
  if (focusChannel) setTimeout(() => channelUrlInput.focus(), 50);
  refreshTelegramAuthStatus();
}

function closeModal() {
  modalBackdrop.classList.add("hidden");
  document.querySelector("#addChannelForm").reset();
  formError.classList.add("hidden");
}

function setTelegramAuthHint(message) {
  telegramAuthHint.textContent = message;
}

function setTelegramAuthControls({ sending = false, verifying = false } = {}) {
  telegramAuthSendCode.disabled = sending;
  telegramAuthVerify.disabled = verifying;
  telegramAuthSendCode.textContent = sending ? "Запрашиваем код…" : "Получить код";
  telegramAuthVerify.textContent = verifying ? "Проверяем…" : "Подтвердить вход";
}

function applyTelegramAuthStatus(status) {
  const authorized = Boolean(status?.authorized);
  const account = status?.account;
  const accountName = account?.name || "Telegram аккаунт";
  telegramLoginButton.classList.toggle("hidden", authorized);
  telegramLoginButton.classList.toggle("is-authorized", false);
  telegramLoginButtonText.textContent = "Авторизоваться в Telegram";
  telegramAccountSummary.classList.toggle("hidden", !authorized);
  telegramAccountName.textContent = accountName;
  if (commentsComposerAccount) {
    const avatarUrl = account?.avatar_url || "";
    const initials = accountName.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase() || "T";
    commentsComposerAccount.classList.toggle("hidden", !authorized);
    commentsComposerAccount.title = authorized ? accountName : "Telegram аккаунт";
    commentsComposerAccountFallback.textContent = initials;
    commentsComposerAccountAvatar.classList.toggle("hidden", !avatarUrl);
    commentsComposerAccountFallback.classList.toggle("hidden", Boolean(avatarUrl));
    if (avatarUrl && commentsComposerAccountAvatar.dataset.source !== avatarUrl) {
      commentsComposerAccountAvatar.dataset.source = avatarUrl;
      commentsComposerAccountAvatar.src = avatarUrl;
    }
    commentsComposerAccountAvatar.onerror = () => {
      commentsComposerAccountAvatar.classList.add("hidden");
      commentsComposerAccountFallback.classList.remove("hidden");
    };
  }
  if (moreMenuAuthTitle) {
    moreMenuAuthTitle.textContent = "Телеграмм аккаунт";
  }
  telegramAuthLogout.classList.toggle("hidden", !authorized);
  telegramAuthPanel.classList.toggle("is-authorized", authorized);
  telegramAuthPhone.disabled = authorized;
  telegramAuthSendCode.classList.toggle("hidden", authorized);
  if (authorized) {
    telegramAuthCodeBlock.classList.add("hidden");
    telegramAuthHint.classList.add("hidden");
    telegramAuthPanel.classList.remove("hidden");
  } else {
    telegramAuthHint.classList.remove("hidden");
    telegramAuthPhone.disabled = false;
    if (!telegramAuthCodeBlock.classList.contains("hidden")) {
      setTelegramAuthHint("Код отправлен в Telegram. Введи его ниже.");
    }
  }
}

async function refreshTelegramAuthStatus(attempt = 0) {
  if (telegramAuthRetryTimer !== null) {
    clearTimeout(telegramAuthRetryTimer);
    telegramAuthRetryTimer = null;
  }
  try {
    const status = await api("/api/telegram/auth");
    applyTelegramAuthStatus(status);
    if (!status.configured) setTelegramAuthHint(status.detail || "Не настроен Telegram API.");
  } catch (_) {
    if (attempt < 2) {
      telegramAuthRetryTimer = window.setTimeout(() => {
        telegramAuthRetryTimer = null;
        void refreshTelegramAuthStatus(attempt + 1);
      }, 650 * (attempt + 1));
      return;
    }
    telegramLoginButton.classList.remove("hidden");
    telegramLoginButtonText.textContent = "Авторизоваться в Telegram";
    telegramAccountSummary.classList.add("hidden");
    commentsComposerAccount?.classList.add("hidden");
    if (moreMenuAuthTitle) {
      moreMenuAuthTitle.textContent = "Телеграмм аккаунт";
    }
  }
}

function openTelegramAuthPanel() {
  const willOpen = telegramAuthPanel.classList.contains("hidden");
  telegramAuthPanel.classList.toggle("hidden", !willOpen);
  if (willOpen) {
    refreshTelegramAuthStatus();
    setTimeout(() => {
      if (!telegramAuthPhone.disabled) telegramAuthPhone.focus();
    }, 50);
  }
}

function closeBatchSummary() {
  batchSummaryBackdrop.classList.add("hidden");
}

function showBatchSummary(result) {
  const added = Number(result.added) || 0;
  const duplicates = Number(result.duplicates) || 0;
  const failed = Number(result.failed) || 0;
  batchSummaryAdded.textContent = String(added);
  batchSummaryDuplicates.textContent = String(duplicates);
  batchSummaryFailed.classList.toggle("hidden", failed === 0);
  batchSummaryFailed.querySelector("b").textContent = String(failed);
  batchSummaryBackdrop.classList.remove("hidden");
}

function launchSahurEasterEgg(preactivated = false) {
  if (sahurEasterActive && !preactivated) return;
  sahurEasterActive = true;

  const scene = document.createElement("div");
  scene.className = "sahur-easter";
  scene.setAttribute("aria-hidden", "true");

  const character = document.createElement("img");
  character.className = "sahur-character";
  character.src = "/static/tung-tung-sahur.png";
  character.alt = "";
  character.draggable = false;

  const sound = document.createElement("audio");
  sound.src = "/static/tung-tung-sahur.mp3";
  sound.preload = "auto";
  sound.volume = .85;
  sound.hidden = true;

  const colors = ["#ff9f43", "#ffd166", "#ef476f", "#06d6a0", "#4cc9f0", "#b57cff", "#ffffff"];
  const confetti = document.createDocumentFragment();
  for (let index = 0; index < 90; index += 1) {
    const piece = document.createElement("i");
    piece.className = `sahur-confetti${index % 6 === 0 ? " streamer" : ""}`;
    piece.style.setProperty("--confetti-x", `${Math.random() * 100}vw`);
    piece.style.setProperty("--confetti-drift", `${Math.round(Math.random() * 180 - 90)}px`);
    piece.style.setProperty("--confetti-spin", `${Math.round(Math.random() * 1080 + 360)}deg`);
    piece.style.setProperty("--confetti-delay", `${(Math.random() * 1.15).toFixed(2)}s`);
    piece.style.setProperty("--confetti-duration", `${(2.3 + Math.random() * 1.5).toFixed(2)}s`);
    piece.style.backgroundColor = colors[index % colors.length];
    confetti.append(piece);
  }

  scene.append(confetti, character, sound);
  document.body.append(scene);
  sound.play().catch(() => {});
  window.setTimeout(() => {
    scene.remove();
    sahurEasterActive = false;
  }, 4600);
}

function viewEasterStage(count) {
  if (count >= 20) return 4;
  if (count >= 15) return 3;
  if (count >= 10) return 2;
  if (count >= 5) return 1;
  return 0;
}

function clearViewEasterEffects({ resetCount = false } = {}) {
  window.clearTimeout(viewEasterDecayTimer);
  viewEasterDecayTimer = null;
  if (viewEasterTarget) {
    viewEasterTarget.classList.remove(
      "view-easter-tap",
      "view-easter-stage-1",
      "view-easter-stage-2",
      "view-easter-stage-3",
      "view-easter-stage-4",
    );
  }
  viewEasterTarget = null;
  if (resetCount) viewEasterCount = 0;
}

function setViewEasterStage(target, stage, { tap = true } = {}) {
  if (viewEasterTarget && viewEasterTarget !== target) clearViewEasterEffects();
  viewEasterTarget = target;
  target.classList.remove(
    "view-easter-tap",
    "view-easter-stage-1",
    "view-easter-stage-2",
    "view-easter-stage-3",
    "view-easter-stage-4",
  );
  if (tap) {
    // Restart the small response on every click, including clicks before the
    // first visible stage at five presses.
    void target.offsetWidth;
    target.classList.add("view-easter-tap");
  }
  if (stage > 0) target.classList.add(`view-easter-stage-${stage}`);
}

function scheduleViewEasterCooldown(delay = 1000) {
  window.clearTimeout(viewEasterDecayTimer);
  const coolDown = () => {
    const target = viewEasterTarget;
    if (!target?.isConnected || viewEasterCount <= 0) {
      clearViewEasterEffects({ resetCount: true });
      return;
    }
    viewEasterCount = Math.max(0, viewEasterCount - 1);
    if (viewEasterCount <= 0) {
      clearViewEasterEffects({ resetCount: true });
      return;
    }
    setViewEasterStage(target, viewEasterStage(viewEasterCount), { tap: false });
    viewEasterDecayTimer = window.setTimeout(coolDown, 110);
  };
  viewEasterDecayTimer = window.setTimeout(coolDown, delay);
}

function registerViewEasterClick(target) {
  if (sahurEasterActive) return;
  window.clearTimeout(viewEasterDecayTimer);
  viewEasterDecayTimer = null;
  viewEasterCount += 1;
  const stage = viewEasterStage(viewEasterCount);
  setViewEasterStage(target, stage);

  if (viewEasterCount >= 20) {
    sahurEasterActive = true;
    window.setTimeout(() => {
      launchSahurEasterEgg(true);
    }, 90);
    scheduleViewEasterCooldown(320);
    return;
  }
  scheduleViewEasterCooldown();
}

function moveRefreshIndicator(tab) {
  document.querySelectorAll(".tab.loading").forEach((item) => item.classList.remove("loading"));
  tab.classList.add("loading");
}

function invalidateSyncedFeedCaches(activeTab) {
  for (const [tabName, feed] of Object.entries(state.feeds)) {
    if (!POST_FEED_TABS.has(tabName) || tabName === activeTab) continue;
    // A channel sync changes the contents of every post feed.  Invalidate
    // previews that may already have been visited, otherwise their old
    // two-post cache can hide freshly fetched unread posts.
    feed.generation += 1;
    feed.posts = [];
    feed.cursor = null;
    feed.hasMore = true;
    feed.loading = false;
    feed.virtual = createVirtualFeedState();
    feed.cacheKey = null;
    feed.cacheReady = false;
    feed.excludedCount = 0;
    feed.visited = false;
    feed.autoLoadArmed = true;
  }
}

function updateChannelFeedRefreshAppearance() {
  const refreshingChannelId = channelFeedRefresh?.channelId ?? null;
  document.querySelectorAll(".channel-bubble[data-channel-id]").forEach((row) => {
    const refreshing = Number(row.dataset.channelId) === refreshingChannelId;
    row.classList.toggle("channel-refreshing", refreshing);
    row.setAttribute("aria-busy", refreshing ? "true" : "false");
    const title = row.dataset.channelTitle || "паблика";
    row.title = refreshing
      ? `Обновляется «${title}». Двойное нажатие отменит обновление`
      : (row.dataset.channelExclusive === "true"
        ? `Открыта лента «${title}». Двойное нажатие обновит её`
        : `Показать посты «${title}»`);
  });
}

async function cancelChannelFeedRefresh({ notify = true } = {}) {
  const refresh = channelFeedRefresh;
  if (!refresh) return false;
  channelFeedRefresh = null;
  refresh.controller.abort();
  updateChannelFeedRefreshAppearance();
  if (notify) showToast(`Обновление «${refresh.title}» отменено`);
  try {
    await api(`/api/channels/${refresh.channelId}/sync`, { method: "DELETE" });
  } catch (error) {
    if (error?.status !== 404) console.warn("Не удалось отменить обновление канала", error);
  }
  return true;
}

async function toggleChannelFeedRefresh(channel) {
  const channelId = Number(channel?.id);
  if (!Number.isInteger(channelId) || channelId <= 0) return;
  if (channelFeedRefresh?.channelId === channelId) {
    await cancelChannelFeedRefresh();
    return;
  }
  if (channelFeedRefresh) await cancelChannelFeedRefresh({ notify: false });

  const controller = new AbortController();
  const refresh = {
    channelId,
    title: String(channel.title || channel.username || "паблика"),
    controller,
  };
  channelFeedRefresh = refresh;
  updateChannelFeedRefreshAppearance();
  showToast(`Обновление «${refresh.title}»`);
  try {
    const result = await api(`/api/channels/${channelId}/sync`, {
      method: "POST",
      signal: controller.signal,
    });
    if (controller.signal.aborted || channelFeedRefresh !== refresh || result?.status === "cancelled") return;

    const refreshedTab = state.activeTab;
    invalidateSyncedFeedCaches(refreshedTab);
    if (POST_FEED_TABS.has(refreshedTab)) {
      await Promise.all([
        loadChannels({ signal: controller.signal }),
        loadPosts(refreshedTab, { reset: true, signal: controller.signal }),
      ]);
      rearmLoadMoreTrigger();
    } else {
      await loadChannels({ signal: controller.signal });
    }
    if (!controller.signal.aborted) {
      showToast(`Лента «${refresh.title}» обновлена`);
    }
  } catch (error) {
    if (error?.name !== "AbortError") alert(error.message);
  } finally {
    if (channelFeedRefresh === refresh) {
      channelFeedRefresh = null;
      updateChannelFeedRefreshAppearance();
    }
  }
}

async function refreshActiveFeed(tab) {
  if (feedRefreshRunning) return;
  const controller = new AbortController();
  feedRefreshController = controller;
  feedRefreshRunning = true;
  moveRefreshIndicator(tab);
  showToast("Обновление ленты");
  try {
    await api("/api/sync", { method: "POST", signal: controller.signal });
    if (controller.signal.aborted) return;
    const refreshedTab = state.activeTab;
    invalidateSyncedFeedCaches(refreshedTab);
    await Promise.all([
      loadChannels({ signal: controller.signal }),
      loadPosts(refreshedTab, { reset: true, signal: controller.signal }),
    ]);
    if (!controller.signal.aborted) showToast("Лента обновлена");
  } catch (error) {
    if (error?.name !== "AbortError") alert(error.message);
  } finally {
    if (feedRefreshController === controller) {
      feedRefreshController = null;
      feedRefreshRunning = false;
      document.querySelectorAll(".tab.loading").forEach((item) => item.classList.remove("loading"));
    }
  }
}

function cancelActiveFeedRefresh() {
  if (!feedRefreshRunning) return false;
  feedRefreshController?.abort();
  feedRefreshController = null;
  feedRefreshRunning = false;
  document.querySelectorAll(".tab.loading").forEach((item) => item.classList.remove("loading"));
  showToast("Обновление отменено");
  return true;
}

const tabTouchTaps = new WeakMap();
let lastTabTouchRefreshAt = 0;
function optimizeFeedTabBeforeSwitch(tab) {
  if (!POST_FEED_TABS.has(tab)) return;
  const feed = state.feeds[tab];
  if (!feed?.virtual) return;
  postList.querySelectorAll(".post-card").forEach((card) => {
    const index = Number(card.dataset.feedIndex);
    if (Number.isInteger(index) && feed.posts[index]?.id === Number(card.dataset.postId)) {
      measureVirtualCard(feed, card);
    }
  });
  postList.querySelectorAll("audio, video").forEach((media) => media.pause());
}

async function selectFeedDestination(nextTab, tab, { beforeSelect = null } = {}) {
  if (state.activeTab === nextTab) return;
  clearFeedReplyReturnNavigation();
  optimizeFeedTabBeforeSwitch(state.activeTab);
  beforeSelect?.();
  state.activeTab = nextTab;
  persistFeedSession();
  updateFeedTabAppearance();
  if (feedRefreshRunning) moveRefreshIndicator(tab);
  if (POST_FEED_TABS.has(nextTab)) {
    const feed = state.feeds[nextTab];
    const hasCachedStart = renderCachedFeedStart(nextTab);
    feed.autoLoadArmed = false;
    if (!hasCachedStart || !feed.visited) {
      void loadPosts(nextTab, { reset: true, preserveVisible: hasCachedStart });
      feed.visited = true;
    }
  } else {
    renderStoredComments(nextTab, { limit: FEED_PAGE_SIZE });
  }
  scrollFeedToStart(nextTab);
}

async function selectFeedTab(nextTab, tab) {
  if (!POST_FEED_TABS.has(nextTab)) return;
  if (state.activeTab === nextTab) {
    const scopeChanged = clearAllNewFeedScope();
    if (!scopeChanged) return;
    persistFeedSession();
    await Promise.all([
      loadChannels(),
      loadPosts(nextTab, { reset: true }),
    ]);
    window.scrollTo({ top: 0, behavior: "auto" });
    rearmLoadMoreTrigger();
    return;
  }
  await selectFeedDestination(nextTab, tab, {
    beforeSelect: clearAllNewFeedScope,
  });
}

function refreshTabFromDoubleGesture(tab) {
  if (feedRefreshRunning) {
    cancelActiveFeedRefresh();
    return;
  }
  const tabName = tab?.dataset?.tab;
  if (state.activeTab !== tabName || !["all", "channel_favorites"].includes(tabName)) return;
  void refreshActiveFeed(tab);
}

document.querySelectorAll(".tab[data-tab]").forEach((tab) => {
  tab.addEventListener("click", async () => {
    const nextTab = tab.dataset.tab;
    if (!commentsBackdrop.classList.contains("hidden")) {
      if (state.activeTab === nextTab && !hasScopedFeedSource({ includeMediaFilters: true })) {
        closeComments({ standardClose: true });
        return;
      }
      closeComments({
        afterClose: () => void selectFeedTab(nextTab, tab),
        standardClose: true,
      });
      return;
    }
    await selectFeedTab(nextTab, tab);
  });
  tab.addEventListener("dblclick", (event) => {
    event.preventDefault();
    // Chromium emits a synthetic dblclick after the two touch pointerups.
    // Without this guard the pointer handler starts refresh and dblclick
    // immediately interprets the same gesture as a second command/cancel.
    if (
      event.sourceCapabilities?.firesTouchEvents
      || performance.now() - lastTabTouchRefreshAt < 500
    ) return;
    refreshTabFromDoubleGesture(tab);
  });
  tab.addEventListener("pointerup", (event) => {
    if (event.pointerType !== "touch" || state.activeTab !== tab.dataset.tab) return;
    const now = performance.now();
    const previousTap = tabTouchTaps.get(tab);
    tabTouchTaps.set(tab, { x: event.clientX, y: event.clientY, time: now });
    if (
      previousTap
      && now - previousTap.time <= 330
      && Math.hypot(event.clientX - previousTap.x, event.clientY - previousTap.y) <= 26
    ) {
      tabTouchTaps.delete(tab);
      lastTabTouchRefreshAt = performance.now();
      refreshTabFromDoubleGesture(tab);
    }
  });
});
moreMenuToggle.addEventListener("click", (event) => {
  event.stopPropagation();
  toggleMoreMenu();
});
moreMenu.querySelectorAll("[data-more-tab]").forEach((item) => {
  item.addEventListener("click", () => selectMoreTab(item.dataset.moreTab));
});
settingsToggle.addEventListener("click", (event) => {
  event.stopPropagation();
  toggleSettingsMenu();
});
settingsLanguageToggle?.addEventListener("click", (event) => {
  event.stopPropagation();
  window.feedI18n?.setLanguage(window.feedI18n?.language === "en" ? "ru" : "en");
  syncAppearanceControls();
  placeSettingsMenu();
});
settingsThemeToggle?.addEventListener("click", (event) => {
  event.stopPropagation();
  const rect = settingsThemeToggle.getBoundingClientRect();
  setInterfaceTheme(
    document.documentElement.dataset.theme === "light" ? "dark" : "light",
    { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
  );
});
document.addEventListener("feed-language-change", () => {
  syncAppearanceControls();
  if (cacheStorageState && !cacheDialogBackdrop.classList.contains("hidden")) {
    renderCacheDialog(cacheStorageState);
  }
});
settingsMenu.querySelector("[data-settings-action=\"add-channel\"]").addEventListener("click", () => {
  closeSettingsMenu();
  openModal();
});
settingsMenu.querySelector("[data-settings-action=\"telegram-auth\"]").addEventListener("click", () => {
  closeSettingsMenu();
  openModal({ focusChannel: false, mode: "auth" });
});
settingsMenu.querySelector("[data-settings-action=\"clear-cache\"]").addEventListener("click", openCacheDialog);
cacheDialogCancel.addEventListener("click", closeCacheDialog);
cacheDialogConfirm.addEventListener("click", clearSelectedCache);
cacheDialogBackdrop.addEventListener("click", (event) => {
  if (event.target === cacheDialogBackdrop) closeCacheDialog();
});
document.addEventListener("pointerdown", (event) => {
  if (moreMenu.classList.contains("hidden")) return;
  if (moreMenu.contains(event.target) || moreMenuToggle.contains(event.target)) return;
  closeMoreMenu();
});
telegramLoginButton.addEventListener("click", openTelegramAuthPanel);
telegramAuthSendCode.addEventListener("click", async () => {
  setTelegramAuthControls({ sending: true });
  try {
    const result = await api("/api/telegram/auth/send-code", {
      method: "POST",
      body: JSON.stringify({ phone: telegramAuthPhone.value }),
    });
    telegramAuthPhone.value = result.phone || telegramAuthPhone.value;
    telegramAuthCodeBlock.classList.remove("hidden");
    telegramAuthPasswordBlock.classList.add("hidden");
    telegramAuthPassword.value = "";
    setTelegramAuthHint("Код отправлен в Telegram. Введи его ниже.");
    telegramAuthCode.focus();
  } catch (error) {
    setTelegramAuthHint(error.message);
  } finally {
    setTelegramAuthControls();
  }
});
telegramAuthVerify.addEventListener("click", async () => {
  setTelegramAuthControls({ verifying: true });
  try {
    const result = await api("/api/telegram/auth/verify", {
      method: "POST",
      body: JSON.stringify({
        phone: telegramAuthPhone.value,
        code: telegramAuthCode.value,
        password: telegramAuthPassword.value,
      }),
    });
    if (result.password_required) {
      telegramAuthPasswordBlock.classList.remove("hidden");
      setTelegramAuthHint("Введи пароль двухэтапной проверки Telegram.");
      telegramAuthPassword.focus();
      return;
    }
    applyTelegramAuthStatus(result);
    // Media that Telegram exposes only to an account (for example WebM
    // documents) was rendered as an authorization card before sign-in.
    // Rebuild the visible feed immediately so it becomes a player without a
    // manual page refresh.
    if (result.authorized && POST_FEED_TABS.has(state.activeTab)) {
      await loadPosts(state.activeTab, { reset: true });
    }
    setTelegramAuthHint("Готово: Telegram подключён к этой ленте.");
  } catch (error) {
    setTelegramAuthHint(error.message);
  } finally {
    setTelegramAuthControls();
  }
});
telegramAuthLogout.addEventListener("click", async () => {
  telegramAuthLogout.disabled = true;
  try {
    const result = await api("/api/telegram/auth/logout", { method: "POST" });
    applyTelegramAuthStatus(result);
    telegramAuthCodeBlock.classList.add("hidden");
    telegramAuthPasswordBlock.classList.add("hidden");
    telegramAuthCode.value = "";
    telegramAuthPassword.value = "";
    telegramAuthPanel.classList.add("hidden");
    setTelegramAuthHint("Вход отключён на этом компьютере.");
  } catch (error) {
    setTelegramAuthHint(error.message);
  } finally {
    telegramAuthLogout.disabled = false;
  }
});
telegramAuthCode.addEventListener("keydown", (event) => {
  if (event.key === "Enter") telegramAuthVerify.click();
});
telegramAuthPassword.addEventListener("keydown", (event) => {
  if (event.key === "Enter") telegramAuthVerify.click();
});

document.querySelector("#addChannelForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  addChannelButton.disabled = true;
  addChannelButton.textContent = "Добавляем каналы…";
  formError.classList.add("hidden");
  try {
    const result = await api("/api/channels", {
      method: "POST",
      body: JSON.stringify({ urls: channelUrlInput.value }),
    });
    closeModal();
    if (result.added) {
      state.activeTab = "all";
      persistFeedSession();
      updateFeedTabAppearance();
      await Promise.all([loadChannels(), loadPosts("all")]);
    }
    showBatchSummary(result);
  } catch (error) {
    formError.textContent = error.message;
    formError.classList.remove("hidden");
  } finally {
    addChannelButton.disabled = false;
    addChannelButton.textContent = "Добавить в ленту";
  }
});

filterButton.addEventListener("click", (event) => {
  event.stopPropagation();
  if (filterButton.getAttribute("aria-expanded") === "true") closeFilterMenu();
  else openFilterMenu();
});
commentsBackdrop.addEventListener("click", (event) => {
  if (event.target !== commentsBackdrop) return;
  closeComments();
});

filterReset.addEventListener("click", async () => {
  if (filterSearch.value.trim() !== state.searchQuery) {
    filterSearch.value = state.searchQuery;
    syncFilterSearchSubmitState();
    updateFilterButton();
    filterSearch.focus({ preventScroll: true });
    return;
  }
  filterReset.disabled = true;
  state.selectedChannelId = null;
  state.filterChannelIds.clear();
  state.mediaFilters.clear();
  state.searchQuery = "";
  filterSearch.value = "";
  syncFilterSearchSubmitState();
  persistFilterState();
  updateFilterButton();
  updateFeedTabAppearance();
  try {
    await Promise.all([
      loadChannels(),
      loadPosts(state.activeTab, { reset: true }),
    ]);
    rearmLoadMoreTrigger();
  } finally {
    updateFilterButton();
  }
});

filterSearch.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    applyFilterSearch();
  } else if (event.key === "Escape") {
    event.preventDefault();
    filterSearch.value = state.searchQuery;
    syncFilterSearchSubmitState();
    filterSearch.blur();
  }
});
filterSearch.addEventListener("input", () => {
  syncFilterSearchSubmitState();
  const selectedCount = activeChannelIds().length
    + state.mediaFilters.size
    + (state.searchQuery ? 1 : 0);
  updateFilterResetControl(selectedCount);
  updateFeedTabAppearance();
});
filterSearchIcon.addEventListener("click", (event) => {
  event.preventDefault();
  if (filterSearchIcon.disabled) return;
  applyFilterSearch();
});

filterWordBanButton.addEventListener("click", (event) => {
  event.preventDefault();
  event.stopPropagation();
  openWordBanMenu();
});
wordBanBackdrop.addEventListener("click", (event) => {
  if (event.target === wordBanBackdrop) closeWordBanMenu();
});
wordBanForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  wordBanSave.disabled = true;
  try {
    await saveBannedWords();
  } finally {
    wordBanSave.disabled = false;
  }
});

filterApply.addEventListener("click", async () => {
  filterApply.disabled = true;
  try {
    await applyFilters();
  } finally {
    filterApply.disabled = false;
  }
});

function revealFilterScrollbar() {
  filterMenu.classList.add("scrolling");
  clearTimeout(filterScrollbarHideTimer);
  filterScrollbarHideTimer = setTimeout(() => {
    filterMenu.classList.remove("scrolling");
  }, 850);
}
function revealFilterChannelScrollbar() {
  filterChannelList.classList.add("scrolling");
  clearTimeout(filterChannelScrollbarHideTimer);
  filterChannelScrollbarHideTimer = setTimeout(() => {
    filterChannelList.classList.remove("scrolling");
  }, 850);
}
filterMenu.addEventListener("scroll", revealFilterScrollbar, { passive: true });
filterMenu.addEventListener("wheel", revealFilterScrollbar, { passive: true });
filterChannelList.addEventListener("scroll", revealFilterChannelScrollbar, { passive: true });
filterChannelList.addEventListener("wheel", revealFilterChannelScrollbar, { passive: true });

let dismissedMenuClickDeadline = 0;
let dismissedMenuClickGeneration = 0;

function topOpenDismissibleMenu() {
  const voiceRoot = document.querySelector(".voice-top-player.speed-open");
  const voiceMenu = voiceRoot?.querySelector(".voice-top-speed-popover");
  const voiceToggle = voiceRoot?.querySelector(".voice-top-speed");
  const configurations = [
    {
      open: !viewerSpeedMenu.classList.contains("hidden"),
      menu: viewerSpeedMenu,
      toggle: viewerSpeedToggle,
      close: closeViewerSpeedMenu,
    },
    {
      open: !commentContextMenu.classList.contains("hidden"),
      menu: commentContextMenu,
      close: closeCommentActionMenus,
    },
    {
      open: !commentProfileMenu.classList.contains("hidden"),
      menu: commentProfileMenu,
      close: closeCommentActionMenus,
    },
    {
      open: !commentsSortMenu.classList.contains("hidden"),
      menu: commentsSortMenu,
      toggle: commentsSort,
      close: closeCommentsSortMenu,
    },
    {
      open: !commentsEmojiMenu.classList.contains("hidden"),
      menu: commentsEmojiMenu,
      toggle: commentsEmojiToggle,
      close: closeCommentComposerMenus,
    },
    {
      open: !commentsAttachMenu.classList.contains("hidden"),
      menu: commentsAttachMenu,
      toggle: commentsAttachToggle,
      close: closeCommentComposerMenus,
    },
    {
      open: !postContextMenu.classList.contains("hidden"),
      menu: postContextMenu,
      close: closePostContextMenu,
    },
    {
      open: !channelContextMenu.classList.contains("hidden"),
      menu: channelContextMenu,
      close: closeChannelContextMenu,
    },
    {
      open: !filterMenu.classList.contains("hidden"),
      menu: filterMenu,
      toggle: filterButton,
      close: closeFilterMenu,
    },
    {
      open: !settingsMenu.classList.contains("hidden"),
      menu: settingsMenu,
      toggle: settingsToggle,
      close: closeSettingsMenu,
    },
    {
      open: !moreMenu.classList.contains("hidden"),
      menu: moreMenu,
      toggle: moreMenuToggle,
      close: closeMoreMenu,
    },
    {
      open: Boolean(voiceRoot && voiceMenu),
      menu: voiceMenu,
      toggle: voiceToggle,
      close: () => {
        voiceRoot?.classList.remove("speed-open");
        voiceToggle?.setAttribute("aria-expanded", "false");
      },
    },
  ];
  return configurations.find((configuration) => configuration.open && configuration.menu);
}

// An outside press belongs only to the currently open menu: close it on the
// press and swallow the following click so a control underneath cannot fire.
document.addEventListener("pointerdown", (event) => {
  const active = topOpenDismissibleMenu();
  if (!active) return;
  if (active.menu.contains(event.target) || active.toggle?.contains(event.target)) return;
  const headerControl = event.target.closest?.(
    ".feed-mode-toggle .tab-segment, .feed-mode-toggle .more-toggle, .header-tools-toggle .filter-button, .header-tools-toggle .settings-toggle",
  );
  const headerToolControl = headerControl?.matches?.(
    ".header-tools-toggle .filter-button, .header-tools-toggle .settings-toggle",
  );
  const canSwitchHeaderControl = (
    (
      active.menu === filterMenu
      || active.menu === settingsMenu
      || (active.menu === moreMenu && headerToolControl)
    )
    && headerControl
    && feedStickyHeader?.contains(headerControl)
  );
  if (canSwitchHeaderControl) {
    active.close();
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
  active.close();
  const generation = ++dismissedMenuClickGeneration;
  dismissedMenuClickDeadline = performance.now() + 500;
  setTimeout(() => {
    if (generation === dismissedMenuClickGeneration) dismissedMenuClickDeadline = 0;
  }, 520);
}, true);

document.addEventListener("click", (event) => {
  if (performance.now() > dismissedMenuClickDeadline) return;
  dismissedMenuClickDeadline = 0;
  dismissedMenuClickGeneration += 1;
  event.preventDefault();
  event.stopImmediatePropagation();
}, true);

document.addEventListener("click", (event) => {
  if (
    !filterMenu.classList.contains("hidden")
    && !filterMenu.contains(event.target)
    && !filterButton.contains(event.target)
  ) closeFilterMenu();
  if (
    !commentsSortMenu.classList.contains("hidden")
    && !commentsSortMenu.contains(event.target)
    && !commentsSort.contains(event.target)
  ) closeCommentsSortMenu();
  if (
    !postContextMenu.classList.contains("hidden")
    && !postContextMenu.contains(event.target)
  ) closePostContextMenu();
  if (
    !channelContextMenu.classList.contains("hidden")
    && !channelContextMenu.contains(event.target)
  ) closeChannelContextMenu();
  if (
    (!commentContextMenu.classList.contains("hidden") && !commentContextMenu.contains(event.target))
    || (!commentProfileMenu.classList.contains("hidden") && !commentProfileMenu.contains(event.target))
  ) closeCommentActionMenus();
});

function syncFeedScrollTopButton() {
  const viewport = visibleViewportBounds();
  const reference = postList.querySelector(".post-card") || feedLayout;
  const referenceRect = reference?.getBoundingClientRect();
  if (!referenceRect?.width) return;
  const buttonSize = 42;
  const buttonGap = 10;
  const outsideLeft = referenceRect.right + buttonGap;
  const fitsOutside = outsideLeft + buttonSize <= viewport.right - buttonGap;
  const buttonLeft = fitsOutside
    ? outsideLeft
    : Math.max(viewport.left + buttonGap, referenceRect.right - buttonGap - buttonSize);
  scrollTopButton.style.left = `${Math.round(buttonLeft)}px`;
  scrollTopButton.style.right = "auto";
}

function syncFeedReplyReturnButton() {
  if (!feedReplyReturnButton) return;
  const viewport = visibleViewportBounds();
  const reference = postList.querySelector(".post-card") || feedLayout;
  const referenceRect = reference?.getBoundingClientRect();
  if (!referenceRect?.width) return;
  const buttonSize = 42;
  const buttonGap = 10;
  const outsideLeft = referenceRect.left - buttonGap - buttonSize;
  const fitsOutside = outsideLeft >= viewport.left + buttonGap;
  const buttonLeft = fitsOutside
    ? outsideLeft
    : Math.min(viewport.right - buttonGap - buttonSize, referenceRect.left + buttonGap);
  feedReplyReturnButton.style.left = `${Math.round(buttonLeft)}px`;
  feedReplyReturnButton.style.right = "auto";
}

function updateFeedReplyReturnButton() {
  const navigation = feedReplyReturnNavigation;
  if (!navigation || !feedReplyReturnButton) return;
  syncFeedReplyReturnButton();
  const targetCard = postList.querySelector(`[data-post-id="${Number(navigation.targetPostId)}"]`);
  if (!targetCard) {
    if (navigation.targetWasVisible) clearFeedReplyReturnNavigation();
    return;
  }
  const viewport = visibleViewportBounds();
  const rect = targetCard.getBoundingClientRect();
  const isVisible = rect.bottom > viewport.top && rect.top < viewport.bottom;
  if (isVisible) {
    navigation.targetWasVisible = true;
    feedReplyReturnButton.classList.add("visible");
    return;
  }
  if (navigation.targetWasVisible) clearFeedReplyReturnNavigation();
}

function updateScrollTopButton() {
  if (scrollTopDismissed || scrollTopNudging) return;
  const viewport = visibleViewportBounds();
  const headerRect = feedStickyHeader?.getBoundingClientRect();
  const headerLeftViewport = headerRect
    ? headerRect.bottom <= viewport.top + 0.5
    : window.scrollY > 900;
  scrollTopButton.classList.toggle("visible", headerLeftViewport);
}

function resetCommentsScrollTopButton() {
  clearTimeout(commentsScrollTopDismissTimer);
  commentsScrollTopDismissTimer = null;
  commentsScrollTopDismissed = false;
  commentsScrollTopNudging = false;
  dismissCommentsScrollTopAfterNudge = false;
  commentsScrollTopButton.classList.remove("visible", "nudging", "exiting");
}

function updateCommentsScrollTopButton() {
  if (commentsBackdrop.classList.contains("hidden")) {
    commentsScrollTopButton.classList.remove("visible");
    return;
  }
  syncCommentsViewportLayout();
  if (commentsScrollTopDismissed || commentsScrollTopNudging) return;
  commentsScrollTopButton.classList.toggle("visible", commentsList.scrollTop > 900);
}

scrollTopButton.addEventListener("click", () => {
  dismissScrollTopAfterNudge = true;
  scrollTopNudging = true;
  scrollTopButton.classList.remove("nudging");
  void scrollTopButton.offsetWidth;
  scrollTopButton.classList.add("nudging");
  const feed = state.feeds[state.activeTab];
  if (POST_FEED_TABS.has(state.activeTab) && feed?.posts.length) {
    renderFeedWindowAroundPost(feed, feed.posts[0].id);
    statusBox.classList.add("hidden");
  }
  window.scrollTo({ top: 0, behavior: "auto" });
  scheduleNearbyDeferredMedia();
});

feedReplyReturnButton?.addEventListener("click", returnToReplySourcePost);

scrollTopButton.addEventListener("animationend", (event) => {
  if (event.animationName === "scroll-top-nudge") {
    scrollTopButton.classList.remove("nudging");
    scrollTopNudging = false;
    if (!dismissScrollTopAfterNudge) return;
    dismissScrollTopAfterNudge = false;
    scrollTopDismissed = true;
    scrollTopButton.classList.add("exiting");
    return;
  }

  if (event.animationName === "scroll-top-slide-out") {
    scrollTopButton.classList.remove("exiting", "visible");
    clearTimeout(scrollTopDismissTimer);
    scrollTopDismissTimer = setTimeout(() => {
      scrollTopDismissed = false;
      updateScrollTopButton();
    }, 1000);
  }
});

commentsScrollTopButton.addEventListener("click", () => {
  dismissCommentsScrollTopAfterNudge = true;
  commentsScrollTopNudging = true;
  commentsScrollTopButton.classList.remove("nudging");
  void commentsScrollTopButton.offsetWidth;
  commentsScrollTopButton.classList.add("nudging");
  commentsList.scrollTo({ top: 0, behavior: "auto" });
});

commentsScrollTopButton.addEventListener("animationend", (event) => {
  if (event.animationName === "scroll-top-nudge") {
    commentsScrollTopButton.classList.remove("nudging");
    commentsScrollTopNudging = false;
    if (!dismissCommentsScrollTopAfterNudge) return;
    dismissCommentsScrollTopAfterNudge = false;
    commentsScrollTopDismissed = true;
    commentsScrollTopButton.classList.add("exiting");
    return;
  }

  if (event.animationName === "scroll-top-slide-out") {
    commentsScrollTopButton.classList.remove("exiting", "visible");
    clearTimeout(commentsScrollTopDismissTimer);
    commentsScrollTopDismissTimer = setTimeout(() => {
      commentsScrollTopDismissed = false;
      updateCommentsScrollTopButton();
    }, 1000);
  }
});

window.addEventListener("scroll", updateScrollTopButton, { passive: true });
window.addEventListener("scroll", updateFeedReplyReturnButton, { passive: true });
window.addEventListener("scroll", () => { lastPageScrollAt = performance.now(); }, { passive: true });
window.addEventListener("resize", () => {
  syncFeedScrollTopButton();
  syncFeedReplyReturnButton();
  updateFeedReplyReturnButton();
}, { passive: true });
window.visualViewport?.addEventListener("resize", () => {
  syncFeedScrollTopButton();
  syncFeedReplyReturnButton();
  updateScrollTopButton();
  updateFeedReplyReturnButton();
}, { passive: true });
window.visualViewport?.addEventListener("scroll", () => {
  updateScrollTopButton();
  updateFeedReplyReturnButton();
}, { passive: true });
window.addEventListener("pagehide", persistFeedSession);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") persistFeedSession();
});
updateScrollTopButton();
syncFeedScrollTopButton();
syncFeedReplyReturnButton();

channelStrip.addEventListener("wheel", (event) => {
  const strip = event.currentTarget;
  if (strip.scrollWidth <= strip.clientWidth) return;
  const distance = Math.abs(event.deltaX) > Math.abs(event.deltaY)
    ? event.deltaX
    : event.deltaY;
  strip.scrollLeft += distance * 2.2;
  requestAnimationFrame(updateChannelStripNavigation);
  event.preventDefault();
}, { passive: false });
channelStrip.addEventListener("scroll", updateChannelStripNavigation, { passive: true });
document.addEventListener("mousemove", (event) => {
  const bounds = channelStripSection.getBoundingClientRect();
  const position = bounds.width > 0 ? (event.clientX - bounds.left) / bounds.width : .5;
  const withinVerticalRadius = event.clientY >= bounds.top - 60
    && event.clientY <= bounds.bottom + 60;
  const withinLeftRadius = event.clientX >= bounds.left - 90
    && event.clientX < bounds.left + bounds.width * .44;
  const withinRightRadius = event.clientX <= bounds.right + 90
    && event.clientX > bounds.left + bounds.width * .56;
  channelStripSection.classList.toggle(
    "pointer-near-left",
    withinVerticalRadius && withinLeftRadius && position < .44,
  );
  channelStripSection.classList.toggle(
    "pointer-near-right",
    withinVerticalRadius && withinRightRadius && position > .56,
  );
});
document.documentElement.addEventListener("mouseleave", () => {
  channelStripSection.classList.remove("pointer-near-left", "pointer-near-right");
});
channelStripPrev.addEventListener("click", () => {
  channelStrip.scrollTo({ left: 0, behavior: "auto" });
});
channelStripNext.addEventListener("click", () => {
  channelStrip.scrollTo({ left: channelStrip.scrollWidth, behavior: "auto" });
});
channelContextNew.addEventListener("click", async () => {
  const channel = channelContextChannel;
  if (!channel) return;
  closeChannelContextMenu();
  try {
    await openChannelNewPosts(channel);
  } catch (error) {
    alert(error.message);
  }
});
channelContextOpen.addEventListener("click", () => {
  const channel = channelContextChannel;
  if (!channel?.username) return;
  closeChannelContextMenu();
  window.open(`https://t.me/${channel.username}`, "_blank", "noopener,noreferrer");
});
channelContextFavorite.addEventListener("click", async () => {
  const channel = channelContextChannel;
  if (!channel) return;
  closeChannelContextMenu();
  channelContextFavorite.disabled = true;
  try {
    await toggleChannelFavorite(channel);
  } catch (error) {
    alert(error.message);
  } finally {
    channelContextFavorite.disabled = false;
  }
});
channelContextIgnore.addEventListener("click", async () => {
  const channel = channelContextChannel;
  if (!channel) return;
  closeChannelContextMenu();
  channelContextIgnore.disabled = true;
  try {
    await toggleChannelIgnore(channel);
  } catch (error) {
    alert(error.message);
  } finally {
    channelContextIgnore.disabled = false;
  }
});
channelContextRemove.addEventListener("click", async () => {
  const channel = channelContextChannel;
  if (!channel) return;
  closeChannelContextMenu();
  await removeChannel(channel);
});
postContextHide.addEventListener("click", async () => {
  const target = postContextTarget;
  if (!target) return;
  closePostContextMenu();
  postContextHide.disabled = true;
  try {
    await hidePostFromFeed(target);
  } catch (error) {
    showToast(error.message || "Не удалось скрыть пост");
  } finally {
    postContextHide.disabled = false;
  }
});
postContextCopyLink.addEventListener("click", async () => {
  const url = String(postContextTarget?.post?.original_url || "").trim();
  closePostContextMenu();
  if (!url) return;
  postContextCopyLink.disabled = true;
  try {
    await copyText(url);
    showToast("Ссылка скопирована");
  } catch (_) {
    showToast("Не удалось скопировать ссылку на пост");
  } finally {
    postContextCopyLink.disabled = false;
  }
});
postContextFavorite.addEventListener("click", async () => {
  const target = postContextTarget;
  if (!target) return;
  closePostContextMenu();
  await toggleFavorite(target.post, postContextFavorite, target.card);
});
postContextCopyDiscussion.addEventListener("click", async () => {
  const url = String(postContextTarget?.discussionUrl || "").trim();
  closePostContextMenu();
  if (!url) return;
  postContextCopyDiscussion.disabled = true;
  try {
    await copyText(url);
    showToast("Ссылка скопирована");
  } catch (_) {
    showToast("Не удалось скопировать ссылку на обсуждение");
  } finally {
    postContextCopyDiscussion.disabled = false;
  }
});
postHideUndoButton.addEventListener("click", undoLastHiddenPost);

modalBackdrop.addEventListener("click", (event) => {
  if (event.target === modalBackdrop) closeModal();
});
batchSummaryClose.addEventListener("click", closeBatchSummary);
batchSummaryBackdrop.addEventListener("click", (event) => {
  if (event.target === batchSummaryBackdrop) closeBatchSummary();
});
postPreviewClose.addEventListener("click", closePostPreview);
postPreviewShow.addEventListener("click", showPostPreviewInFeed);
postPreviewBackdrop.addEventListener("click", (event) => {
  if (event.target === postPreviewBackdrop) closePostPreview();
});
commentsClose.addEventListener("click", () => {
  if (commentsHeader.classList.contains("searching")) {
    setCommentsSearchMode(false, { clear: true });
    return;
  }
  closeComments();
});
let lastCommentsIdentityRefreshAt = 0;
let lastCommentsIdentityTap = null;
function refreshCommentsFromIdentity() {
  const now = performance.now();
  if (!commentsState || commentsState.loading || now - lastCommentsIdentityRefreshAt < 500) return;
  lastCommentsIdentityRefreshAt = now;
  showToast("Обновление комментариев");
  void loadComments({ force: true, preserve: true, loadAll: true });
}
commentsHeaderIdentity.addEventListener("dblclick", (event) => {
  event.preventDefault();
  refreshCommentsFromIdentity();
});
commentsHeaderIdentity.addEventListener("pointerup", (event) => {
  if (event.pointerType === "mouse") return;
  const now = performance.now();
  const previous = lastCommentsIdentityTap;
  if (
    previous
    && now - previous.time <= 340
    && Math.hypot(event.clientX - previous.x, event.clientY - previous.y) <= 24
  ) {
    lastCommentsIdentityTap = null;
    event.preventDefault();
    refreshCommentsFromIdentity();
    return;
  }
  lastCommentsIdentityTap = { time: now, x: event.clientX, y: event.clientY };
});
commentsComposerReplyCancel.addEventListener("click", () => {
  commentComposerReply = null;
  renderCommentComposerReply();
});
commentsComposer.addEventListener("submit", (event) => {
  event.preventDefault();
  submitCommentComposer();
});
commentsComposerText.addEventListener("input", updateCommentComposerControls);
commentsComposerText.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  if (!commentsComposerSend.disabled) submitCommentComposer();
});
commentsAttachToggle.addEventListener("click", () => {
  const isHidden = commentsAttachMenu.classList.contains("hidden");
  commentsEmojiMenu.classList.add("hidden");
  commentsEmojiToggle.setAttribute("aria-expanded", "false");
  commentsAttachMenu.classList.toggle("hidden", !isHidden);
  commentsBackdrop.classList.toggle("mobile-attach-menu-open", isHidden);
  commentsAttachToggle.setAttribute("aria-expanded", String(isHidden));
});
commentsEmojiToggle.addEventListener("click", () => {
  const isHidden = commentsEmojiMenu.classList.contains("hidden");
  commentsAttachMenu.classList.add("hidden");
  commentsBackdrop.classList.remove("mobile-attach-menu-open");
  commentsAttachToggle.setAttribute("aria-expanded", "false");
  commentsEmojiMenu.classList.toggle("hidden", !isHidden);
  commentsEmojiToggle.setAttribute("aria-expanded", String(isHidden));
});
commentsAttachOptions.forEach((option) => option.addEventListener("click", () => {
  closeCommentComposerMenus();
  const input = option.dataset.commentAttach === "media"
    ? commentsMediaInput
    : commentsDocumentInput;
  input.value = "";
  input.click();
}));
commentsMediaInput.addEventListener("change", () => {
  addCommentComposerFiles(commentsMediaInput.files, "media");
});
commentsDocumentInput.addEventListener("change", () => {
  addCommentComposerFiles(commentsDocumentInput.files, "document");
});
document.addEventListener("pointerdown", (event) => {
  if (!commentsComposer.classList.contains("hidden") && !commentsComposer.contains(event.target)) {
    closeCommentComposerMenus();
  }
});
function closeCommentsSortMenu() {
  commentsSortMenu.classList.add("hidden");
  commentsSortDismissLayer.classList.add("hidden");
  commentsSort.setAttribute("aria-expanded", "false");
}

function updateCommentsSortSelection(value) {
  const sort = ["newest", "oldest", "popular"].includes(value) ? value : "oldest";
  commentsSort.dataset.sort = sort;
  commentsSortOptions.forEach((option) => {
    const selected = option.dataset.commentSort === sort;
    option.classList.toggle("active", selected);
    option.setAttribute("aria-checked", String(selected));
  });
  return sort;
}

function setCommentsSort(value) {
  const sort = updateCommentsSortSelection(value);
  if (commentsState && useBatchedCommentRendering()) {
    commentsState.renderLimit = MOBILE_COMMENTS_RENDER_BATCH;
  }
  closeCommentsSortMenu();
  showToast({
    oldest: "Сначала старые",
    newest: "Сначала новые",
    popular: "Популярные комментарии",
  }[sort]);
  commentsList.scrollTop = 0;
  if (sort === "popular" && commentsState?.hasMore) {
    void loadExactPopularComments();
  } else if (!reorderRenderedComments()) {
    renderComments();
  }
  requestAnimationFrame(() => {
    commentsList.scrollTo({ top: 0, behavior: "auto" });
  });
}

commentsSort.addEventListener("click", (event) => {
  event.stopPropagation();
  const isNowHidden = commentsSortMenu.classList.toggle("hidden");
  commentsSortDismissLayer.classList.toggle("hidden", isNowHidden);
  commentsSort.setAttribute("aria-expanded", String(!isNowHidden));
});
commentsSortDismissLayer.addEventListener("click", (event) => {
  event.preventDefault();
  event.stopPropagation();
  closeCommentsSortMenu();
});
commentsSortOptions.forEach((option) => option.addEventListener("click", () => {
  setCommentsSort(option.dataset.commentSort);
}));
commentsSearchToggle.addEventListener("click", () => {
  const active = commentsHeader.classList.contains("searching");
  setCommentsSearchMode(!active, { clear: active });
});
commentsSearchDismissLayer?.addEventListener("click", (event) => {
  event.preventDefault();
  event.stopPropagation();
  setCommentsSearchMode(false, { clear: true });
});
commentsSearch.addEventListener("input", () => {
  if (commentsState && useBatchedCommentRendering()) {
    commentsState.renderLimit = MOBILE_COMMENTS_RENDER_BATCH;
  }
  renderComments();
});
function revealCommentsScrollbar() {
  commentsList.classList.add("scrolling");
  clearTimeout(commentsScrollbarHideTimer);
  commentsScrollbarHideTimer = setTimeout(() => {
    commentsList.classList.remove("scrolling");
  }, 850);
}
commentsList.addEventListener("scroll", revealCommentsScrollbar, { passive: true });
commentsList.addEventListener("scroll", updateCommentsScrollTopButton, { passive: true });
commentsList.addEventListener("scroll", maybeLoadMoreComments, { passive: true });
commentsList.addEventListener("wheel", revealCommentsScrollbar, { passive: true });
commentsList.addEventListener("wheel", () => requestAnimationFrame(maybeLoadMoreComments), { passive: true });

function resumeCommentsAutoLoadAfterNavigation() {
  if (!commentsState?.pauseAutoLoad) return;
  commentsState.pauseAutoLoad = false;
  requestAnimationFrame(observeCommentsLoadMore);
}

commentsList.addEventListener("wheel", resumeCommentsAutoLoadAfterNavigation, { passive: true });
commentsList.addEventListener("touchstart", resumeCommentsAutoLoadAfterNavigation, { passive: true });
commentsList.addEventListener("pointerdown", resumeCommentsAutoLoadAfterNavigation, { passive: true });

function revealCommentsEmojiScrollbar() {
  commentsEmojiMenu.classList.add("scrolling");
  clearTimeout(commentsEmojiScrollbarHideTimer);
  commentsEmojiScrollbarHideTimer = setTimeout(() => {
    commentsEmojiMenu.classList.remove("scrolling");
  }, 850);
}
commentsEmojiMenu.addEventListener("scroll", revealCommentsEmojiScrollbar, { passive: true });
commentsEmojiMenu.addEventListener("wheel", revealCommentsEmojiScrollbar, { passive: true });

function createFloatingScrollbar(container, { edgeInset = 2, getRailBounds = null, railElements = [] } = {}) {
  const bar = document.createElement("div");
  const thumb = document.createElement("div");
  bar.className = "floating-scrollbar";
  const belongsToComments = container === commentsList;
  bar.classList.add(belongsToComments ? "comments-floating-scrollbar" : "auxiliary-floating-scrollbar");
  thumb.className = "floating-scrollbar-thumb";
  bar.append(thumb);
  document.body.append(bar);

  let hideTimer = null;
  let rafId = 0;
  let dragging = false;
  let dragOffset = 0;
  let pointerNear = false;

  const resolveRailBounds = (rect) => {
    const custom = typeof getRailBounds === "function" ? getRailBounds(rect) : null;
    const customTop = Number(custom?.top);
    const customBottom = Number(custom?.bottom);
    const top = Math.max(
      rect.top + edgeInset,
      Number.isFinite(customTop) ? customTop : rect.top + edgeInset,
    );
    const bottom = Math.min(
      rect.bottom - edgeInset,
      Number.isFinite(customBottom) ? customBottom : rect.bottom - edgeInset,
    );
    return { top, bottom: Math.max(top, bottom), height: Math.max(0, bottom - top) };
  };

  const hide = () => {
    if (!pointerNear && !bar.matches(":hover") && !dragging) {
      bar.classList.remove("visible");
    }
  };
  const hideLater = () => {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hide, 850);
  };
  const hideNow = () => {
    clearTimeout(hideTimer);
    bar.classList.remove("visible", "dragging");
  };
  const sync = () => {
    rafId = 0;
    const maxScroll = container.scrollHeight - container.clientHeight;
    const rect = container.getBoundingClientRect();
    if (maxScroll <= 1 || rect.width <= 0 || rect.height <= 0) {
      bar.classList.remove("visible");
      return;
    }
    const rail = resolveRailBounds(rect);
    const railHeight = rail.height;
    const thumbHeight = Math.min(railHeight, Math.max(28, railHeight * (container.clientHeight / container.scrollHeight)));
    const travel = Math.max(0, railHeight - thumbHeight);
    const offset = travel * (container.scrollTop / maxScroll);
    bar.style.left = `${Math.round(rect.right - 8)}px`;
    bar.style.top = `${Math.round(rail.top)}px`;
    bar.style.height = `${Math.round(railHeight)}px`;
    thumb.style.height = `${Math.round(thumbHeight)}px`;
    thumb.style.transform = `translateY(${Math.round(offset)}px)`;
  };
  const scheduleSync = () => {
    if (!rafId) rafId = requestAnimationFrame(sync);
  };
  const reveal = () => {
    if (document.body.classList.contains("comments-open") && !belongsToComments) return;
    if (bar.classList.contains("auto-navigation-hidden") || bar.classList.contains("overlay-hidden")) return;
    if (document.body.classList.contains("media-viewer-open")) return;
    clearTimeout(hideTimer);
    bar.classList.add("visible");
    scheduleSync();
    hideLater();
  };
  const moveToPointer = (clientY) => {
    const rail = bar.getBoundingClientRect();
    const thumbHeight = thumb.getBoundingClientRect().height;
    const travel = Math.max(1, rail.height - thumbHeight);
    const nextOffset = Math.max(0, Math.min(travel, clientY - rail.top - dragOffset));
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    container.scrollTop = maxScroll * (nextOffset / travel);
  };
  const updatePointerProximity = (event) => {
    if (document.body.classList.contains("comments-open") && !belongsToComments) {
      pointerNear = false;
      bar.classList.remove("visible");
      return;
    }
    if (bar.classList.contains("auto-navigation-hidden") || bar.classList.contains("overlay-hidden")) {
      pointerNear = false;
      return;
    }
    if (document.body.classList.contains("media-viewer-open")) {
      pointerNear = false;
      bar.classList.remove("visible");
      return;
    }
    const rect = container.getBoundingClientRect();
    const rail = resolveRailBounds(rect);
    const canScroll = container.scrollHeight - container.clientHeight > 1;
    const railX = rect.right - 8;
    pointerNear = canScroll
      && event.clientY >= rail.top - 8
      && event.clientY <= rail.bottom + 8
      && Math.abs(event.clientX - railX) <= 32;
    if (pointerNear) reveal();
    else hideLater();
  };

  container.addEventListener("scroll", () => { scheduleSync(); reveal(); }, { passive: true });
  const resumeAfterAutoNavigation = () => {
    if (!bar.classList.contains("auto-navigation-hidden")) return;
    bar.classList.remove("auto-navigation-hidden");
    document.body.classList.remove("comment-reply-jump");
    pointerNear = false;
  };
  container.addEventListener("wheel", () => { resumeAfterAutoNavigation(); reveal(); }, { passive: true });
  container.addEventListener("pointerenter", scheduleSync);
  container.addEventListener("pointerleave", hideLater);
  container.addEventListener("pointerdown", resumeAfterAutoNavigation, { passive: true });
  container.addEventListener("touchstart", () => { resumeAfterAutoNavigation(); reveal(); }, { passive: true });
  container.addEventListener("touchend", hideLater, { passive: true });
  bar.addEventListener("pointerenter", reveal);
  bar.addEventListener("pointerleave", hideLater);
  bar.addEventListener("pointerdown", (event) => {
    if (document.body.classList.contains("comments-open") && !belongsToComments) {
      event.preventDefault();
      return;
    }
    const thumbRect = thumb.getBoundingClientRect();
    dragOffset = event.target === thumb ? event.clientY - thumbRect.top : thumbRect.height / 2;
    dragging = true;
    bar.classList.add("dragging", "visible");
    bar.setPointerCapture?.(event.pointerId);
    moveToPointer(event.clientY);
    event.preventDefault();
  });
  bar.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    moveToPointer(event.clientY);
    event.preventDefault();
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    bar.classList.remove("dragging");
    hideLater();
  };
  bar.addEventListener("pointerup", endDrag);
  bar.addEventListener("pointercancel", endDrag);
  const resizeObserver = new ResizeObserver(scheduleSync);
  resizeObserver.observe(container);
  railElements.filter(Boolean).forEach((element) => resizeObserver.observe(element));
  new MutationObserver(scheduleSync).observe(container, { childList: true, subtree: true });
  const railMutationObserver = new MutationObserver(scheduleSync);
  railElements.filter(Boolean).forEach((element) => railMutationObserver.observe(element, {
    attributes: true,
    attributeFilter: ["class", "style"],
  }));
  window.addEventListener("resize", scheduleSync, { passive: true });
  document.addEventListener("pointermove", updatePointerProximity, { passive: true });
  scheduleSync();
  const suppressForAutoNavigation = () => {
    pointerNear = false;
    bar.classList.add("auto-navigation-hidden");
    hideNow();
  };
  const setOverlayHidden = (hidden) => {
    pointerNear = false;
    bar.classList.toggle("overlay-hidden", hidden);
    if (hidden) hideNow();
    else scheduleSync();
  };
  return { sync: scheduleSync, reveal, hideNow, suppressForAutoNavigation, setOverlayHidden };
}

const commentsFloatingScrollbar = createFloatingScrollbar(commentsList, {
  getRailBounds: (listRect) => {
    const headerBottom = commentsHeader?.getBoundingClientRect().bottom;
    const bottomPanel = [commentsComposer, commentsComposerNotice, commentsComposerSkeleton]
      .find((element) => element && !element.classList.contains("hidden") && element.getBoundingClientRect().height > 0);
    const panelTop = bottomPanel?.getBoundingClientRect().top;
    return {
      top: Number.isFinite(headerBottom) ? headerBottom + 4 : listRect.top + 2,
      bottom: Number.isFinite(panelTop) ? panelTop - 4 : listRect.bottom - 2,
    };
  },
  railElements: [commentsHeader, commentsComposer, commentsComposerNotice, commentsComposerSkeleton],
});
// The filter stays scrollable, but does not render a separate scroll thumb.
createFloatingScrollbar(commentsEmojiMenu, { edgeInset: 10 });
const postPreviewFloatingScrollbar = createFloatingScrollbar(postPreviewContent, { edgeInset: 4 });

function instantWheelDelta(event, pageSize) {
  if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) return event.deltaY * 32;
  if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) return event.deltaY * pageSize;
  return event.deltaY;
}

function nearestVerticalScrollContainer(target, delta) {
  let element = target instanceof Element ? target : target?.parentElement;
  while (element && element !== document.body && element !== document.documentElement) {
    const maxScroll = element.scrollHeight - element.clientHeight;
    if (maxScroll > 1) {
      const overflow = getComputedStyle(element).overflowY;
      const canScroll = /(auto|scroll|overlay)/.test(overflow)
        && (delta > 0 ? element.scrollTop < maxScroll : element.scrollTop > 0);
      if (canScroll) return element;
    }
    element = element.parentElement;
  }
  return null;
}

commentsBackdrop.addEventListener("wheel", (event) => {
  if (
    commentsBackdrop.classList.contains("hidden")
    || event.ctrlKey
    || !event.deltaY
  ) return;
  if (
    event.target instanceof Element
    && event.target.closest("textarea, input, select, .comments-emoji-menu")
  ) return;
  if (commentsList.scrollHeight <= commentsList.clientHeight) return;
  commentsList.scrollTop += instantWheelDelta(event, commentsList.clientHeight);
  commentsFloatingScrollbar.reveal();
  resumeCommentsAutoLoadAfterNavigation();
  event.preventDefault();
}, { passive: false });

document.addEventListener("touchmove", (event) => {
  if (!document.documentElement.classList.contains("comments-open")) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(
    ".comments-list, .comments-emoji-menu, .comments-composer textarea, "
    + ".comments-composer-files, .comments-floating-scrollbar, .photo-viewer",
  )) return;
  event.preventDefault();
}, { passive: false, capture: true });

document.addEventListener("wheel", (event) => {
  if (event.defaultPrevented || event.ctrlKey || !event.deltaY) return;
  if (document.body.classList.contains("media-viewer-open")) {
    event.preventDefault();
    return;
  }
  const delta = instantWheelDelta(event, window.innerHeight);
  let container = nearestVerticalScrollContainer(event.target, delta);
  if (!container && !commentsBackdrop.classList.contains("hidden")) {
    container = commentsList;
  } else if (!container && !postPreviewBackdrop.classList.contains("hidden")) {
    container = postPreviewContent;
  }
  if (container) {
    container.scrollTop += delta;
  } else {
    window.scrollTo({ top: window.scrollY + delta, behavior: "auto" });
  }
  event.preventDefault();
}, { passive: false });

function useCommentsBackButton(event) {
  if (commentsBackdrop.classList.contains("hidden")) return false;
  event.preventDefault();
  event.stopPropagation();
  if (commentsHeader.classList.contains("searching")) {
    setCommentsSearchMode(false, { clear: true, fromHistory: true });
  } else {
    // Extra mouse buttons may still issue the browser's Back action after this
    // event. Do not call history.back() here, otherwise that action skips past
    // the feed page as a second Back navigation.
    closeComments({ fromHistory: true });
  }
  return true;
}

window.addEventListener("popstate", (event) => {
  const historyState = event.state || {};
  if (commentsBackdrop.classList.contains("hidden")) {
    commentsHistoryActive = false;
    commentsSearchHistoryActive = false;
    return;
  }
  if (historyState.telegramFeedComments) {
    commentsHistoryActive = true;
    const searchWasOpened = Boolean(historyState.telegramFeedCommentsSearch);
    if (searchWasOpened && !commentsHeader.classList.contains("searching")) {
      commentsSearchHistoryActive = true;
      setCommentsSearchMode(true, { fromHistory: true });
    } else if (!searchWasOpened && commentsHeader.classList.contains("searching")) {
      setCommentsSearchMode(false, { clear: true, fromHistory: true });
    }
    commentsSearchHistoryActive = searchWasOpened;
    return;
  }
  closeComments({ fromHistory: true });
  commentsHistoryActive = false;
  commentsSearchHistoryActive = false;
});

function isMouseBackButton(event) {
  return event.button === 3 || event.button === 8 || event.buttons === 8;
}

for (const eventName of ["pointerdown", "mousedown", "mouseup", "auxclick"]) {
  window.addEventListener(eventName, (event) => {
    if (!isMouseBackButton(event) || commentsBackdrop.classList.contains("hidden")) return;
    event.preventDefault();
    event.stopPropagation();
    const now = performance.now();
    if (now - lastMouseBackPressAt < 450) return;
    lastMouseBackPressAt = now;
    useCommentsBackButton(event);
  }, true);
}

document.addEventListener("keydown", (event) => {
  if (
    event.key === "BrowserBack"
    || event.key === "GoBack"
    || (event.altKey && event.key === "ArrowLeft")
  ) {
    if (useCommentsBackButton(event)) return;
  }
  if (!photoViewer.classList.contains("hidden") && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
    event.preventDefault();
    photoViewerPrev.blur();
    photoViewerNext.blur();
    showAdjacentPhoto(event.key === "ArrowLeft" ? -1 : 1);
    return;
  }
  if (event.key === "Escape") {
    if (!photoViewer.classList.contains("hidden")) closePhotoViewer();
    else if (!postContextMenu.classList.contains("hidden")) closePostContextMenu();
    else if (!channelContextMenu.classList.contains("hidden")) closeChannelContextMenu();
    else if (!commentContextMenu.classList.contains("hidden") || !commentProfileMenu.classList.contains("hidden")) closeCommentActionMenus();
    else if (!commentsBackdrop.classList.contains("hidden")) {
      if (commentsHeader.classList.contains("searching")) setCommentsSearchMode(false, { clear: true });
      else if (!commentsSortMenu.classList.contains("hidden")) closeCommentsSortMenu();
      else closeComments();
    }
    else if (!postPreviewBackdrop.classList.contains("hidden")) closePostPreview();
    else if (!filterMenu.classList.contains("hidden")) closeFilterMenu();
    else if (!settingsMenu.classList.contains("hidden")) closeSettingsMenu();
    else if (!moreMenu.classList.contains("hidden")) closeMoreMenu();
    else if (!cacheDialogBackdrop.classList.contains("hidden")) closeCacheDialog();
    else if (!batchSummaryBackdrop.classList.contains("hidden")) closeBatchSummary();
    else if (!wordBanBackdrop.classList.contains("hidden")) closeWordBanMenu();
    else closeModal();
  }
});

window.addEventListener("resize", positionFilterMenu, { passive: true });
window.addEventListener("resize", placeMoreMenu, { passive: true });
window.addEventListener("resize", updateChannelStripNavigation, { passive: true });
window.addEventListener("scroll", positionFilterMenu, { passive: true });

function startInfiniteLoading() {
  if ("IntersectionObserver" in window) {
    loadMoreObserver?.disconnect();
    loadMoreObserver = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      const feed = state.feeds[state.activeTab];
      if (!feed?.autoLoadArmed) return;
      loadPosts(state.activeTab, { reset: false });
    }, { rootMargin: "900px 0px" });
    loadMoreObserver.observe(feedSentinel);
  }
  window.addEventListener("scroll", scheduleLoadMoreCheck, { passive: true });
  window.addEventListener("resize", scheduleLoadMoreCheck, { passive: true });
  window.addEventListener("scroll", scheduleVirtualWindowCheck, { passive: true });
  window.addEventListener("resize", scheduleVirtualWindowCheck, { passive: true });
  window.addEventListener("scroll", scheduleNearbyDeferredMedia, { passive: true });
  window.addEventListener("resize", scheduleNearbyDeferredMedia, { passive: true });
  scheduleLoadMoreCheck();
  scheduleVirtualWindowCheck();
  scheduleNearbyDeferredMedia();
}

function armActiveFeedAutoLoading() {
  const feed = state.feeds[state.activeTab];
  if (!feed || feed.autoLoadArmed) return;
  feed.autoLoadArmed = true;
  rearmLoadMoreTrigger();
}

window.addEventListener("wheel", armActiveFeedAutoLoading, { passive: true });
window.addEventListener("touchmove", armActiveFeedAutoLoading, { passive: true });
window.addEventListener("pointerdown", armActiveFeedAutoLoading, { passive: true });
window.addEventListener("keydown", (event) => {
  if (["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key)) {
    armActiveFeedAutoLoading();
  }
});

function rearmLoadMoreTrigger() {
  if (loadMoreObserver) {
    loadMoreObserver.unobserve(feedSentinel);
    loadMoreObserver.observe(feedSentinel);
  }
  scheduleLoadMoreCheck();
}

function scheduleLoadMoreCheck() {
  if (loadMoreFrame !== null) return;
  loadMoreFrame = requestAnimationFrame(() => {
    loadMoreFrame = null;
    const feed = state.feeds[state.activeTab];
    if (!feed || !feed.autoLoadArmed || feed.loading || !feed.hasMore) return;
    const distanceToBottom = document.documentElement.scrollHeight
      - window.scrollY
      - window.innerHeight;
    if (distanceToBottom <= 900) {
      loadPosts(state.activeTab, { reset: false });
    }
  });
}

async function initialize() {
  try {
    // Resolve the linked account before serializing the first feed page so
    // account-only media is immediately returned in its playable form.
    const telegramAuthReady = refreshTelegramAuthStatus();
    await syncSharedClientState();
    updateFeedTabAppearance();
    if (POST_FEED_TABS.has(state.activeTab)) {
      const requestedFilterState = JSON.stringify({
        selectedChannelId: state.selectedChannelId,
        channelIds: [...state.filterChannelIds].sort((first, second) => first - second),
      });
      // Channel metadata and the first feed page are independent local calls.
      // Starting both now removes one complete request from startup latency.
      // Authorization must finish before the first post serialization.
      // Otherwise account-only media can briefly arrive as file cards even
      // though the stored Telegram session is already authorized.
      await telegramAuthReady;
      await Promise.all([loadChannels(), loadPosts(state.activeTab)]);
      const normalizedFilterState = JSON.stringify({
        selectedChannelId: state.selectedChannelId,
        channelIds: [...state.filterChannelIds].sort((first, second) => first - second),
      });
      // A deleted channel may still exist in localStorage. Only that rare case
      // needs a corrected second feed request.
      if (requestedFilterState !== normalizedFilterState) {
        await loadPosts(state.activeTab, { reset: true });
      }
    } else {
      await Promise.all([telegramAuthReady, loadChannels()]);
    }
    holdInitialFeedSkeleton = false;
    if (POST_FEED_TABS.has(state.activeTab)) {
      if (!renderCachedFeedStart(state.activeTab)) clearInitialPostSkeleton();
      state.feeds[state.activeTab].visited = true;
      state.feeds[state.activeTab].autoLoadArmed = false;
    } else {
      renderStoredComments(state.activeTab);
    }
    scrollFeedToStart(state.activeTab);
    startInfiniteLoading();
    persistFeedSession();
  } catch (error) {
    holdInitialFeedSkeleton = false;
    clearInitialFeedSkeleton();
    statusBox.textContent = error.message;
    statusBox.classList.remove("hidden");
  }
}

showInitialFeedSkeleton();
initialize();
