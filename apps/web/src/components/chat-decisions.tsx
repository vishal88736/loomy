"use client";

/** Shared decision UI. Callers own submission, whether in chat or a local example. */
import { useState } from "react";
import { ArrowUp, Check, LoaderCircle, ShieldCheck } from "lucide-react";
import { ApiError, message } from "@/lib/api";
import type { Approval, UserQuestion, QuestionAnswer } from "@/lib/contracts";
import { Button } from "./ui/button";

/** Offer a direct single choice or collect several options and a written answer. */
export function QuestionCard({ item, answer, active, submit }: {
  item: UserQuestion;
  answer?: QuestionAnswer;
  active: boolean;
  submit: (answer: QuestionAnswer) => Promise<unknown>;
}) {
  const [choices, setChoices] = useState<string[]>([]);
  const [custom, setCustom] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  async function send(value: QuestionAnswer) {
    if (!active || pending) return;
    setPending(true);
    setError(undefined);
    try { await submit(value); }
    catch (cause) {
      setError(cause instanceof ApiError && cause.status === 404 ? "This question is no longer pending." : message(cause));
      setPending(false);
    }
  }
  if (answer || !active) return <div className="border-l-2 pl-3 text-sm wrap-anywhere">
    <p className="text-muted-foreground">{item.question}</p>
    {answer && <p className="mt-1 font-medium">{[...answer.choices, answer.custom].filter(Boolean).join(", ")}</p>}
  </div>;
  return <form aria-label="Answer question" className="w-full max-w-lg rounded-2xl border bg-card p-3 text-sm shadow-xs"
    onSubmit={event => {
      event.preventDefault();
      if (choices.length || custom.trim()) void send({choices, ...(custom.trim() ? {custom: custom.trim()} : {})});
    }}>
    <fieldset disabled={pending} className="min-w-0">
      <legend className="w-full px-2 pt-1 pb-2 font-semibold wrap-anywhere">{item.question}</legend>
      {item.options.length > 0 && (
        <>
          {item.multiple && <p className="px-2 pb-2 text-xs text-muted-foreground">Select all that apply</p>}
          <div onKeyDown={event => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
            const index = buttons.indexOf(event.target as HTMLButtonElement);
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const step = event.key === "ArrowDown" ? 1 : -1;
              buttons[(index + step + buttons.length) % buttons.length]?.focus();
            } else if (/^[1-6]$/.test(event.key) && !event.repeat) {
              buttons[Number(event.key) - 1]?.click();
            }
          }}>
            {item.options.map((option, index) => {
              const selected = choices.includes(option);
              return <Button key={option} type="button" variant="ghost" aria-pressed={item.multiple ? selected : undefined}
                className="h-auto min-h-11 w-full justify-start gap-3 rounded-lg px-2 text-left whitespace-normal aria-pressed:bg-muted"
                onClick={() => {
                  if (!item.multiple) void send({choices:[option]});
                  else setChoices(selected ? choices.filter(value => value !== option) : [...choices, option]);
                }}>
                <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-md border bg-background font-mono text-xs text-muted-foreground">
                  {selected ? <Check /> : index + 1}
                </span>
                <span className="min-w-0 wrap-anywhere">{option}</span>
              </Button>;
            })}
          </div>
        </>
      )}
      <div className={item.options.length > 0 ? "mt-2 flex items-center gap-2 border-t pt-2" : "flex items-center gap-2"}>
        <input aria-label="Custom answer" placeholder="Type your own answer…" maxLength={2000}
          className="h-10 min-w-0 flex-1 rounded-lg bg-transparent px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
          value={custom} onChange={event => setCustom(event.target.value)} />
        <Button type="submit" aria-label="Submit answer" className="rounded-full" size="icon"
          disabled={!choices.length && !custom.trim()}>{pending ? <LoaderCircle className="animate-spin" /> : <ArrowUp className="size-5" />}</Button>
      </div>
      {error && <p role="alert" className="mt-2 text-destructive">{error}</p>}
    </fieldset>
  </form>;
}

export function ApprovalCard({ approval, decide }: { approval: Approval; decide: (approved: boolean) => Promise<void> }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  async function answer(approved: boolean) {
    setPending(true); setError(undefined);
    try { await decide(approved); }
    catch (cause) { setError(cause instanceof ApiError && cause.status === 409 ? "This approval is no longer pending." : message(cause)); }
    finally { setPending(false); }
  }
  return <section aria-label="Approval required" className="max-w-lg rounded-xl border bg-card p-3 text-sm">
    <h3 className="flex items-center gap-2 font-semibold"><ShieldCheck className="size-4" /> Approval {approval.status === "pending" ? "required" : approval.status}</h3>
    <p className="my-2 text-muted-foreground break-words">{approval.summary}</p>
    {approval.preview !== undefined && <pre className="my-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-sans">{approval.preview}</pre>}
    {approval.status === "pending" && <div className="flex gap-2"><Button disabled={pending} variant="outline" onClick={() => void answer(false)}>Deny</Button><Button disabled={pending} onClick={() => void answer(true)}>Approve</Button></div>}
    {error && <p role="alert" className="mt-2 text-destructive">{error}</p>}
  </section>;
}
