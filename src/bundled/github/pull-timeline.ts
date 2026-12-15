// A pull request's conversation, oldest first as on GitHub: comments, reviews
// and what happened to it. The panel reads it on its own, never through the
// pull request store, whose batched, polled snapshot it would slow and whose
// change check its rotating media links would trip on every read.
import { GitHubError, type GitHubCli } from "./gh";

export type TimelineActor = Readonly<{
  login: string;
  url?: string | undefined;
  avatar?: string | undefined;
}>;

export type TimelineLink = Readonly<{ label: string; url: string }>;

export type TimelineItem = Readonly<
  { id: string; createdAt?: string | undefined } & (
    | {
        kind: "comment";
        author: TimelineActor;
        url?: string | undefined;
        body: string;
        bodyHtml?: string | undefined;
        /** Why the comment was hidden, when it was. */
        minimized?: string | undefined;
      }
    | {
        kind: "review";
        author: TimelineActor;
        url?: string | undefined;
        state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
        body: string;
        bodyHtml?: string | undefined;
        minimized?: string | undefined;
        /** Inline comments the review left on the diff. */
        inline: number;
      }
    | {
        kind: "commit";
        author: TimelineActor;
        oid: string;
        headline: string;
        url?: string | undefined;
      }
    | {
        kind: "event";
        /** GitHub's type, such as MergedEvent. */
        type: string;
        actor: TimelineActor;
        /** What the actor did, after their name. */
        text: string;
        link?: TimelineLink | undefined;
        /** A label's name, shown as a chip. */
        label?: string | undefined;
      }
  )
>;

export type TimelinePage = Readonly<{
  items: readonly TimelineItem[];
  /** Where the next earlier page starts, while there is one. */
  before?: string | undefined;
  archived: boolean;
  locked: boolean;
}>;

const ITEM_TYPES = [
  "ISSUE_COMMENT",
  "PULL_REQUEST_REVIEW",
  "PULL_REQUEST_COMMIT",
  "HEAD_REF_FORCE_PUSHED_EVENT",
  "REVIEW_REQUESTED_EVENT",
  "REVIEW_REQUEST_REMOVED_EVENT",
  "REVIEW_DISMISSED_EVENT",
  "LABELED_EVENT",
  "UNLABELED_EVENT",
  "CROSS_REFERENCED_EVENT",
  "READY_FOR_REVIEW_EVENT",
  "CONVERT_TO_DRAFT_EVENT",
  "CLOSED_EVENT",
  "REOPENED_EVENT",
  "MERGED_EVENT",
  "HEAD_REF_DELETED_EVENT",
];

const ACTOR = "actor{login avatarUrl}";
const REVIEWER =
  "requestedReviewer{__typename ... on User{login} ... on Team{name} ... on Bot{login} ... on Mannequin{login}}";
const SOURCE =
  "source{__typename ... on Issue{title url number repository{nameWithOwner}} ... on PullRequest{title url number repository{nameWithOwner}}}";

export const TIMELINE_QUERY = `query($owner:String!,$name:String!,$number:Int!,$before:String){
  repository(owner:$owner,name:$name){isArchived pullRequest(number:$number){locked
    timelineItems(last:50,before:$before,itemTypes:[${ITEM_TYPES.join(",")}]){
      pageInfo{hasPreviousPage startCursor}
      nodes{__typename
        ... on IssueComment{id url createdAt body bodyHTML isMinimized minimizedReason author{login avatarUrl}}
        ... on PullRequestReview{id url createdAt submittedAt state body bodyHTML isMinimized minimizedReason author{login avatarUrl} comments{totalCount}}
        ... on PullRequestCommit{id url commit{abbreviatedOid messageHeadline committedDate author{name user{login avatarUrl}}}}
        ... on HeadRefForcePushedEvent{id createdAt ${ACTOR} beforeCommit{abbreviatedOid} afterCommit{abbreviatedOid}}
        ... on ReviewRequestedEvent{id createdAt ${ACTOR} ${REVIEWER}}
        ... on ReviewRequestRemovedEvent{id createdAt ${ACTOR} ${REVIEWER}}
        ... on ReviewDismissedEvent{id createdAt ${ACTOR} review{author{login}}}
        ... on LabeledEvent{id createdAt ${ACTOR} label{name}}
        ... on UnlabeledEvent{id createdAt ${ACTOR} label{name}}
        ... on CrossReferencedEvent{id createdAt ${ACTOR} ${SOURCE}}
        ... on ReadyForReviewEvent{id createdAt ${ACTOR}}
        ... on ConvertToDraftEvent{id createdAt ${ACTOR}}
        ... on ClosedEvent{id createdAt ${ACTOR}}
        ... on ReopenedEvent{id createdAt ${ACTOR}}
        ... on MergedEvent{id createdAt ${ACTOR} mergeRefName commit{abbreviatedOid url}}
        ... on HeadRefDeletedEvent{id createdAt ${ACTOR} headRefName}
      }}}}}`;

type Login = { login?: string | null; avatarUrl?: string | null } | null;
type Commit = { abbreviatedOid?: string; url?: string } | null;
type Node = {
  __typename?: string;
  id?: string;
  createdAt?: string;
  submittedAt?: string;
  url?: string;
  body?: string;
  bodyHTML?: string;
  isMinimized?: boolean;
  minimizedReason?: string | null;
  state?: string;
  author?: Login;
  actor?: Login;
  comments?: { totalCount?: number };
  commit?:
    | (Commit & {
        messageHeadline?: string;
        committedDate?: string;
        author?: { name?: string | null; user?: Login } | null;
      })
    | null;
  beforeCommit?: Commit;
  afterCommit?: Commit;
  requestedReviewer?: { login?: string; name?: string } | null;
  review?: { author?: Login } | null;
  label?: { name?: string } | null;
  source?: {
    url?: string;
    number?: number;
    title?: string;
    repository?: { nameWithOwner?: string };
  } | null;
  mergeRefName?: string;
  headRefName?: string;
};
type TimelineData = {
  repository?: {
    isArchived?: boolean;
    pullRequest?: {
      locked?: boolean;
      timelineItems?: {
        pageInfo?: { hasPreviousPage?: boolean; startCursor?: string | null };
        nodes?: (Node | null)[];
      };
    } | null;
  } | null;
};

const time = (value: unknown) =>
  typeof value === "string" && Number.isFinite(Date.parse(value))
    ? value
    : undefined;
const web = (value: unknown) =>
  typeof value === "string" && /^https?:\/\//i.test(value) ? value : undefined;
const text = (value: unknown) => (typeof value === "string" ? value : "");

function actor(value: Login | undefined): TimelineActor {
  const login = value?.login;
  return {
    login: login || "ghost",
    // A deleted account has no page.
    url:
      login && /^[a-z0-9-]+(\[bot\])?$/i.test(login)
        ? `https://github.com/${encodeURIComponent(login.replace(/\[bot\]$/, ""))}`
        : undefined,
    avatar:
      value?.avatarUrl &&
      /^https:\/\/avatars\.githubusercontent\.com\//.test(value.avatarUrl)
        ? value.avatarUrl
        : undefined,
  };
}

const minimized = (node: Node) =>
  node.isMinimized
    ? text(node.minimizedReason).toLowerCase().replaceAll("_", " ") || "hidden"
    : undefined;

const reviewer = (value?: { login?: string; name?: string } | null) =>
  value?.login ?? value?.name ?? "someone";

function parseNode(node: Node): TimelineItem | undefined {
  const id = node.id;
  if (typeof id !== "string") return undefined;
  const createdAt = time(node.createdAt);
  const event = (description: string, extra?: Partial<TimelineItem>) =>
    ({
      id,
      createdAt,
      kind: "event",
      type: node.__typename ?? "",
      actor: actor(node.actor),
      text: description,
      ...extra,
    }) as TimelineItem;
  switch (node.__typename) {
    case "IssueComment":
      return {
        id,
        createdAt,
        kind: "comment",
        author: actor(node.author),
        url: web(node.url),
        body: text(node.body),
        bodyHtml: text(node.bodyHTML) || undefined,
        minimized: minimized(node),
      };
    case "PullRequestReview": {
      const state = node.state;
      // PENDING is the viewer's own review, not yet submitted.
      if (
        state !== "APPROVED" &&
        state !== "CHANGES_REQUESTED" &&
        state !== "COMMENTED" &&
        state !== "DISMISSED"
      )
        return undefined;
      const body = text(node.body);
      const inline = Number(node.comments?.totalCount) || 0;
      // A comment review without text holds only inline comments.
      if (state === "COMMENTED" && !body.trim() && !inline) return undefined;
      return {
        id,
        createdAt: time(node.submittedAt) ?? createdAt,
        kind: "review",
        author: actor(node.author),
        url: web(node.url),
        state,
        body,
        bodyHtml: text(node.bodyHTML) || undefined,
        minimized: minimized(node),
        inline,
      };
    }
    case "PullRequestCommit": {
      const commit = node.commit;
      if (!commit?.abbreviatedOid) return undefined;
      const user = commit.author?.user;
      return {
        id,
        createdAt: time(commit.committedDate),
        kind: "commit",
        author: user?.login
          ? actor(user)
          : { login: text(commit.author?.name) || "ghost" },
        oid: commit.abbreviatedOid,
        headline: text(commit.messageHeadline),
        url: web(node.url),
      };
    }
    case "HeadRefForcePushedEvent": {
      const before = node.beforeCommit?.abbreviatedOid;
      const after = node.afterCommit?.abbreviatedOid;
      return event(
        before && after
          ? `force-pushed from ${before} to ${after}`
          : "force-pushed the branch",
      );
    }
    case "ReviewRequestedEvent":
      return event(
        `requested a review from ${reviewer(node.requestedReviewer)}`,
      );
    case "ReviewRequestRemovedEvent":
      return event(
        `removed the review request for ${reviewer(node.requestedReviewer)}`,
      );
    case "ReviewDismissedEvent":
      return event(
        node.review?.author?.login
          ? `dismissed ${node.review.author.login}’s review`
          : "dismissed a review",
      );
    case "LabeledEvent":
    case "UnlabeledEvent": {
      const name = text(node.label?.name);
      if (!name) return undefined;
      return event(node.__typename === "LabeledEvent" ? "added" : "removed", {
        label: name,
      } as Partial<TimelineItem>);
    }
    case "CrossReferencedEvent": {
      const source = node.source;
      const url = web(source?.url);
      // Null when the reference is somewhere the viewer can't see.
      if (!source || !url) return undefined;
      const repository = text(source.repository?.nameWithOwner);
      return event("mentioned this in", {
        link: {
          label: `${repository}#${source.number} ${text(source.title)}`.trim(),
          url,
        },
      } as Partial<TimelineItem>);
    }
    case "ReadyForReviewEvent":
      return event("marked this ready for review");
    case "ConvertToDraftEvent":
      return event("converted this to a draft");
    case "ClosedEvent":
      return event("closed this");
    case "ReopenedEvent":
      return event("reopened this");
    case "MergedEvent": {
      const oid = node.commit?.abbreviatedOid;
      const into = text(node.mergeRefName);
      const url = web(node.commit?.url);
      if (!oid || !url) return event("merged this");
      return event("merged commit", {
        link: { label: into ? `${oid} into ${into}` : oid, url },
      } as Partial<TimelineItem>);
    }
    case "HeadRefDeletedEvent":
      return event(
        node.headRefName
          ? `deleted the ${text(node.headRefName)} branch`
          : "deleted the branch",
      );
  }
  return undefined;
}

/** One page of the conversation, ending at `before` or at the newest. */
export async function readTimeline(
  gh: GitHubCli,
  pull: Readonly<{ owner: string; name: string; number: number }>,
  before?: string,
  signal?: AbortSignal,
): Promise<TimelinePage> {
  const data = await gh<TimelineData>(
    TIMELINE_QUERY,
    { ...pull, before: before ?? null },
    signal,
  );
  const found = data.repository?.pullRequest;
  if (!data.repository || !found) throw new Error("GitHub did not return it.");
  const connection = found.timelineItems;
  const info = connection?.pageInfo;
  return {
    items: (connection?.nodes ?? []).flatMap((node) => {
      const item = node && parseNode(node);
      return item ? [item] : [];
    }),
    before:
      info?.hasPreviousPage && info.startCursor ? info.startCursor : undefined,
    archived: !!data.repository.isArchived,
    locked: !!found.locked,
  };
}

/** The newest page read again over what is shown. A page that reaches the
 * start is the whole conversation. Otherwise it replaces what is shown from
 * its first item on, so a deleted item goes; with no overlap, the earlier
 * pages shown no longer join up with it and go too. */
export function mergeNewest(
  shown: TimelinePage | undefined,
  newest: TimelinePage,
): TimelinePage {
  if (!shown || !newest.before) return newest;
  const first = newest.items[0]?.id;
  const cut = shown.items.findIndex((item) => item.id === first);
  if (cut < 0) return newest;
  return {
    ...newest,
    items: [...shown.items.slice(0, cut), ...newest.items],
    before: shown.before,
  };
}

/** An earlier page ahead of what is shown. */
export function mergeEarlier(
  shown: TimelinePage,
  earlier: TimelinePage,
): TimelinePage {
  const ids = new Set(shown.items.map((item) => item.id));
  return {
    ...shown,
    items: [
      ...earlier.items.filter((item) => !ids.has(item.id)),
      ...shown.items,
    ],
    before: earlier.before,
  };
}

/** What the conversation shows: GitHub closes a pull request as it merges
 * it, and says so twice. */
export function visibleItems(items: readonly TimelineItem[]) {
  return items.filter(
    (item, index) =>
      !(
        item.kind === "event" &&
        item.type === "ClosedEvent" &&
        items[index - 1]?.kind === "event" &&
        (items[index - 1] as { type: string }).type === "MergedEvent"
      ),
  );
}

/** Reads the HTML bodies of up to 100 comments and reviews at once, by id. */
export async function readBodies(
  gh: GitHubCli,
  ids: readonly string[],
  signal?: AbortSignal,
) {
  type Answer = { nodes?: ({ id?: string; bodyHTML?: string } | null)[] };
  let data: Answer;
  try {
    data = await gh<Answer>(
      "query($ids:[ID!]!){nodes(ids:$ids){... on IssueComment{id bodyHTML} ... on PullRequestReview{id bodyHTML}}}",
      { ids },
      signal,
    );
  } catch (error) {
    // A deleted comment is an error for its own node alone; GitHub still
    // answers the rest.
    if (
      !(error instanceof GitHubError) ||
      typeof error.data !== "object" ||
      !error.data
    )
      throw error;
    data = error.data as Answer;
  }
  const bodies = new Map<string, string>();
  for (const node of data.nodes ?? []) {
    const id = text(node?.id);
    const bodyHtml = text(node?.bodyHTML);
    if (id && bodyHtml) bodies.set(id, bodyHtml);
  }
  return bodies;
}

/** Posts a top-level comment, as GitHub's comment box at the end does. */
export async function addComment(
  gh: GitHubCli,
  subjectId: string,
  body: string,
) {
  await gh(
    "mutation($input:AddCommentInput!){addComment(input:$input){clientMutationId}}",
    { input: { subjectId, body } },
  );
}
