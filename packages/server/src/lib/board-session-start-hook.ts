import fs from "node:fs";
import path from "node:path";
import { DIAGRAM_DIR } from "@ark/shared";

export const BOARD_SESSION_START_HOOK_FILENAME =
  "ark-board-session-start-hook.sh";
export const BOARD_TURN_REMINDER_HOOK_FILENAME =
  "ark-board-turn-reminder-hook.sh";

/**
 * Board MCP を使うセッションへ SessionStart hook で渡す説明。
 * ボードは Claude が自由に書いた HTML を見せるだけで、形式や部品の規約は持たない
 * (部品に当てはめさせると、文章を枠に入れただけの図になった)。頼まれていないのに
 * 描かせる文言は、会話の地図の文 (下) のほかには置かない。分岐TODOは、Claude が
 * 自分の判断では足さず、ユーザーに頼まれたとき (入力欄の TODO ボタンを含む) だけ足す。図にTODOを描くときの
 * `data-ark-todo` は、ボタンを付ける層 (diagram-todo-layer.ts) の目印で、置き場所の規約ではない。
 * `data-ark-next` も同じく、次の一手を並べる層 (diagram-next-layer.ts) の目印。
 * `data-ark-last-reply` は、最後の返答を重ねる場所を知らせる層 (diagram-reply-layer.ts) の目印。
 *
 * next_actions の文だけは、頼まれていなくても使うよう促す。人が打たずに選んで進める
 * ための選択肢で、Claude が出さなければ画面に何も出ないため。Ark はセッションへ作業の
 * 進め方を配らない方針 (CLAUDE.md「コンテキスト機構は持たない」) だが、これは Ark の
 * 画面の機能の説明なので Ark から配る、とユーザーが決めた (2026-11-19)。配るのは
 * この既存の hook に足した文だけで、専用の配達の仕組みは持たない。呼ぶのを最後の
 * 返答の前にさせるのは、返答の本文をターンの最後に残すため (音声モードが読み上げるのは
 * ツール呼び出しより後ろの本文)。
 *
 * 会話の地図の文 (短い返答と、毎ターン描き直す地図) も、頼まれていなくても従わせる。
 * 長い返答を読む、議論の現在地を見失う、の2つの負荷を下げるためのもので、利用者は自分の
 * CLAUDE.md を dotfiles で管理しているので Ark から配る、とユーザーが決めた (2026-12-15)。
 * 配り方は next_actions と同じく、この hook に足した文だけ。地図の形は「いま・決まった・
 * 未決・枝」で、1画面に収まるよう足さずに描き直す (会話の中で、ユーザーが試して決めた形)。
 *
 * 文言は実際のセッションで確かめて決めた。「次の一手があれば呼べる」という控えめな1文
 * では呼ばれず (道具は遅延読み込みで、Claude は呼ぶかどうかを検討もしなかった)、
 * 「作業を終えるたびに」「ToolSearch で読み込んで」「忘れて省かない」まで書いて呼ばれた。
 * 単なる質問への回答では呼ばれないことも確かめてある。文言を弱める前に試し直すこと。
 *
 * 会話の地図は、起動時の文だけでは描かれなかった (別のセッションで、文は届いていたのに
 * 26ターン一度も描かなかった。起動時に一度読む文は、会話が進むと効かなくなる)。そこで
 * UserPromptSubmit hook で、毎ターンの依頼に短い念押し (BOARD_TURN_REMINDER) を足す。
 * 「コンテキスト機構は持たない」のもう一つの例外で、ユーザーが決めた (2026-12-16)。
 * 足すのは静的な1文だけで、状態を持たず、描いたかを確かめもしない (確かめて描き直させる
 * Stop hook は、以前壊れた配達装置と同じ型なので選ばなかった)。念押しには地図の「いま」に置く目印
 * (`data-ark-last-reply` と `data-ark-next`) も書く。起動時の文より後に足した目印を、起動済みのセッションにも届けるため。
 *
 * task_start の文の最後は、子の終わりを知る方法 (SendMessage の notify_when_idle)。知らせるのは
 * Claude Code で、Ark は宛先の名前 (peerName) を返すだけ (task-start.ts の「親子」)。
 */
export const BOARD_SESSION_CONTEXT = [
  "This session has a board pane, and board_open opens HTML you wrote in it.",
  "Use it when you want to show something that a picture conveys better than prose, such as a diagram, a screen mockup, or an interactive mock. There is no fixed format and no set of components, so draw freely with HTML / CSS / inline JavaScript to fit what you want to convey.",
  `Write it as a single file at ${DIAGRAM_DIR}/<name>.diagram.html, and put the name to show in the list in <title> (create the parent directory just before writing, only if it does not exist). References to external files, fonts, and images, and network requests, are blocked, so put everything inside the file (images as data URIs or inline SVG). Write links to files in the repository as worktree-relative paths (e.g. src/foo.ts#L10-L24); clicking one opens the file in Ark's file viewer.`,
  'When the user says something like "later" or "put it in the TODOs", add it to this session\'s TODOs with todo_add (after checking the existing ones with todo_list). TODOs are for the human to read later; the human completes and deletes them. When you draw a TODO on a board, put data-ark-todo="<id from todo_list>" on the element that shows it (not inside a link); Ark adds the done and start buttons there and keeps its state current, so do not draw those buttons yourself. Likewise, an empty element with data-ark-next on a board gets the same next_actions buttons that Ark shows above the chat input, and an empty HTML element with data-ark-last-reply gets your last reply.',
  "Every time you finish a piece of work for the user (you edited files, ran commands, or investigated something) and at least one concrete next step exists, call next_actions just before you write your final reply, with one to three next steps (if it is a deferred tool, load it with ToolSearch first). Ark shows them as buttons above the chat input, and tapping one sends its prompt as the user's next message; this is how the user continues without typing, so do not leave it out because it slipped your mind. Call it first and write your reply after it, and do not mention the buttons or repeat the steps in the reply. Skip it only when there is truly no next step, or when you are asking the user a question.",
  `Keep each reply short: the conclusion and the points the user needs, not a full account. Keep a map of the conversation on the board and redraw it at the end of every turn, from the first turn on and even when the turn only answered a question: one file, ${DIAGRAM_DIR}/conversation-map.diagram.html, showing what is being discussed now, what has been decided, what is still open, and the side topics that branched off. Redraw the whole file each time instead of adding to it, so it stays short and fits on one screen without scrolling the chat; Ark shows it in place of the chat history (so until it exists, the user sees only the chat), above the chat input, in a pane often under 700px wide, so lay it out to read well there. Ark follows the system's light or dark theme, so give the map colors for both with prefers-color-scheme. Put an empty HTML element with data-ark-last-reply under "now" (not an SVG element; inside a foreignObject if the map is SVG) so your last reply appears there (the chat history is hidden, so this is where the user reads it), then an empty element with data-ark-next so the next actions appear there, and draw side topics that are TODOs with data-ark-todo.`,
  "To start a child task that proceeds in another worktree, use task_start instead of creating a git worktree yourself (it starts as an Ark session and sends prompt as the first message. The child appears as its own row in Ark's list). Pass repo to start it in another repository. task_list returns the current state and the last reply of each child you started, so call it to learn what a child said; you do not need to ask the child to report back. To learn when a child finishes, send SendMessage({to: peerName, notify_when_idle: true}) with the peerName that task_start and task_list return (if SendMessage is a deferred tool, load it with ToolSearch first); Claude Code tells you once when the child's turn ends, including a pause partway through the work (e.g. waiting for CI in the background), so read the last reply in the notice (or lastReply from task_list) and, if the child is not done yet, send it again to keep waiting. Ark itself never reports a child's progress to you.",
].join("\n");

/** 毎ターンの依頼に足す念押し (上の「会話の地図は、起動時の文だけでは」) */
export const BOARD_TURN_REMINDER = `Ark: before your final reply this turn, redraw the conversation map (${DIAGRAM_DIR}/conversation-map.diagram.html) as the session-start context describes: the whole file, short, for both light and dark, with an empty HTML element with data-ark-last-reply and then an empty data-ark-next element under "now". Do it on every turn, including the first and turns that only answer a question.`;

function posixShellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * SessionStart hook の実体を data dir に生成し、そのパスを返す。
 * hook は静的 JSON を stdout へ返すだけで、文言をコマンド引数へ展開しない。
 */
export function writeBoardSessionStartHookFile(dataDir: string): string {
  return writeContextHookFile(
    path.join(dataDir, BOARD_SESSION_START_HOOK_FILENAME),
    "SessionStart",
    BOARD_SESSION_CONTEXT
  );
}

/** UserPromptSubmit hook の実体 (毎ターンの念押し) を data dir に生成し、そのパスを返す */
export function writeBoardTurnReminderHookFile(dataDir: string): string {
  return writeContextHookFile(
    path.join(dataDir, BOARD_TURN_REMINDER_HOOK_FILENAME),
    "UserPromptSubmit",
    BOARD_TURN_REMINDER
  );
}

function writeContextHookFile(
  hookPath: string,
  hookEventName: "SessionStart" | "UserPromptSubmit",
  additionalContext: string
): string {
  const output = JSON.stringify({
    hookSpecificOutput: { hookEventName, additionalContext },
  });
  const script = `#!/bin/sh\nprintf '%s\\n' ${posixShellQuote(output)}\n`;

  fs.writeFileSync(hookPath, script, { mode: 0o600 });
  // writeFileSync の mode は既存ファイルには適用されないため明示的に矯正する。
  fs.chmodSync(hookPath, 0o600);
  return hookPath;
}

/** settings の command に埋め込むのは hook のパスだけにする。 */
export function boardSessionStartHookCommand(hookPath: string): string {
  return `/bin/sh ${posixShellQuote(hookPath)}`;
}
