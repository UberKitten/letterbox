import type { IRequest } from "itty-router";
import type { Env } from "./env";
import { withAuth } from "./middleware";

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";
const MESSAGE_SELECT =
  "id,subject,from,receivedDateTime,body,isRead,parentFolderId,flag,categories";
// Lite selection — no body. Newsletter bodies can be 100KB+ and dominate
// list response time. bodyPreview is a server-trimmed plain-text excerpt.
const MESSAGE_LIST_SELECT =
  "id,subject,from,receivedDateTime,bodyPreview,isRead,parentFolderId,flag,categories";
const PAGE_SIZE = 20;

const MAX_RETRIES = 3;
const MAX_RETRY_WAIT_MS = 5_000;

async function graphFetch(
  path: string,
  accessToken: string,
  options: RequestInit = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    ...(options.headers as Record<string, string>),
  };

  // Retry 429 (and 503) with Retry-After when Graph provides it, otherwise
  // exponential backoff with jitter. Capped so the client doesn't time out
  // waiting for us.
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const res = await fetch(`${GRAPH_BASE}${path}`, { ...options, headers });
    if (res.status !== 429 && res.status !== 503) return res;
    if (attempt === MAX_RETRIES) return res;

    const retryAfter = res.headers.get("retry-after");
    let waitMs: number;
    if (retryAfter) {
      const seconds = Number(retryAfter);
      waitMs = Number.isFinite(seconds) ? seconds * 1000 : 1000;
    } else {
      waitMs = Math.min(500 * Math.pow(2, attempt), MAX_RETRY_WAIT_MS);
    }
    waitMs = Math.min(waitMs, MAX_RETRY_WAIT_MS);
    // Drain the body so the connection can be reused.
    await res.arrayBuffer().catch(() => {});
    await new Promise((r) => setTimeout(r, waitMs + Math.random() * 100));
  }
  // Unreachable — loop returns on success or final attempt.
  throw new Error("graphFetch: retry loop exited unexpectedly");
}

async function getAllFolders(
  accessToken: string,
  parentId?: string,
): Promise<any[]> {
  const path = parentId
    ? `/me/mailFolders/${parentId}/childFolders?$top=100&$select=id,displayName,parentFolderId,unreadItemCount,totalItemCount,childFolderCount`
    : `/me/mailFolders?$top=100&$select=id,displayName,parentFolderId,unreadItemCount,totalItemCount,childFolderCount`;

  const res = await graphFetch(path, accessToken);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Graph API error: ${res.status} ${text}`);
  }

  const data: { value: any[] } = await res.json();
  const folders = data.value;

  // Recurse in small batches — Promise.all on every folder with children
  // fans out beyond Graph's MailboxConcurrency limit and 429s with
  // ApplicationThrottled (especially with deep / wide folder trees).
  const childFetchers = folders
    .filter((f: any) => f.childFolderCount > 0)
    .map((folder: any) => async () => {
      folder.childFolders = await getAllFolders(accessToken, folder.id);
    });
  await batchedPromises(childFetchers, 4);

  return folders;
}

function buildFilter(
  filter?: string | null,
  category?: string | null,
): string | null {
  const parts: string[] = [];

  switch (filter) {
    case "unread":
      parts.push("isRead eq false");
      break;
    case "read":
      parts.push("isRead eq true");
      break;
    case "flagged":
      parts.push("flag/flagStatus eq 'flagged'");
      break;
  }

  if (category) {
    parts.push(`categories/any(c:c eq '${category}')`);
  }

  return parts.length > 0 ? parts.join(" and ") : null;
}

// Run promises in batches to avoid Graph MailboxConcurrency throttling
async function batchedPromises<T>(
  fns: (() => Promise<T>)[],
  batchSize: number,
): Promise<T[]> {
  const results: T[] = [];
  for (let i = 0; i < fns.length; i += batchSize) {
    const batch = fns.slice(i, i + batchSize);
    const batchResults = await Promise.all(batch.map((fn) => fn()));
    results.push(...batchResults);
  }
  return results;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function graphRoutes(router: any) {
  router.get("/api/folders", withAuth, async (request: IRequest, env: Env) => {
    const folders = await getAllFolders(request.accessToken);
    return Response.json({ folders });
  });

  // Unified message endpoint — works for single or multiple folders
  // Fetches a page of messages from all selected folders, merges by date
  router.get(
    "/api/folders/:folderId/messages",
    withAuth,
    async (request: IRequest, env: Env) => {
      const { folderId } = request.params;
      const url = new URL(request.url);
      const skip = parseInt(url.searchParams.get("skip") || "0", 10);
      const before = url.searchParams.get("before");
      const lite = url.searchParams.get("lite") === "true";
      const filter = url.searchParams.get("filter") || "unread";
      const category = url.searchParams.get("category");

      const filterStr = buildFilter(filter, category);
      const isFlagged = filter === "flagged";
      const select = lite ? MESSAGE_LIST_SELECT : MESSAGE_SELECT;
      const fetchCount = before
        ? PAGE_SIZE + 1
        : skip + PAGE_SIZE + 1;

      const cursorClause = before ? `receivedDateTime lt ${before}` : null;
      const combinedFilter = [filterStr, cursorClause]
        .filter(Boolean)
        .join(" and ") || null;

      let path = `/me/mailFolders/${folderId}/messages?$top=${fetchCount}&$select=${select}`;
      if (!isFlagged) {
        path += `&$orderby=receivedDateTime desc`;
      }
      if (combinedFilter) {
        path += `&$filter=${encodeURIComponent(combinedFilter)}`;
      }

      const res = await graphFetch(path, request.accessToken);
      if (!res.ok) {
        const text = await res.text();
        console.log("single folder fetch error:", res.status, text);
        return new Response(text, { status: res.status });
      }

      const data: { value: any[]; "@odata.nextLink"?: string } = await res.json();
      const allMessages = data.value;
      if (isFlagged) {
        allMessages.sort(
          (a: any, b: any) =>
            new Date(b.receivedDateTime).getTime() -
            new Date(a.receivedDateTime).getTime(),
        );
      }

      let page: any[];
      let totalCount: number;
      let nextCursor: string | null = null;
      if (before !== null) {
        page = allMessages.slice(0, PAGE_SIZE);
        const hasMore = !!data["@odata.nextLink"] || allMessages.length > PAGE_SIZE;
        totalCount = hasMore ? page.length + 1 : page.length;
        nextCursor =
          hasMore && page.length > 0
            ? page[page.length - 1].receivedDateTime
            : null;
      } else {
        page = allMessages.slice(skip, skip + PAGE_SIZE);
        const hasMore = !!data["@odata.nextLink"] || allMessages.length > skip + PAGE_SIZE;
        totalCount = hasMore
          ? Math.max(allMessages.length, skip + PAGE_SIZE + 1)
          : allMessages.length;
        if (page.length > 0 && hasMore) {
          nextCursor = page[page.length - 1].receivedDateTime;
        }
      }

      return Response.json({
        messages: page,
        totalCount,
        startIndex: skip,
        nextCursor,
      });
    },
  );

  router.get(
    "/api/messages/aggregate",
    withAuth,
    async (request: IRequest, env: Env) => {
      const url = new URL(request.url);
      const folderIds = (url.searchParams.get("folderIds") || "")
        .split(",")
        .filter(Boolean);
      const skip = parseInt(url.searchParams.get("skip") || "0", 10);
      const before = url.searchParams.get("before"); // ISO date — cursor
      const lite = url.searchParams.get("lite") === "true";
      const filter = url.searchParams.get("filter") || "unread";
      const category = url.searchParams.get("category");

      if (folderIds.length === 0) {
        return Response.json({
          messages: [],
          totalCount: 0,
          startIndex: 0,
          nextCursor: null,
        });
      }

      const filterStr = buildFilter(filter, category);
      const isFlagged = filter === "flagged";
      const select = lite ? MESSAGE_LIST_SELECT : MESSAGE_SELECT;
      // With a cursor we only need PAGE_SIZE+1 candidates per folder. Without,
      // we still need enough to satisfy skip (legacy path for Reader).
      const perFolder = before
        ? PAGE_SIZE + 1
        : Math.max(skip + PAGE_SIZE + 1, 25);

      // Merge cursor with existing filter — Graph wants a single $filter.
      const cursorClause = before
        ? `receivedDateTime lt ${before}`
        : null;
      const combinedFilter = [filterStr, cursorClause]
        .filter(Boolean)
        .join(" and ") || null;

      // Batch folder requests to avoid MailboxConcurrency throttling
      const folderFetchers = folderIds.map((folderId) => async () => {
        // Omit $orderby for flagged — Graph rejects flag filter + orderby combo
        let path = `/me/mailFolders/${folderId}/messages?$top=${perFolder}&$select=${select}`;
        if (!isFlagged) {
          path += `&$orderby=receivedDateTime desc`;
        }
        if (combinedFilter) {
          path += `&$filter=${encodeURIComponent(combinedFilter)}`;
        }
        const res = await graphFetch(path, request.accessToken);
        if (!res.ok) {
          const errText = await res.text();
          console.log("fetch error for folder", folderId, res.status, errText);
          return { messages: [] as any[], hasMore: false };
        }
        const data: { value: any[]; "@odata.nextLink"?: string } = await res.json();
        return { messages: data.value, hasMore: !!data["@odata.nextLink"] };
      });

      const results = await batchedPromises(folderFetchers, 4);
      const allMessages = results.flatMap((r) => r.messages);
      const anyHasMore = results.some((r) => r.hasMore);

      allMessages.sort(
        (a, b) =>
          new Date(b.receivedDateTime).getTime() -
          new Date(a.receivedDateTime).getTime(),
      );

      // Cursor mode: take the first PAGE_SIZE; nextCursor is the last message's date.
      // Skip mode (legacy): slice by skip as before.
      let page: any[];
      let totalCount: number;
      let nextCursor: string | null = null;
      if (before !== null) {
        page = allMessages.slice(0, PAGE_SIZE);
        // hasMore if any folder still had a nextLink, or if we got > PAGE_SIZE merged.
        const hasMore = anyHasMore || allMessages.length > PAGE_SIZE;
        totalCount = hasMore ? page.length + 1 : page.length;
        nextCursor =
          hasMore && page.length > 0
            ? page[page.length - 1].receivedDateTime
            : null;
      } else {
        page = allMessages.slice(skip, skip + PAGE_SIZE);
        totalCount = anyHasMore
          ? Math.max(allMessages.length, skip + PAGE_SIZE + 1)
          : allMessages.length;
        if (page.length > 0 && (anyHasMore || allMessages.length > skip + PAGE_SIZE)) {
          nextCursor = page[page.length - 1].receivedDateTime;
        }
      }

      return Response.json({
        messages: page,
        totalCount,
        startIndex: skip,
        nextCursor,
      });
    },
  );

  router.get(
    "/api/categories",
    withAuth,
    async (request: IRequest, env: Env) => {
      const res = await graphFetch(
        "/me/outlook/masterCategories",
        request.accessToken,
      );
      if (!res.ok) {
        const text = await res.text();
        return new Response(text, { status: res.status });
      }
      const data: { value: any[] } = await res.json();
      return Response.json({ categories: data.value });
    },
  );

  router.get(
    "/api/messages/:messageId",
    withAuth,
    async (request: IRequest, env: Env) => {
      const { messageId } = request.params;
      const res = await graphFetch(
        `/me/messages/${messageId}?$select=${MESSAGE_SELECT}`,
        request.accessToken,
      );
      if (!res.ok) {
        const text = await res.text();
        return new Response(text, { status: res.status });
      }
      const data = await res.json();
      return Response.json(data);
    },
  );

  router.patch(
    "/api/messages/:messageId/read",
    withAuth,
    async (request: IRequest, env: Env) => {
      const { messageId } = request.params;
      const res = await graphFetch(
        `/me/messages/${messageId}`,
        request.accessToken,
        {
          method: "PATCH",
          body: JSON.stringify({ isRead: true }),
        },
      );
      if (!res.ok) {
        const text = await res.text();
        return new Response(text, { status: res.status });
      }
      return Response.json({ ok: true });
    },
  );

  router.patch(
    "/api/messages/:messageId/unread",
    withAuth,
    async (request: IRequest, env: Env) => {
      const { messageId } = request.params;
      const res = await graphFetch(
        `/me/messages/${messageId}`,
        request.accessToken,
        {
          method: "PATCH",
          body: JSON.stringify({ isRead: false }),
        },
      );
      if (!res.ok) {
        const text = await res.text();
        return new Response(text, { status: res.status });
      }
      return Response.json({ ok: true });
    },
  );

  router.patch(
    "/api/messages/:messageId/flag",
    withAuth,
    async (request: IRequest, env: Env) => {
      const { messageId } = request.params;
      const body = (await request.json()) as { flagged?: boolean };
      const flagStatus = body?.flagged ? "flagged" : "notFlagged";
      const res = await graphFetch(
        `/me/messages/${messageId}`,
        request.accessToken,
        {
          method: "PATCH",
          body: JSON.stringify({ flag: { flagStatus } }),
        },
      );
      if (!res.ok) {
        const text = await res.text();
        return new Response(text, { status: res.status });
      }
      return Response.json({ ok: true });
    },
  );

  router.patch(
    "/api/preferences",
    withAuth,
    async (request: IRequest, env: Env) => {
      const body = await request.json();
      await env.SESSIONS.put(
        `prefs:${request.session.userId}`,
        JSON.stringify(body),
      );
      return Response.json({ ok: true });
    },
  );

  router.get(
    "/api/preferences",
    withAuth,
    async (request: IRequest, env: Env) => {
      const raw = await env.SESSIONS.get(
        `prefs:${request.session.userId}`,
      );
      return Response.json(
        raw ? JSON.parse(raw) : { selectedFolderIds: [] },
      );
    },
  );
}
