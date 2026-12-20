/** Provider requests and receipt checks for collaboration actions. */
import { ProviderError } from "./store.js";
import { type AdapterProxy, ID_RE, SLACK_CH_RE, requireRepository, SPACE_RE, assertMatch, asText } from "./adapter-input.js";

/** Run only after account and capability checks in invokeAdapter. */
export async function collaborationActions(
  capability: "forms.create" | "forms.update" | "chat.message.update" | "slack.message.update" | "github.issue.update" | "notion.block.update",
  args: Record<string, unknown>,
  isLive: boolean,
  proxy: AdapterProxy,
) {
  switch (capability) {
    case "forms.create": {
      const title = asText(args.title, "title", 500);
      if (!isLive) {
        return {
          demo: true,
          formId: "demo-form-created",
          title,
          responderUri: "https://docs.google.com/forms/d/demo-form-created/viewform",
          created: true,
        };
      }
      const created = await proxy<{
        formId?: string;
        info?: { title?: string; documentTitle?: string };
        revisionId?: string;
        responderUri?: string;
      }>("google-forms", "https://forms.googleapis.com/v1/forms", "POST", {
        info: { title, documentTitle: title },
      });
      const formId = typeof created?.formId === "string" ? created.formId.trim() : "";
      const returnedTitle = typeof created?.info?.title === "string" ? created.info.title : "";
      if (!formId || returnedTitle !== title) {
        throw new ProviderError(502, "Google Forms did not confirm form creation");
      }
      const documentTitle = typeof created?.info?.documentTitle === "string" ? created.info.documentTitle : undefined;
      const revisionId = typeof created?.revisionId === "string" ? created.revisionId : undefined;
      const responderUri =
        typeof created?.responderUri === "string" && created.responderUri.startsWith("https://docs.google.com/forms/")
          ? created.responderUri
          : undefined;
      return {
        formId,
        title: returnedTitle,
        ...(documentTitle !== undefined ? { documentTitle } : {}),
        ...(revisionId !== undefined ? { revisionId } : {}),
        ...(responderUri !== undefined ? { responderUri } : {}),
        created: true,
      };
    }

    case "forms.update": {
      const formId = assertMatch(args.formId, ID_RE, "formId");
      const title = asText(args.title, "title", 500);
      if (!isLive) {
        return { demo: true, formId, title, updated: true };
      }
      const updated = await proxy<{
        form?: { formId?: string; info?: { title?: string }; revisionId?: string };
        replies?: unknown[];
        writeControl?: { requiredRevisionId?: string };
      }>(
        "google-forms",
        `https://forms.googleapis.com/v1/forms/${encodeURIComponent(formId)}:batchUpdate`,
        "POST",
        {
          includeFormInResponse: true,
          requests: [
            {
              updateFormInfo: {
                info: { title },
                updateMask: "title",
              },
            },
          ],
        },
      );
      const returnedFormId = typeof updated?.form?.formId === "string" ? updated.form.formId.trim() : "";
      const returnedTitle = typeof updated?.form?.info?.title === "string" ? updated.form.info.title : "";
      const badReplies = Array.isArray(updated?.replies) && updated.replies.length !== 1;
      if (badReplies || returnedFormId !== formId || returnedTitle !== title) {
        throw new ProviderError(502, "Google Forms did not confirm form title update");
      }
      const revisionId = typeof updated?.form?.revisionId === "string" ? updated.form.revisionId : undefined;
      const requiredRevisionId =
        typeof updated?.writeControl?.requiredRevisionId === "string" ? updated.writeControl.requiredRevisionId : undefined;
      return {
        formId: returnedFormId,
        title: returnedTitle,
        ...(revisionId !== undefined ? { revisionId } : {}),
        ...(requiredRevisionId !== undefined ? { requiredRevisionId } : {}),
        updated: true,
      };
    }

    case "chat.message.update": {
      const space = assertMatch(args.space, SPACE_RE, "space");
      const spaceId = space.slice("spaces/".length);
      const messageId = assertMatch(
        args.messageId,
        /^(?=.{3,128}$)[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/,
        "messageId",
      );
      const text = asText(args.text, "text", 4000);
      const name = `${space}/messages/${messageId}`;
      if (!isLive) {
        return { demo: true, name, space, messageId, text, updated: true };
      }
      const updated = await proxy<{
        name?: string;
        text?: string;
        lastUpdateTime?: string;
        space?: { name?: string };
      }>(
        "google-chat",
        `https://chat.googleapis.com/v1/spaces/${encodeURIComponent(spaceId)}/messages/${encodeURIComponent(messageId)}?updateMask=text`,
        "PATCH",
        { text },
      );
      const returnedName = typeof updated?.name === "string" ? updated.name : "";
      const returnedText = typeof updated?.text === "string" ? updated.text : "";
      const returnedSpace = typeof updated?.space?.name === "string" ? updated.space.name : undefined;
      if (returnedName !== name || returnedText !== text || (returnedSpace !== undefined && returnedSpace !== space)) {
        throw new ProviderError(502, "Google Chat did not confirm message update");
      }
      const lastUpdateTime = typeof updated?.lastUpdateTime === "string" ? updated.lastUpdateTime : undefined;
      return {
        name: returnedName,
        space,
        messageId,
        text: returnedText,
        ...(lastUpdateTime !== undefined ? { lastUpdateTime } : {}),
        updated: true,
      };
    }

    case "slack.message.update": {
      const channel = assertMatch(args.channel, SLACK_CH_RE, "channel");
      const ts = assertMatch(args.ts, /^[0-9]{1,16}\.[0-9]{1,12}$/, "ts");
      const text = asText(args.text, "text", 4000);
      if (!isLive) {
        return { demo: true, channel, ts, text, updated: true };
      }
      const res = await proxy<{
        ok?: boolean;
        error?: string;
        channel?: string;
        ts?: string;
        text?: string;
        message?: { text?: string };
      }>("slack", "https://slack.com/api/chat.update", "POST", { channel, ts, text });
      if (res?.ok !== true) {
        throw new ProviderError(502, "Slack did not confirm the message update");
      }
      const topText = typeof res.text === "string" ? res.text : undefined;
      const msgText = typeof res.message?.text === "string" ? res.message.text : undefined;
      const returnedText = topText ?? msgText;
      const matchesSlackText = (actual: string): boolean =>
        actual === text ||
        actual.replace(/&(amp|lt|gt);/g, (entity) => (entity === "&amp;" ? "&" : entity === "&lt;" ? "<" : ">")) ===
          text;
      if (
        res.channel !== channel ||
        res.ts !== ts ||
        returnedText === undefined ||
        !matchesSlackText(returnedText) ||
        (topText !== undefined && msgText !== undefined && !matchesSlackText(msgText))
      ) {
        throw new ProviderError(502, "Slack did not confirm message update");
      }
      return {
        ok: true,
        channel: res.channel,
        ts: res.ts,
        text: returnedText,
        updated: true,
      };
    }

    case "github.issue.update": {
      const repo = requireRepository(args.repo);
      const [owner, repoName] = repo.split("/");
      if (!owner || !repoName || owner === "." || owner === ".." || repoName === "." || repoName === "..") {
        throw new ProviderError(400, "Invalid repo");
      }
      const rawIssueNumber = typeof args.issueNumber === "number" && Number.isSafeInteger(args.issueNumber) && args.issueNumber > 0
        ? String(args.issueNumber)
        : args.issueNumber;
      const issueNumberStr = assertMatch(rawIssueNumber, /^[1-9][0-9]{0,9}$/, "issueNumber");
      const issueNumber = Number(issueNumberStr);
      if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
        throw new ProviderError(400, "Invalid issueNumber");
      }
      const title = asText(args.title, "title", 256);
      if (!isLive) {
        return {
          demo: true,
          repo,
          issueNumber: issueNumberStr,
          number: issueNumber,
          title,
          htmlUrl: `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/issues/${issueNumber}`,
          updated: true,
        };
      }
      const updated = await proxy<{
        number?: number;
        title?: string;
        state?: string;
        html_url?: string;
        repository_url?: string;
      }>(
        "github",
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/issues/${issueNumber}`,
        "PATCH",
        { title },
        {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      );
      const expectedApiRepoUrl = `https://api.github.com/repos/${owner}/${repoName}`.toLowerCase();
      const expectedRepoPrefix = `https://github.com/${owner}/${repoName}/`.toLowerCase();
      const repoUrl = typeof updated?.repository_url === "string" ? updated.repository_url : "";
      const htmlUrl = typeof updated?.html_url === "string" ? updated.html_url : "";
      const repoUrlMatches = repoUrl === "" || repoUrl.toLowerCase() === expectedApiRepoUrl;
      const htmlUrlMatches =
        htmlUrl === "" ||
        htmlUrl.toLowerCase() === `${expectedRepoPrefix}issues/${issueNumber}` ||
        htmlUrl.toLowerCase() === `${expectedRepoPrefix}pull/${issueNumber}`;
      if (
        updated?.number !== issueNumber ||
        updated?.title !== title ||
        !repoUrlMatches ||
        !htmlUrlMatches ||
        (repoUrl === "" && htmlUrl === "")
      ) {
        throw new ProviderError(502, "GitHub did not confirm issue update");
      }
      const state = typeof updated.state === "string" ? updated.state : undefined;
      return {
        repo,
        issueNumber: issueNumberStr,
        number: issueNumber,
        title,
        ...(state !== undefined ? { state } : {}),
        ...(htmlUrl !== "" ? { htmlUrl } : {}),
        updated: true,
      };
    }

    case "notion.block.update": {
      const blockId = assertMatch(args.blockId, ID_RE, "blockId");
      const text = asText(args.text, "text", 2000);
      if (!isLive) {
        return { demo: true, blockId, type: "paragraph", text, updated: true };
      }
      const updated = await proxy<{
        object?: string;
        id?: string;
        type?: string;
        last_edited_time?: string;
        paragraph?: {
          rich_text?: ({ plain_text?: string; text?: { content?: string } } | null | undefined)[];
        };
      }>(
        "notion",
        `https://api.notion.com/v1/blocks/${encodeURIComponent(blockId)}`,
        "PATCH",
        {
          paragraph: {
            rich_text: [
              {
                type: "text",
                text: { content: text },
              },
            ],
          },
        },
        { "Notion-Version": "2022-06-28" },
      );
      const returnedId = typeof updated?.id === "string" ? updated.id.trim() : "";
      const uuidRe = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i;
      const normId = (id: string): string => (uuidRe.test(id) ? id.replace(/-/g, "").toLowerCase() : id);
      const richText = updated?.paragraph?.rich_text;
      const returnedText = Array.isArray(richText)
        ? richText
            .map((item) =>
              typeof item?.plain_text === "string"
                ? item.plain_text
                : typeof item?.text?.content === "string"
                  ? item.text.content
                  : "",
            )
            .join("")
        : "";
      if (
        (updated?.object !== undefined && updated.object !== "block") ||
        !returnedId ||
        normId(returnedId) !== normId(blockId) ||
        updated?.type !== "paragraph" ||
        !Array.isArray(richText) ||
        returnedText !== text
      ) {
        throw new ProviderError(502, "Notion did not confirm paragraph block update");
      }
      const lastEditedTime = typeof updated.last_edited_time === "string" ? updated.last_edited_time : undefined;
      return {
        blockId: returnedId,
        type: "paragraph",
        text: returnedText,
        ...(lastEditedTime !== undefined ? { lastEditedTime } : {}),
        updated: true,
      };
    }
  }
}

/** GitHub mixes pull requests into issue pages. Apply the result limit to actual issues. */
export async function listOpenIssues(proxy: AdapterProxy, repo: string) {
  type Row = { number: number; title: string; state?: string; html_url?: string; body?: string | null; pull_request?: unknown };
  const issues = new Map<number, Row>();
  const pageSize = 100;
  for (let page = 1; page <= 5; page++) {
    const url = `https://api.github.com/repos/${repo}/issues?state=open&per_page=${pageSize}&page=${page}`;
    const rows = await proxy<Row[]>("github", url, "GET");
    if (!Array.isArray(rows)) throw new ProviderError(503, "GitHub returned an invalid issue list.");
    for (const item of rows) {
      if (item?.pull_request) continue;
      if (!Number.isSafeInteger(item?.number) || item.number <= 0 || typeof item.title !== "string") {
        throw new ProviderError(503, "GitHub returned incomplete issue details.");
      }
      issues.set(item.number, {
        number: item.number,
        title: item.title,
        state: item.state ?? "open",
        html_url: item.html_url ?? "",
        ...(typeof item.body === "string" && item.body.trim() ? { body: item.body.trim().slice(0, 1000) } : {}),
      });
      if (issues.size === 15) return [...issues.values()];
    }
    if (rows.length < pageSize) return [...issues.values()];
  }
  // A bounded scan containing only pull requests cannot establish that there are no issues.
  if (!issues.size) throw new ProviderError(409, "Only pull requests appeared in the first 500 results. Check GitHub for older issues.");
  return [...issues.values()];
}

/** GitHub's since filter includes edited issues and pull requests. Enforce the creation window locally. */
export async function listNewIssues(proxy: AdapterProxy, repo: string, after: number, through: number) {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(through) || through < after) {
    throw new ProviderError(400, "Invalid GitHub issue window.");
  }
  const issues: import("@loomy/contracts/workflow").IssueEvent[] = [];
  const params = new URLSearchParams({
    state: "all", sort: "created", direction: "desc", per_page: "100",
    since: new Date(Math.max(0, after - 1000)).toISOString().replace(/\.\d{3}Z$/, "Z"),
  });
  type Row = { number: number; created_at: string; title: string; body?: string | null; pull_request?: unknown };
  for (let page = 1; page <= 5; page++) {
    params.set("page", String(page));
    const rows = await proxy<Row[]>("github", "https://api.github.com/repos/" + repo + "/issues?" + params, "GET");
    if (!Array.isArray(rows)) throw new ProviderError(503, "GitHub returned an invalid issue list.");
    for (const item of rows) {
      const created = Date.parse(item?.created_at);
      if (!Number.isFinite(created) || !Number.isSafeInteger(item.number) || item.number <= 0 || typeof item.title !== "string") {
        throw new ProviderError(503, "GitHub returned incomplete issue details.");
      }
      if (item.pull_request || created <= after || created > through) continue;
      issues.push({
        repo, number: item.number, createdAt: item.created_at,
        title: item.title.replace(/[\r\n]+/g, " ").slice(0, 160),
        body: (typeof item.body === "string" && item.body.trim() ? item.body.trim().slice(0, 3000) : "No description provided."),
        url: "https://github.com/" + repo + "/issues/" + item.number,
      });
    }
    if (rows.length < 100 || Date.parse(rows[rows.length - 1].created_at) <= after) return issues.reverse();
  }
  // Never advance a checkpoint when the complete interval could not be read.
  throw new ProviderError(409, "Too many new GitHub issues to process safely. Check the repository and poll interval.");
}
