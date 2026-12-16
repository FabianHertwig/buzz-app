import { GitHubError, type GitHubCli } from "./gh";

type FileViewPage = {
  node: {
    headRefOid: string;
    files: {
      nodes: ({ path: string; viewerViewedState: string } | null)[] | null;
      pageInfo: { endCursor: string | null; hasNextPage: boolean };
    };
  } | null;
};

const filesQuery = `query PullFileViews($id:ID!, $cursor:String) {
  node(id:$id) {
    ... on PullRequest {
      headRefOid
      files(first:100, after:$cursor) {
        nodes { path viewerViewedState }
        pageInfo { endCursor hasNextPage }
      }
    }
  }
}`;

/** The pull request's head moved past the commit this panel shows. */
export class PushedError extends GitHubError {
  constructor() {
    super("New commits were pushed. Retry to see the latest changes.");
  }
}

export async function readPullFileViews(
  gh: GitHubCli,
  id: string,
  head: string,
  signal: AbortSignal,
) {
  const viewed = new Map<string, boolean>();
  let cursor: string | null = null;
  for (;;) {
    const { node }: FileViewPage = await gh(filesQuery, { id, cursor }, signal);
    if (!node?.files)
      throw new GitHubError("GitHub could not list the changed files.");
    if (node.headRefOid !== head) throw new PushedError();
    for (const file of node.files.nodes ?? []) {
      // GitHub reports DISMISSED when a push changes a viewed file.
      if (file) viewed.set(file.path, file.viewerViewedState === "VIEWED");
    }
    if (!node.files.pageInfo.hasNextPage) return viewed;
    const next: string | null = node.files.pageInfo.endCursor;
    if (!next || next === cursor)
      throw new GitHubError("GitHub could not list all changed files.");
    cursor = next;
  }
}

const headQuery = `query PullFileViewHead($id:ID!){
  node(id:$id){... on PullRequest{headRefOid}}
}`;

export async function setPullFileViewed(
  gh: GitHubCli,
  id: string,
  head: string,
  path: string,
  viewed: boolean,
) {
  // The mutations accept only the PR ID and path. Check the displayed head
  // first so a panel waiting for its next refresh cannot mark newer code.
  const { node } = await gh<{ node: { headRefOid: string } | null }>(
    headQuery,
    { id },
  );
  if (node?.headRefOid !== head) throw new PushedError();
  const action = viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
  await gh(
    `mutation UpdatePullFileView($id:ID!,$path:String!){
      ${action}(input:{pullRequestId:$id,path:$path}){clientMutationId}
    }`,
    { id, path },
  );
}
