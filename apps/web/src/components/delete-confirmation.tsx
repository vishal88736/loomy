"use client";
/** Separate, explicit confirmations for a whole bot and a single workflow. */
import { useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { message } from "@/lib/api";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "./ui/dialog";

export function DeleteConfirmation({ kind, name, onClose, onConfirm }: {
  kind: "bot" | "workflow";
  name: string;
  onClose(): void;
  onConfirm(): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const cancel = useRef<HTMLButtonElement>(null);
  const bot = kind === "bot";

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await onConfirm();
      onClose();
    } catch (cause) {
      setError(message(cause));
      setBusy(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent showCloseButton={false} className="rounded-2xl p-5"
      onOpenAutoFocus={event => { event.preventDefault(); cancel.current?.focus(); }}>
      <DialogHeader>
        <DialogTitle>{bot ? "Delete bot and chat?" : "Delete workflow?"}</DialogTitle>
        <DialogDescription className="break-words leading-relaxed">
          {bot
            ? <>This permanently removes <strong>{name}</strong>, its chat, uploaded images, workflows and schedules. Your connected accounts and items in other apps stay intact.</>
            : <>This permanently removes all versions of <strong>{name}</strong> and stops its schedules. Your chat, other workflows and items in connected apps stay intact.</>}
        </DialogDescription>
      </DialogHeader>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button ref={cancel} type="button" variant="outline" size="lg" disabled={busy} onClick={onClose}>Cancel</Button>
        <Button type="button" variant="destructive" size="lg" disabled={busy} onClick={() => void confirm()}>
          <Trash2 />{busy ? "Deleting…" : bot ? "Delete bot" : "Delete workflow"}
        </Button>
      </div>
    </DialogContent>
  </Dialog>;
}
