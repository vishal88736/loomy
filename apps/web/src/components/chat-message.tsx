"use client";

/** Controls shared by sent messages and streamed assistant bubbles. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy, Ellipsis, Reply } from "lucide-react";
import type { ReplyQuote } from "@/lib/contracts";
import { messageTime } from "@/lib/message-time";
import { useSwipeable } from "react-swipeable";
import { Message, MessageContent } from "./ai-elements/message";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu";

export function ReplyPreview({ quote, botName }: { quote: ReplyQuote; botName: string }) {
  return <div className="min-w-0 truncate border-l-2 border-current/35 pl-2 text-sm">
    <div className="text-xs font-medium">{quote.eventId ? botName : "You"}</div>
    <span className="opacity-75">{quote.text || "Image"}</span>
  </div>;
}

type MessageProps = {
  quote: ReplyQuote;
  at: string;
  onReply: (quote: ReplyQuote) => void;
};

const replyDistance = 60;

/** Track inward swipes on the bubble only. Leave vertical scrolling and rich content alone. */
export function ChatMessage({ children, sender, ...props }: MessageProps & { children: ReactNode; sender: string }) {
  const { quote, onReply } = props;
  const assistant = !!quote.eventId;
  const direction = assistant ? 1 : -1;
  const tracking = useRef(false);
  const [distance, setDistance] = useState(0);
  function resetSwipe() {
    tracking.current = false;
    setDistance(0);
  }
  const swipe = useSwipeable({
    swipeDuration: 700,
    onSwipeStart: ({ absX, absY, deltaX, event }) => {
      tracking.current = window.matchMedia("(width < 48rem)").matches &&
        deltaX * direction > 0 && absX > absY * 2 &&
        event.target instanceof Element && !event.target.closest("a, button, pre, table");
    },
    onSwiping: ({ deltaX, absY }) => {
      if (tracking.current) setDistance(deltaX * direction > absY * 2 ? Math.min(Math.abs(deltaX), replyDistance) : 0);
    },
    onSwiped: ({ deltaX, absY }) => {
      const travel = deltaX * direction;
      if (tracking.current && travel >= replyDistance && travel > absY * 2) onReply(quote);
    },
    onTouchEndOrOnMouseUp: resetSwipe,
  });
  return <Message from={assistant ? "assistant" : "user"} className="relative">
    <span className="sr-only">{sender} <time dateTime={props.at}>{messageTime(props.at)}</time></span>
    {distance > 0 && <Reply aria-hidden className={`absolute size-4 ${assistant ? "left-2" : "right-2 -scale-x-100"}`}
      style={{ opacity: distance === replyDistance ? 1 : distance / (2 * replyDistance) }} />}
    <MessageContent {...swipe} data-testid={assistant ? "assistant-reply" : undefined}
      data-swiping={distance > 0 || undefined}
      onTouchStart={event => { if (event.touches.length > 1) resetSwipe(); }}
      onTouchCancel={resetSwipe}
      className={`relative ${assistant ? "" : "whitespace-pre-wrap"} ${distance ? "" : "motion-safe:transition-transform"}`}
      style={distance ? { transform: `translateX(${direction * distance * 0.6}px)` } : undefined}>
      {children}
    </MessageContent>
    <MessageActions {...props} />
  </Message>;
}

function MessageActions({ quote, at, onReply }: MessageProps) {
  const [feedback, setFeedback] = useState("");
  const replying = useRef(false);
  const assistant = !!quote.eventId;
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(""), 1800);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(quote.text);
      setFeedback("Copied");
    } catch {
      setFeedback("Couldn’t copy");
    }
  }
  return <span className={`message-actions relative flex shrink-0 items-center text-muted-foreground ${assistant ? "-mr-2 md:pl-1" : "-ml-2 flex-row-reverse md:pr-1"}`}>
    <Button type="button" size="icon" variant="ghost" aria-label="Reply" title="Reply"
      className="hidden md:inline-flex" onClick={() => onReply(quote)}>
      <Reply className={assistant ? "" : "-scale-x-100"} />
    </Button>
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="icon" variant="ghost" aria-label="More message options" title="More">
          {feedback === "Copied" ? <Check /> : <Ellipsis />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={assistant ? "start" : "end"} className="w-max min-w-40 rounded-xl" onCloseAutoFocus={event => {
        if (replying.current) {
          event.preventDefault();
          replying.current = false;
          onReply(quote);
        }
      }}>
        <time dateTime={at} className="block px-2 py-1.5 text-xs text-muted-foreground">{messageTime(at)}</time>
        <DropdownMenuItem className="py-2 md:hidden" onSelect={() => { replying.current = true; }}><Reply />Reply</DropdownMenuItem>
        {quote.text && <DropdownMenuItem className="py-2" onSelect={copy}><Copy />Copy</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
    {feedback && <span role="status" className="absolute bottom-full left-1/2 -translate-x-1/2 rounded-lg bg-popover px-2 py-1 text-xs whitespace-nowrap shadow-sm">{feedback}</span>}
  </span>;
}
