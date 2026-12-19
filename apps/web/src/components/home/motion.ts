/** Enhance the landing artwork without making content depend on animation or hydration. */
import { useEffect, useRef } from "react";

/** Move just the inked eyes in SVG units, so the glance scales with each illustration. */
function followPointer(sky: HTMLElement) {
  const faces = Array.from(sky.querySelectorAll<SVGGElement>(".bot-eyes"));
  let frame = 0;

  function glance(event: PointerEvent) {
    if (event.pointerType === "touch") return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const boxes = faces.map(face => face.ownerSVGElement!.getBoundingClientRect());
      faces.forEach((face, i) => {
        const { left, top, width, height } = boxes[i];
        if (!width || !height) return;
        const x = (event.clientX - left) / width - 0.5;
        const y = (event.clientY - top) / height - 0.4;
        face.style.translate = `${4 * Math.tanh(x * 2)}px ${3 * Math.tanh(y * 2)}px`;
      });
    });
  }

  function rest() {
    cancelAnimationFrame(frame);
    for (const face of faces) face.style.removeProperty("translate");
  }

  const controller = new AbortController();
  const { signal } = controller;
  sky.addEventListener("pointermove", glance, { signal });
  sky.addEventListener("pointerleave", rest, { signal });
  sky.addEventListener("pointercancel", rest, { signal });
  window.addEventListener("blur", rest, { signal });
  return () => {
    rest();
    controller.abort();
  };
}

/** Animate once on the way in. Skip the initial viewport and jumps straight to an anchor. */
function revealOnScroll(root: HTMLElement) {
  if (!("IntersectionObserver" in window)) return;
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      if (entry.boundingClientRect.top > window.innerHeight * 0.65 && !entry.target.matches(":focus-within")) {
        entry.target.setAttribute("data-arrived", "");
      }
    }
  });
  const targets = root.querySelectorAll(
    ".features h2, .bento > *, .tour-frame, .app-shelf, .day, .routine-art, .prompt-page, .home-close .sun-face"
  );
  for (const target of targets) {
    if (target.getBoundingClientRect().top >= window.innerHeight) observer.observe(target);
  }
  return () => {
    observer.disconnect();
    targets.forEach(target => target.removeAttribute("data-arrived"));
  };
}

export function useMeadowMotion() {
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    const page = root.current;
    const sky = page?.querySelector<HTMLElement>(".meadow-sky");
    if (!page || !sky) return;
    const motion = window.matchMedia("(prefers-reduced-motion: no-preference)");
    let stopTracking: (() => void) | undefined;
    let stopReveals: (() => void) | undefined;

    const sync = () => {
      if (motion.matches) {
        stopTracking = followPointer(sky);
        stopReveals = revealOnScroll(page);
      } else {
        stopTracking?.();
        stopReveals?.();
      }
    };

    sync();
    motion.addEventListener("change", sync);
    return () => {
      motion.removeEventListener("change", sync);
      stopTracking?.();
      stopReveals?.();
    };
  }, []);
  return root;
}
