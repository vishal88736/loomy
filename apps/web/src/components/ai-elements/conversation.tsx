"use client";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ArrowDownIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { StickToBottom, useStickToBottomContext } from "use-stick-to-bottom";

export type ConversationProps = ComponentProps<typeof StickToBottom>;

export const Conversation = ({ className, ...props }: ConversationProps) => (
  <StickToBottom
    className={cn("relative flex-1 overflow-y-hidden", className)}
    initial="instant"
    resize="instant"
    role="log"
    {...props}
  />
);

export type ConversationContentProps = ComponentProps<typeof StickToBottom.Content> & {
  firstId?: string;
  lastId?: string;
  initialScrollTop?: number;
  onLeave: (scrollTop?: number) => void;
  onNearTop?: () => void;
};

/** Position history before paint and keep the same row under the reader when older turns arrive. */
export const ConversationContent = ({
  className, firstId, lastId, initialScrollTop, onLeave, onNearTop, ...props
}: ConversationContentProps) => {
  const { scrollRef, contentRef, state, stopScroll } = useStickToBottomContext();
  const [opening] = useState(initialScrollTop);
  const first = useRef<Element | null>(null);
  const nearTop = useEffectEvent(() => {
    if (!onNearTop || state.isNearBottom) return;
    if (state.isAtBottom) stopScroll();
    onNearTop();
  });

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    if (opening !== undefined) stopScroll();
    scroller.scrollTop = opening ?? state.targetScrollTop;
    let previousTop = scroller.scrollTop;
    if (opening !== undefined && previousTop < 400) nearTop();
    const checkTop = () => {
      // A jump to the latest message can also pass through the prefetch area.
      const top = scroller.scrollTop;
      if (top < 400 && top < previousTop) nearTop();
      previousTop = top;
    };
    scroller.addEventListener("scroll", checkTop, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", checkTop);
      onLeave(state.isNearBottom ? undefined : scroller.scrollTop);
    };
  }, [scrollRef, state, stopScroll, opening, onLeave]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const next = contentRef.current?.firstElementChild ?? null;
    const previous = first.current;
    if (scroller && next && previous && previous !== next && previous.isConnected) {
      // Measure at commit time so scrolling while the request was in flight is preserved.
      scroller.scrollTop += previous.getBoundingClientRect().top - next.getBoundingClientRect().top;
    } else if (scroller && state.isAtBottom) {
      scroller.scrollTop = state.targetScrollTop;
    }
    first.current = next;
  }, [firstId, lastId, scrollRef, contentRef, state]);

  return (
    <StickToBottom.Content
      className={cn("flex flex-col gap-3 p-4", className)}
      {...props}
    />
  );
};

export type ConversationEmptyStateProps = ComponentProps<"div"> & {
  title?: string;
  description?: string;
  icon?: React.ReactNode;
};

export const ConversationEmptyState = ({
  className,
  title = "No messages yet",
  description = "Start a conversation to see messages here",
  icon,
  children,
  ...props
}: ConversationEmptyStateProps) => (
  <div
    className={cn(
      "flex size-full flex-col items-center justify-center gap-3 p-8 text-center",
      className,
    )}
    {...props}
  >
    {children ?? (
      <>
        {icon && <div className="text-muted-foreground">{icon}</div>}
        <div className="space-y-1">
          <h3 className="font-medium text-sm">{title}</h3>
          {description && (
            <p className="text-muted-foreground text-sm">{description}</p>
          )}
        </div>
      </>
    )}
  </div>
);

export type ConversationScrollButtonProps = ComponentProps<typeof Button>;

export const ConversationScrollButton = ({
  className,
  ...props
}: ConversationScrollButtonProps) => {
  const { isAtBottom, scrollToBottom } = useStickToBottomContext();

  const handleScrollToBottom = useCallback(() => {
    scrollToBottom();
  }, [scrollToBottom]);

  return (
    !isAtBottom && (
      <Button
        className={cn(
          "absolute bottom-4 left-[50%] translate-x-[-50%] rounded-full dark:bg-background dark:hover:bg-muted",
          className,
        )}
        onClick={handleScrollToBottom}
        size="icon"
        type="button"
        variant="outline"
        {...props}
      >
        <ArrowDownIcon className="size-4" />
      </Button>
    )
  );
};
