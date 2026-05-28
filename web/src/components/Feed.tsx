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

function findFolder(folders: FolderInfo[], id: string): FolderInfo | undefined {
  for (const f of folders) {
    if (f.id === id) return f;
    if (f.childFolders) {
      const found = findFolder(f.childFolders, id);
      if (found) return found;
    }
  }
}

function snippet(html: string): string {
  const text = htmlToText(html).replace(/\s+/g, " ").trim();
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

export default function Feed(props: Props) {
  const [messages, setMessages] = createSignal<EmailMessage[]>([]);
  const [totalCount, setTotalCount] = createSignal(0);
  const [loading, setLoading] = createSignal(false);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [expanded, setExpanded] = createSignal<EmailMessage | null>(null);

  // Summary state for expanded view
  const [summary, setSummary] = createSignal<string | null>(null);
  const [summaryOpen, setSummaryOpen] = createSignal(true);
  const [summarizing, setSummarizing] = createSignal(false);
  const [summaryError, setSummaryError] = createSignal<string | null>(null);
  let summaryMessageId = "";

  // Track ongoing fetches to prevent races on filter change
  let fetchGen = 0;

  let sentinelRef: HTMLDivElement | undefined;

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
      return;
    }

    const gen = ++fetchGen;
    setLoading(true);
    setError(null);

    try {
      const res = await getMessages({
        folderIds,
        skip: 0,
        filter: store.statusFilter(),
        category: store.categoryFilter(),
      });
      if (gen !== fetchGen) return;
      setMessages(res.messages);
      setTotalCount(res.totalCount);
    } catch (e: any) {
      if (gen !== fetchGen) return;
      setError(e.message);
    } finally {
      if (gen === fetchGen) setLoading(false);
    }
  }

  async function loadMore() {
    if (loadingMore() || loading()) return;
    const current = messages();
    if (current.length >= totalCount()) return;
    const folderIds = store.selectedFolderIds();
    if (folderIds.length === 0) return;

    const gen = fetchGen;
    setLoadingMore(true);

    try {
      const res = await getMessages({
        folderIds,
        skip: current.length,
        filter: store.statusFilter(),
        category: store.categoryFilter(),
      });
      if (gen !== fetchGen) return;
      // De-dupe by id in case of overlap
      const seen = new Set(current.map((m) => m.id));
      const incoming = res.messages.filter((m) => !seen.has(m.id));
      setMessages([...current, ...incoming]);
      setTotalCount(res.totalCount);
    } catch (e: any) {
      if (gen !== fetchGen) return;
      setError(e.message);
    } finally {
      if (gen === fetchGen) setLoadingMore(false);
    }
  }

  // Reload when filter/folder changes
  createEffect(() => {
    filterKey();
    loadFirstPage();
  });

  // Infinite scroll: observe sentinel at the bottom
  onMount(() => {
    if (!sentinelRef) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          loadMore();
        }
      },
      { rootMargin: "400px" },
    );
    observer.observe(sentinelRef);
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
      setExpanded(null);
    }
  }

  onMount(() => {
    document.addEventListener("keydown", onKeyDown);
  });
  onCleanup(() => {
    document.removeEventListener("keydown", onKeyDown);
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
                      <div class="skeleton-line" style="width: 40%" />
                      <div class="skeleton-line" style="width: 70%; height: 1.5em" />
                      <div class="skeleton-line" style="width: 100%" />
                      <div class="skeleton-line" style="width: 95%" />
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
                        onClick={() => setExpanded(msg)}
                      >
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
                          <Show when={flagged()}>
                            <span class="feed-card-flag-badge">
                              <Flag size={11} fill="currentColor" />
                            </span>
                          </Show>
                        </div>

                        <h2 class="feed-card-title">{msg.subject}</h2>
                        <p class="feed-card-snippet">{snippet(msg.body?.content || "")}</p>

                        <div class="feed-card-actions">
                          <button
                            class={`feed-card-btn ${msg.isRead ? "feed-card-btn-done" : "feed-card-btn-read"}`}
                            onClick={(e) =>
                              msg.isRead
                                ? handleMarkUnread(msg, e)
                                : handleMarkRead(msg, e)
                            }
                            title={msg.isRead ? "Mark unread" : "Mark read"}
                          >
                            <Check size={14} />
                            <span>{msg.isRead ? "Read" : "Mark read"}</span>
                          </button>
                          <button
                            class={`feed-card-btn feed-card-btn-flag${flagged() ? " flagged" : ""}`}
                            onClick={(e) => handleToggleFlag(msg, e)}
                            title={flagged() ? "Remove flag" : "Flag for later"}
                          >
                            <Flag
                              size={14}
                              fill={flagged() ? "currentColor" : "none"}
                            />
                            <span>{flagged() ? "Unflag" : "Flag"}</span>
                          </button>
                        </div>
                      </article>
                    );
                  }}
                </For>

                <div ref={sentinelRef} class="feed-sentinel">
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
            <div class="expanded-overlay">
              <div class="expanded-topbar">
                <button
                  class="header-btn"
                  onClick={() => setExpanded(null)}
                  title="Back to feed"
                >
                  <X size={20} />
                </button>
                <div class="expanded-topbar-actions">
                  <button
                    class={`feed-card-btn ${msg.isRead ? "feed-card-btn-done" : "feed-card-btn-read"}`}
                    onClick={() =>
                      msg.isRead ? handleMarkUnread(msg) : handleMarkRead(msg)
                    }
                  >
                    <Check size={14} />
                    <span>{msg.isRead ? "Read" : "Mark read"}</span>
                  </button>
                  <button
                    class={`feed-card-btn feed-card-btn-flag${flagged() ? " flagged" : ""}`}
                    onClick={() => handleToggleFlag(msg)}
                  >
                    <Flag size={14} fill={flagged() ? "currentColor" : "none"} />
                    <span>{flagged() ? "Unflag" : "Flag"}</span>
                  </button>
                </div>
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
                          disabled={summarizing()}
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
                </div>
              </div>
            </div>
          );
        }}
      </Show>
    </>
  );
}
