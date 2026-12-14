import type { Messages } from "../ja";

export const todo: Messages["todo"] = {
  scopeSession: "This session",
  scopeAll: "All",
  empty: "No parked topics",
  doneCount: (count: number) => `Done (${count})`,
  markDone: "Mark as done",
  markUndone: "Mark as not done",
  talkHere: "Discuss in the original session",
  talkInNewWorktree: "Discuss in a new worktree",
  startInRepo: (repoName: string) => `Start in ${repoName}`,
  openStarted: (label: string) => `Go to ${label}`,
  finishStarted: "Done",
  finishStartedConfirmTitle: "Mark TODO as done",
  finishStartedConfirm: (label: string) =>
    `Delete the session and worktree of ${label} and mark this TODO as done? Uncommitted changes will be lost.`,
  finishStartedConfirmAction: "Delete and mark done",
  remove: "Remove TODO",
  startedHere: "Started in this session",
  startedIn: (label: string | null) =>
    `→ Started in ${label ?? "a deleted worktree"}`,
  deletedWorktree: "Deleted worktree",
  boardTalkHere: "Discuss here",
  boardNewWorktree: "New worktree",
  boardUndone: "Undo",
  boardRemove: "Remove",
  boardTray: "TODOs not on the board",
  api: {
    noResponse: "No response from the server",
  },
  draftOrigin: (branch: string) =>
    `(Branched TODO. Original branch: ${branch})`,
};
