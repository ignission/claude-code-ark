/**
 * 図を表示していない (図が無い、選んでいない、読めない) ときに、ボードのペインに出す
 * 未完了のTODOの一覧。TODOはタブで一覧にせず図の上で見せるが、図が無いと図の中の層が
 * 動かず、TODOがどこにも出なくなる。ボタンと押したときの操作は図の中と同じもの
 * (board-todo.ts の判定と DiagramPane の操作) を使う
 */

import type { BoardTodoAction, BoardTodoItem } from "@/lib/board-todo";
import { m } from "@/lib/i18n";
import { cn } from "@/lib/utils";

const TONE_CLASS: Record<BoardTodoItem["buttons"][number]["tone"], string> = {
  plain: "border-border bg-background text-foreground hover:bg-accent",
  done: "border-emerald-500/50 bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/25 dark:text-emerald-300",
  open: "border-amber-500/50 bg-amber-500/15 text-amber-700 hover:bg-amber-500/25 dark:text-amber-300",
};

export function BoardTodoList({
  items,
  onAction,
}: {
  items: readonly BoardTodoItem[];
  onAction: (id: string, action: BoardTodoAction) => void;
}) {
  const open = items.filter(item => !item.done);
  if (open.length === 0) return null;
  return (
    <section
      data-testid="board-todo-list"
      aria-label={m.todo.boardTray}
      className="w-full max-w-md text-left"
    >
      <h3 className="mb-1 text-xs font-semibold text-muted-foreground">
        {m.todo.boardTray} ({open.length})
      </h3>
      <ul className="space-y-1.5">
        {open.map(item => (
          <li
            key={item.id}
            className="rounded-lg border border-border px-3 py-2 text-sm text-foreground"
          >
            <p>{item.text}</p>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {item.buttons.map(button => (
                <button
                  key={button.action}
                  type="button"
                  onClick={() => onAction(item.id, button.action)}
                  className={cn(
                    "inline-flex min-h-8 items-center rounded-md border px-2.5 text-xs font-medium transition-colors",
                    TONE_CLASS[button.tone]
                  )}
                >
                  {button.label}
                </button>
              ))}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
