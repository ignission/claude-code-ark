import type { Messages } from "../ja";

export const todo: Messages["todo"] = {
  startInRepo: (repoName: string) => `Start in ${repoName}`,
  openStarted: (label: string) => `Go to ${label}`,
  finishStarted: "Done",
  finishStartedConfirmTitle: "Mark TODO as done",
  finishStartedConfirm: (label: string) =>
    `Delete the session and worktree of ${label} and mark this TODO as done? Uncommitted changes will be lost.`,
  finishStartedConfirmAction: "Delete and mark done",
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
