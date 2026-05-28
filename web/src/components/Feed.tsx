import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from "solid-js";
import { store } from "../lib/store";
import {
  getMessage,
  getMessages,
  markAsRead,
  markAsUnread,
  toggleFlag,
} from "../api";
import type { EmailMessage, FolderInfo } from "@letterbox/shared";
import { Check, Flag, X, Sparkles, ChevronUp, ChevronDown, Sun, Moon, Minimize2, Maximize2 } from "lucide-solid";
import { htmlToText, summarizeEmail } from "../lib/openai";
import ArticleBody from "./ArticleBody";
import ArticleOriginal from "./ArticleOriginal";

const PAGE_SIZE = 20;
const SNIPPET_LEN = 280;
// How far below the viewport bottom to start prefetching the next page.
// Generous on purpose — by the time the sentinel is on screen we want the
// next page already in flight (or done). Roughly 2 viewport heights at
// phone scale, more on desktop.
const PREFETCH_MARGIN_PX = 1500;

function findFolder(folders: FolderInfo[], id: string): FolderInfo | undefined {
  for (const f of folders) {
    if (f.id === id) return f;
    if (f.childFolders) {
      const found = findFolder(f.childFolders, id);
      if (found) return found;
    }
  }
}

function snippet(msg: EmailMessage): string {
  // Prefer the server-trimmed bodyPreview (always present in lite list
  // responses). Fall back to stripping body HTML if some legacy path
  // populated it without bodyPreview.
  const raw = msg.bodyPreview || (msg.body?.content ? htmlToText(msg.body.content) : "");
  const text = raw.replace(/\s+/g, " ").trim();
  return text.length > SNIPPET_LEN ? text.slice(0, SNIPPET_LEN) + "…" : text;
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

interface Props {
  articleThemeClass: string;
}

const SLIDE_MS = 260;
const DISMISS_THRESHOLD = 120; // px drag before release dismisses
const DISMISS_VELOCITY = 0.6; // px/ms — fling dismiss

type SheetPhase = "opening" | "open" | "closing";

export default function Feed(props: Props) {
  const [messages, setMessages] = createSignal<EmailMessage[]>([]);
  const [totalCount, setTotalCount] = createSignal(0);
  const [loading, setLoading] = createSignal(false);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [expanded, setExpanded] = createSignal<EmailMessage | null>(null);
  // Animation state for the expanded sheet
  const [sheetPhase, setSheetPhase] = createSignal<SheetPhase>("open");
  const [dragOffset, setDragOffset] = createSignal(0); // current drag distance (px), 0 = at rest
  const [dragging, setDragging] = createSignal(false);
  let dragStartY = 0;
  let dragStartTime = 0;
  let dragPointerId: number | null = null;
  let closeTimer: number | null = null;
  let openRaf: number | null = null;

  // Cache full message bodies once fetched, so re-opening is instant.
  const bodyCache = new Map<string, EmailMessage["body"]>();
  let bodyFetchGen = 0;

  function openSheet(msg: EmailMessage) {
    if (closeTimer != null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (openRaf != null) {
      cancelAnimationFrame(openRaf);
      openRaf = null;
    }
    setDragOffset(0);
    setSheetPhase("opening");

    // If the body is already cached, show it immediately. Otherwise show
    // the lite message (sheet renders bodyPreview placeholder) and fetch.
    const cachedBody = bodyCache.get(msg.id);
    const initial: EmailMessage = cachedBody ? { ...msg, body: cachedBody } : msg;
    setExpanded(initial);

    if (!cachedBody) {
      const gen = ++bodyFetchGen;
      getMessage(msg.id)
        .then((full) => {
          if (gen !== bodyFetchGen) return; // user opened a different sheet
          if (full?.body) bodyCache.set(msg.id, full.body);
          // Merge full fields onto the currently expanded message if it's
          // still the one we requested.
          const cur = expanded();
          if (cur?.id === msg.id) {
            setExpanded({ ...cur, ...full });
          }
        })
        .catch((err: any) => {
          if (gen !== bodyFetchGen) return;
          setError(err.message);
        });
    }

    // Next frame: flip to "open" so transition runs from translateY(100%) → 0
    openRaf = requestAnimationFrame(() => {
      openRaf = requestAnimationFrame(() => {
        setSheetPhase("open");
        openRaf = null;
      });
    });
  }

  const sheetClosing = () => sheetPhase() === "closing";

  function closeSheet() {
    if (sheetClosing() || !expanded()) return;
    setSheetPhase("closing");
    setDragging(false);
    closeTimer = window.setTimeout(() => {
      setExpanded(null);
      setSheetPhase("open");
      setDragOffset(0);
      closeTimer = null;
    }, SLIDE_MS);
  }

  // Summary state for expanded view
  const [summary, setSummary] = createSignal<string | null>(null);
  const [summaryOpen, setSummaryOpen] = createSignal(true);
  const [summarizing, setSummarizing] = createSignal(false);
  const [summaryError, setSummaryError] = createSignal<string | null>(null);
  let summaryMessageId = "";

  // Track ongoing fetches to prevent races on filter change
  let fetchGen = 0;
  // Date cursor for next page. null = no more pages.
  let nextCursor: string | null = null;

  const [sentinelEl, setSentinelEl] = createSignal<HTMLDivElement | undefined>();

  function filterKey() {
    return JSON.stringify({
      f: store.statusFilter(),
      c: store.categoryFilter(),
      ids: store.selectedFolderIds(),
    });
  }

  async function loadFirstPage() {
    const folderIds = store.selectedFolderIds();
    if (folderIds.length === 0) {
      setMessages([]);
      setTotalCount(0);
      nextCursor = null;
      return;
    }

    const gen = ++fetchGen;
    nextCursor = null;
    setLoading(true);
    setError(null);

    try {
      const res = await getMessages({
        folderIds,
        lite: true,
        filter: store.statusFilter(),
        category: store.categoryFilter(),
      });
      if (gen !== fetchGen) return;
      setMessages(res.messages);
      setTotalCount(res.totalCount);
      nextCursor = res.nextCursor;
    } catch (e: any) {
      if (gen !== fetchGen) return;
      setError(e.message);
    } finally {
      if (gen === fetchGen) setLoading(false);
    }
  }

  async function loadMore() {
    if (loadingMore() || loading()) return;
    if (nextCursor == null) return; // no more pages
    const folderIds = store.selectedFolderIds();
    if (folderIds.length === 0) return;

    const gen = fetchGen;
    const cursor = nextCursor;
    setLoadingMore(true);

    try {
      const res = await getMessages({
        folderIds,
        before: cursor,
        lite: true,
        filter: store.statusFilter(),
        category: store.categoryFilter(),
      });
      if (gen !== fetchGen) return;
      const current = messages();
      // De-dupe by id in case of overlap (cursor lt should make this rare,
      // but date ties can still produce one).
      const seen = new Set(current.map((m) => m.id));
      const incoming = res.messages.filter((m) => !seen.has(m.id));
      setMessages([...current, ...incoming]);
      setTotalCount(current.length + incoming.length + (res.nextCursor ? 1 : 0));
      nextCursor = res.nextCursor;
    } catch (e: any) {
      if (gen !== fetchGen) return;
      setError(e.message);
    } finally {
      if (gen === fetchGen) setLoadingMore(false);
    }

    // If the sentinel is still within the prefetch margin after this page
    // landed, keep loading so a fast scroll doesn't outrun the buffer.
    queueMicrotask(() => {
      const el = sentinelEl();
      if (!el || nextCursor == null) return;
      const rect = el.getBoundingClientRect();
      const viewport = window.innerHeight || document.documentElement.clientHeight;
      if (rect.top - viewport < PREFETCH_MARGIN_PX) {
        loadMore();
      }
    });
  }

  // Reload when filter/folder changes
  createEffect(() => {
    filterKey();
    loadFirstPage();
  });

  // Infinite scroll: observe sentinel at the bottom.
  // Re-attach whenever the sentinel element appears/disappears — it's inside
  // a <Show> that only renders once messages have loaded, so it doesn't exist
  // on initial mount.
  createEffect(() => {
    const el = sentinelEl();
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          loadMore();
        }
      },
      { rootMargin: `${PREFETCH_MARGIN_PX}px` },
    );
    observer.observe(el);
    onCleanup(() => observer.disconnect());
  });

  async function handleMarkRead(msg: EmailMessage, e?: Event) {
    e?.stopPropagation();
    if (msg.isRead) return;
    markAsRead(msg.id).catch((err: any) => setError(err.message));

    // Optimistic: mark read locally, and remove from list in "unread" filter
    setMessages((cur) => {
      if (store.statusFilter() === "unread") {
        return cur.filter((m) => m.id !== msg.id);
      }
      return cur.map((m) => (m.id === msg.id ? { ...m, isRead: true } : m));
    });
    if (store.statusFilter() === "unread") {
      setTotalCount((c) => Math.max(0, c - 1));
    }
  }

  async function handleToggleFlag(msg: EmailMessage, e?: Event) {
    e?.stopPropagation();
    const wasFlagged = msg.flag?.flagStatus === "flagged";
    const updated: EmailMessage = {
      ...msg,
      flag: { flagStatus: wasFlagged ? "notFlagged" : "flagged" },
    };

    setMessages((cur) => cur.map((m) => (m.id === msg.id ? updated : m)));
    if (expanded()?.id === msg.id) setExpanded(updated);

    try {
      await toggleFlag(msg.id, !wasFlagged);
    } catch (err: any) {
      setMessages((cur) => cur.map((m) => (m.id === msg.id ? msg : m)));
      if (expanded()?.id === msg.id) setExpanded(msg);
      setError(err.message);
    }
  }

  async function handleMarkUnread(msg: EmailMessage, e?: Event) {
    e?.stopPropagation();
    if (!msg.isRead) return;
    markAsUnread(msg.id).catch((err: any) => setError(err.message));
    setMessages((cur) =>
      cur.map((m) => (m.id === msg.id ? { ...m, isRead: false } : m)),
    );
    if (expanded()?.id === msg.id) setExpanded({ ...msg, isRead: false });
  }

  function folderName(folderId: string): string | undefined {
    return findFolder(store.folders(), folderId)?.displayName;
  }

  async function handleSummarize() {
    const msg = expanded();
    const key = store.openaiKey();
    if (!msg || !key) return;

    if (summaryMessageId === msg.id && summary()) {
      setSummaryOpen(true);
      return;
    }

    setSummarizing(true);
    setSummaryError(null);
    setSummary(null);
    summaryMessageId = msg.id;

    try {
      const text = htmlToText(msg.body?.content || "");
      const result = await summarizeEmail(key, store.openaiModel(), msg.subject, text);
      if (expanded()?.id === msg.id) {
        setSummary(result);
        setSummaryOpen(true);
      }
    } catch (e: any) {
      if (expanded()?.id === msg.id) setSummaryError(e.message);
    } finally {
      setSummarizing(false);
    }
  }

  // Clear summary when expanded message changes
  createEffect(() => {
    const msg = expanded();
    if (msg?.id !== summaryMessageId) {
      setSummary(null);
      setSummaryError(null);
      summaryMessageId = msg?.id || "";
    }
  });

  // Close expanded on Esc
  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape" && expanded()) {
      e.preventDefault();
      closeSheet();
    }
  }

  // ── Drag-to-dismiss on the topbar grabber ──
  function onDragPointerDown(e: PointerEvent) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    dragPointerId = e.pointerId;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragStartY = e.clientY;
    dragStartTime = performance.now();
    setDragging(true);
    setDragOffset(0);
  }

  function onDragPointerMove(e: PointerEvent) {
    if (!dragging() || e.pointerId !== dragPointerId) return;
    const dy = Math.max(0, e.clientY - dragStartY); // only allow downward drag
    setDragOffset(dy);
  }

  function onDragPointerEnd(e: PointerEvent) {
    if (e.pointerId !== dragPointerId) return;
    dragPointerId = null;
    const dy = dragOffset();
    const dt = performance.now() - dragStartTime;
    const velocity = dt > 0 ? dy / dt : 0;
    setDragging(false);

    if (dy > DISMISS_THRESHOLD || velocity > DISMISS_VELOCITY) {
      closeSheet();
    } else {
      // Spring back
      setDragOffset(0);
    }
  }

  // Sheet transform — combines slide-up entry, drag offset, and slide-down close
  function sheetStyle(): Record<string, string> {
    const phase = sheetPhase();
    if (phase === "opening") {
      // Off-screen, no transition — first paint before flipping to "open"
      return {
        transform: "translateY(100%)",
        transition: "none",
      };
    }
    if (phase === "closing") {
      return {
        transform: "translateY(100%)",
        transition: `transform ${SLIDE_MS}ms cubic-bezier(0.4, 0, 0.6, 1)`,
      };
    }
    if (dragging()) {
      return {
        transform: `translateY(${dragOffset()}px)`,
        transition: "none",
      };
    }
    // At rest (or springing back after drag release)
    return {
      transform: "translateY(0)",
      transition: `transform ${SLIDE_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1)`,
    };
  }

  onMount(() => {
    document.addEventListener("keydown", onKeyDown);
  });
  onCleanup(() => {
    document.removeEventListener("keydown", onKeyDown);
    if (closeTimer != null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (openRaf != null) {
      cancelAnimationFrame(openRaf);
      openRaf = null;
    }
  });

  const isExpandedDark = createMemo(() => props.articleThemeClass === "article-dark");

  return (
    <>
      <div class="feed-container">
        <Show
          when={store.selectedFolderIds().length > 0}
          fallback={
            <div class="empty-state">
              <h2>No folders selected</h2>
              <p>Open the folder picker to choose which folders to read from.</p>
            </div>
          }
        >
          <Show
            when={!loading()}
            fallback={
              <div class="feed-list">
                <For each={[0, 1, 2]}>
                  {() => (
                    <div class="feed-card feed-card-skeleton">
                      <div class="feed-card-body">
                        <div class="skeleton-line" style="width: 40%" />
                        <div class="skeleton-line" style="width: 70%; height: 1.5em" />
                        <div class="skeleton-line" style="width: 100%" />
                        <div class="skeleton-line" style="width: 95%" />
                      </div>
                    </div>
                  )}
                </For>
              </div>
            }
          >
            <Show
              when={messages().length > 0}
              fallback={
                <div class="empty-state">
                  <h2>You're all caught up!</h2>
                  <p>
                    No {store.statusFilter() === "all" ? "" : store.statusFilter()}{" "}
                    posts in your selected folders.
                  </p>
                </div>
              }
            >
              <div class="feed-list">
                <For each={messages()}>
                  {(msg) => {
                    const flagged = () => msg.flag?.flagStatus === "flagged";
                    return (
                      <article
                        class={`feed-card${msg.isRead ? " feed-card-read" : ""}`}
                        onClick={() => openSheet(msg)}
                      >
                        <div class="feed-card-body">
                          <div class="feed-card-meta">
                            <Show when={!msg.isRead}>
                              <span class="unread-dot" />
                            </Show>
                            <span class="feed-card-from">
                              {msg.from?.emailAddress?.name ||
                                msg.from?.emailAddress?.address}
                            </span>
                            <span class="article-meta-dot">·</span>
                            <span>{formatDate(msg.receivedDateTime)}</span>
                            <Show when={folderName(msg.parentFolderId)}>
                              {(name) => (
                                <>
                                  <span class="article-meta-dot">·</span>
                                  <span>{name()}</span>
                                </>
                              )}
                            </Show>
                          </div>

                          <h2 class="feed-card-title">{msg.subject}</h2>
                          <p class="feed-card-snippet">{snippet(msg)}</p>
                        </div>

                        <div class="feed-card-actions">
                          <button
                            class={`feed-card-icon-btn${msg.isRead ? " is-read" : ""}`}
                            onClick={(e) =>
                              msg.isRead
                                ? handleMarkUnread(msg, e)
                                : handleMarkRead(msg, e)
                            }
                            title={msg.isRead ? "Mark unread" : "Mark read"}
                            aria-label={msg.isRead ? "Mark unread" : "Mark read"}
                          >
                            <Check size={16} />
                          </button>
                          <button
                            class={`feed-card-icon-btn feed-card-icon-flag${flagged() ? " flagged" : ""}`}
                            onClick={(e) => handleToggleFlag(msg, e)}
                            title={flagged() ? "Remove flag" : "Flag for later"}
                            aria-label={flagged() ? "Remove flag" : "Flag for later"}
                          >
                            <Flag
                              size={16}
                              fill={flagged() ? "currentColor" : "none"}
                            />
                          </button>
                        </div>
                      </article>
                    );
                  }}
                </For>

                <div ref={setSentinelEl} class="feed-sentinel">
                  <Show when={loadingMore()}>
                    <div class="feed-loading-more">Loading more…</div>
                  </Show>
                  <Show when={!loadingMore() && messages().length >= totalCount() && totalCount() > 0}>
                    <div class="feed-end">That's everything.</div>
                  </Show>
                </div>
              </div>
            </Show>
          </Show>
        </Show>

        <Show when={error()}>
          <div class="feed-error">{error()}</div>
        </Show>
      </div>

      {/* Expanded article overlay */}
      <Show when={expanded()} keyed>
        {(msg) => {
          const flagged = () => msg.flag?.flagStatus === "flagged";
          return (
            <div
              class={`expanded-overlay${sheetClosing() ? " is-closing" : ""}${dragging() ? " is-dragging" : ""}`}
              style={sheetStyle()}
            >
              <div
                class="expanded-topbar"
                onPointerDown={onDragPointerDown}
                onPointerMove={onDragPointerMove}
                onPointerUp={onDragPointerEnd}
                onPointerCancel={onDragPointerEnd}
              >
                <div class="expanded-grabber" aria-hidden="true" />
                <button
                  class="header-btn expanded-close-btn"
                  onClick={closeSheet}
                  title="Back to feed"
                  onPointerDown={(e) => e.stopPropagation()}
                >
                  <X size={20} />
                </button>
              </div>

              <div class="expanded-content">
                <div class={`reader-content article-enter ${store.wideMode() ? "wide" : ""}`}>
                  <div class="article-header">
                    <h1 class="article-title">
                      <Show when={!msg.isRead}>
                        <span class="unread-dot" />
                      </Show>
                      {msg.subject}
                    </h1>
                    <div class="article-meta">
                      <span>
                        {msg.from?.emailAddress?.name || msg.from?.emailAddress?.address}
                      </span>
                      <span class="article-meta-dot">·</span>
                      <span>{formatDate(msg.receivedDateTime)}</span>
                      <Show when={folderName(msg.parentFolderId)}>
                        {(name) => (
                          <>
                            <span class="article-meta-dot">·</span>
                            <span>{name()}</span>
                          </>
                        )}
                      </Show>
                      <Show when={msg.categories?.length > 0}>
                        <span class="article-meta-dot">·</span>
                        <span>{msg.categories.join(", ")}</span>
                      </Show>
                      <Show when={flagged()}>
                        <span class="article-flag-badge">
                          <Flag size={12} /> Flagged
                        </span>
                      </Show>
                    </div>

                    <div class="article-mode-toggle">
                      <div class="btn-group">
                        <button
                          class={`mode-btn${store.viewMode() === "reader" ? " active" : ""}`}
                          onClick={() => store.setViewMode("reader")}
                        >
                          Reader
                        </button>
                        <button
                          class={`mode-btn${store.viewMode() === "original" ? " active" : ""}`}
                          onClick={() => store.setViewMode("original")}
                        >
                          Original
                        </button>
                      </div>
                      <div class="btn-group">
                        <button
                          class={`mode-btn${store.articleTheme() === "light" ? " active" : ""}`}
                          onClick={() => store.setArticleTheme(store.articleTheme() === "light" ? "auto" : "light")}
                          title="Light theme"
                        >
                          <Sun size={13} />
                        </button>
                        <button
                          class={`mode-btn${store.articleTheme() === "dark" ? " active" : ""}`}
                          onClick={() => store.setArticleTheme(store.articleTheme() === "dark" ? "auto" : "dark")}
                          title="Dark theme"
                        >
                          <Moon size={13} />
                        </button>
                      </div>
                      <div class="btn-group">
                        <button
                          class={`mode-btn${!store.wideMode() ? " active" : ""}`}
                          onClick={() => store.setWideMode(false)}
                          title="Narrow"
                        >
                          <Minimize2 size={13} />
                        </button>
                        <button
                          class={`mode-btn${store.wideMode() ? " active" : ""}`}
                          onClick={() => store.setWideMode(true)}
                          title="Wide"
                        >
                          <Maximize2 size={13} />
                        </button>
                      </div>
                      <Show when={store.openaiKey()}>
                        <button
                          class="mode-btn mode-btn-summarize"
                          onClick={handleSummarize}
                          disabled={summarizing() || !msg.body?.content}
                        >
                          <Sparkles size={13} />{" "}
                          {summarizing() ? "Summarizing..." : "Summarize"}
                        </button>
                      </Show>
                    </div>
                  </div>

                  <Show when={summary() || summaryError()}>
                    <div class="summary-block">
                      <button
                        class="summary-toggle"
                        onClick={() => setSummaryOpen(!summaryOpen())}
                      >
                        <Sparkles size={14} />
                        <span>Summary</span>
                        {summaryOpen() ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                      </button>
                      <Show when={summaryOpen()}>
                        <Show when={summaryError()}>
                          <p class="summary-error">{summaryError()}</p>
                        </Show>
                        <Show when={summary()}>
                          <p class="summary-text">{summary()}</p>
                        </Show>
                      </Show>
                    </div>
                  </Show>

                  <hr class="article-divider" />

                  <Show
                    when={msg.body?.content}
                    fallback={
                      <div class="loading-skeleton expanded-body-skeleton">
                        <div class="skeleton-line" />
                        <div class="skeleton-line" />
                        <div class="skeleton-line" />
                        <div class="skeleton-line" />
                        <div class="skeleton-line" />
                      </div>
                    }
                  >
                    <Show
                      when={store.viewMode() === "reader"}
                      fallback={
                        <ArticleOriginal
                          html={msg.body?.content || ""}
                          dark={isExpandedDark()}
                        />
                      }
                    >
                      <ArticleBody
                        html={msg.body?.content || ""}
                        themeClass={props.articleThemeClass}
                      />
                    </Show>
                  </Show>
                </div>
              </div>

              <nav class="expanded-bottombar">
                <button
                  class={`nav-btn ${msg.isRead ? "nav-btn-read-done" : "nav-btn-read"}`}
                  onClick={() =>
                    msg.isRead ? handleMarkUnread(msg) : handleMarkRead(msg)
                  }
                  title={msg.isRead ? "Mark unread" : "Mark read"}
                >
                  <Check size={18} />
                  <span class="nav-label">{msg.isRead ? "Read" : "Mark read"}</span>
                </button>
                <button
                  class={`nav-btn nav-btn-flag${flagged() ? " flagged" : ""}`}
                  onClick={() => handleToggleFlag(msg)}
                  title={flagged() ? "Remove flag" : "Flag for later"}
                >
                  <Flag size={18} fill={flagged() ? "currentColor" : "none"} />
                  <span class="nav-label">{flagged() ? "Unflag" : "Flag"}</span>
                </button>
              </nav>
            </div>
          );
        }}
      </Show>
    </>
  );
}
