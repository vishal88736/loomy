import type { ComponentProps, HTMLAttributes } from "react";
import { Streamdown } from "streamdown";
import { cn } from "@/lib/utils";

export type MessageProps = HTMLAttributes<HTMLDivElement> & {
  from: "user" | "assistant";
};

export const Message = ({ className, from, ...props }: MessageProps) => (
  <div
    className={cn(
      "flex w-full items-center",
      from === "user" ? "is-user flex-row-reverse" : "is-assistant",
      className,
    )}
    {...props}
  />
);

export type MessageContentProps = ComponentProps<"div">;

/** Cap each bubble's width and provide the neutral surface used for assistant replies. */
export const MessageContent = ({
  children,
  className,
  ...props
}: MessageContentProps) => (
  <div
    className={cn(
      "flex w-fit min-w-0 max-w-[90%] flex-col gap-2 overflow-hidden wrap-anywhere chat-bubble text-foreground md:max-w-[82%]",
      className,
    )}
    {...props}
  >
    {children}
  </div>
);

/** Render streamed assistant text and keep browser images in the artifact viewer. */
export const MessageResponse = ({ children, streaming }: { children: string; streaming: boolean }) => (
  <Streamdown
    className="min-w-0 wrap-anywhere"
    disallowedElements={["img"]}
    mode={streaming ? "streaming" : "static"}
    skipHtml
  >
    {children}
  </Streamdown>
);
