"use client";

/** Small illustrations shared by the sign-in screen and the bot inbox. */
import Image from "next/image";
import { useRef, type ReactNode } from "react";

/** The folded plane is drawn around its center so it can bank along the dashed line. */
function Plane() {
  return <g stroke="#241c1a" strokeWidth="4" strokeLinejoin="round" strokeLinecap="round">
    <path d="M-53-7L54-32L-2 35L-21 18L-35 34L-33 6Z" fill="#fffdf5" />
    <path d="M-52-7L54-32L-33 6Z" fill="#f07656" />
    <path d="M-33 6L54-32L-26 13L-35 34Z" fill="#5685cc" />
    <path d="M-35 34L-26 13L-21 18M-26 13L-2 35" fill="none" />
    <path d="M-42-6L-19-10L-34-3L4-15L-27-2" fill="none" stroke="#d33e28" strokeWidth="2" />
  </g>;
}

export function EmptyInboxArt() {
  return <BotPortrait>
    <Image unoptimized src="/mascots/loomy-sit.png" alt="" width={144} height={139} className="h-36 w-auto object-contain" />
  </BotPortrait>;
}

const flight = "M283 151C351 208 447 158 436 115C427 80 379 95 381 129C383 171 482 204 593 105";

/** Replay the paper plane's loop on hover, tap or keyboard activation. */
export function Landscape({ className }: { className: string }) {
  const plane = useRef<SVGGElement>(null);
  const accents = useRef<SVGPathElement>(null);

  function fly() {
    const target = plane.current;
    if (!target || target.getAnimations().length || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const timing = { duration: 1450, easing: "ease-out" };
    target.animate([
      { offsetDistance: "100%", opacity: 1 },
      { offsetDistance: "100%", opacity: 0, offset: 0.09 },
      { offsetDistance: "0%", opacity: 0, offset: 0.1 },
      { offsetDistance: "7%", opacity: 1, offset: 0.18 },
      { offsetDistance: "100%", opacity: 1 },
    ], timing);
    accents.current?.animate([
      { opacity: 1 },
      { opacity: 0, offset: 0.09 },
      { opacity: 0, offset: 0.95 },
      { opacity: 1 },
    ], timing);
  }

  return <div className={`landscape ${className}`}>
    <button type="button" className="paper-flight" aria-label="Fly the paper plane"
      onPointerEnter={(event) => { if (event.pointerType === "mouse") fly(); }}
      onClick={fly}>
      <svg viewBox="0 0 960 320" aria-hidden>
        <path d={flight} fill="none" stroke="#241c1a" strokeWidth="3" strokeDasharray="11 12" strokeLinecap="round" />
        <g ref={plane} style={{ offsetPath: `path("${flight}")`, offsetDistance: "100%", offsetRotate: "auto 40deg" }}>
          <Plane />
        </g>
        <path ref={accents} d="M663 66l19-17m-15 24 17-5m-15 15 13 5" stroke="#241c1a" strokeWidth="3" strokeLinecap="round" />
      </svg>
    </button>
  </div>;
}

/** Keep the ink accents outside the live character's canvas and pointer target. */
export function BotPortrait({ children }: { children: ReactNode }) {
  return <div className="bot-portrait relative isolate flex items-center justify-center">
    <svg aria-hidden viewBox="0 0 200 116" overflow="visible" className="pointer-events-none absolute -z-10 h-[125%] max-w-none" fill="none">
      <g className="portrait-brush" fill="var(--sun)">
        <path opacity=".26" d="M16 76Q50 34 164 21L152 27L175 23L167 30L182 32L171 36L187 36L180 43L187 47Q125 49 35 92L49 80L22 87L28 81L13 85Z"/>
        <path opacity=".45" d="M21 65Q74 29 167 18Q96 30 21 65M46 92Q100 61 185 48Q104 67 46 92"/>
      </g>
      <g className="portrait-doodle" stroke="var(--ink)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M48 36l-11-7m17 0-6-15m14 10 2-8M151 78q13-5 14-13c2-9-9-5-7 1q2 6 18 5"/>
        <path fill="var(--sun)" d="M154 19l5 9 10 3-9 4-3 10-4-9-10-3 9-4zM34 69l3 7 8 1-6 5 1 8-7-5-8 3 3-8-5-6 8 1z"/>
      </g>
    </svg>
    {children}
  </div>;
}
