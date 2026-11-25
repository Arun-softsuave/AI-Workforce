/** Normalised work item – every tracker adapter maps into this shape. */
export interface WorkItem {
  provider: "jira";
  id: string;            // immutable provider id (survives key moves, e.g. PAY-142 -> CORE-88)
  key: string;
  projectKey: string;
  title: string;
  description: string;
  status: string;
  statusCategory?: string;
  assignee?: string;      // provider account id
  assigneeName?: string;
  priority?: string;
  labels: string[];
  issueType?: string;
  url: string;
  /** The parent (an epic in team-managed projects) and its type. */
  parentKey?: string;
  parentType?: string;
  /** Keys of linked issues (Jira issue links: blocks, relates to…) – 1.3: related tickets across repositories. */
  links?: string[];
  updated: string;
  created?: string;
  comments?: { author: string; body: string; created: string }[];
  /** 2.4: the rest of the ticket – the parent's title, linked tickets with title/status, the acceptance-criteria field, attachments, sub-tasks, fix versions. */
  parentTitle?: string;
  linkedIssues?: { key: string; title: string; status: string; how: string }[];
  acceptanceCriteria?: string;
  attachments?: { name: string; mime: string; size: number; url: string }[];
  subtasks?: { key: string; title: string; status: string }[];
  fixVersions?: string[];
}

export interface CiRun {
  id: string;
  repo: string;
  branch: string;
  workflow: string;
  conclusion: string;
  url: string;
  headSha: string;
  updated: string;
}

export interface ConnectionTest {
  ok: boolean;
  account?: string;
  detail?: string;
  scopes?: string[];
}

export const PRIORITY_RANK: Record<string, number> = { Highest: 1, Blocker: 1, High: 2, Critical: 1, Medium: 3, Low: 4, Lowest: 5 };
