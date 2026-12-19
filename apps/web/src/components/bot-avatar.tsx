"use client";

/**
 * A bot’s preset avatar, with material, color and shape choices.
 * Each picture is an open-bot-avatar object mounted live: it has volume,
 * blinks, and looks toward the pointer. The same rows appear when a bot is
 * created and when its avatar is changed.
 */
import { cn } from "cn";
import { fluffy } from "open-bot-avatar/materials/fluffy";
import { glass } from "open-bot-avatar/materials/glass";
import type { AvatarState } from "open-bot-avatar";
import { useEffect, useRef } from "react";
import {
  mountAvatar,
  type AvatarOptions,
  type MountedAvatar,
} from "open-bot-avatar/dom";
import {
  avatarColors,
  avatarDefinition,
  avatarShapes,
  avatarMaterials,
  type AvatarMaterial,
  type BotAvatar,
} from "@loomy/contracts/avatar";

/** Alternate silhouettes and hues so a new bot stands out before any customization. */
export function suggestedAvatar(index: number): BotAvatar {
  const suggestions = [
    ["marigold", "Blue"], ["summit", "Purple"], ["mango", "Orange"],
    ["cat", "Pink"], ["book", "Teal"], ["star", "Amber"],
    ["ghost", "Green"], ["cloud", "Blue"], ["rocket", "Red"],
  ] as const;
  const [shape, hue] = suggestions[index % suggestions.length];
  const color = avatarColors.find((swatch) => swatch.name === hue)!;
  return { shape, color: color.value, material: "flat" };
}

const materials = { flat: "flat", fluffy, glass } as const;

/**
 * The picture of one bot, for the sidebar, the header, the picker, and a reply
 * that is still being written. A mood and a look let that reply glance around
 * without changing the stored picture.
 */
export function BotAvatar({
  avatar,
  size,
  className,
  state = "idle",
  mood = "neutral",
  followPointer = true,
  still = false,
  lookAt,
}: {
  avatar: BotAvatar;
  size: number;
  className?: string;
  state?: AvatarState;
  mood?: AvatarOptions["mood"];
  followPointer?: boolean;
  still?: boolean;
  lookAt?: { x: number; y: number } | null;
}) {
  return (
    <LiveAvatar
      className={className}
      color={avatar.color}
      data-color={avatar.color}
      data-state={state}
      data-material={avatar.material ?? "flat"}
      material={materials[avatar.material ?? "flat"]}
      state={state}
      data-shape={avatar.shape}
      definition={avatarDefinition(avatar.shape)}
      followPointer={followPointer}
      still={still}
      label=""
      lookAt={lookAt}
      mood={mood}
      size={size}
    />
  );
}

/**
 * The material, color and shape rows with the live picture above them.
 * Choosing any of them updates the picture. Nothing here is generated or uploaded.
 */
export function AvatarPicker({
  avatar,
  onChange,
  disabled = false,
  previewSize = 144,
}: {
  avatar: BotAvatar;
  onChange: (avatar: BotAvatar) => void;
  disabled?: boolean;
  previewSize?: number;
}) {
  return (
    <div className="flex flex-col items-center gap-3">
      <div data-testid="avatar-preview"><BotAvatar avatar={avatar} size={previewSize} /></div>
      <div aria-label="Material" role="radiogroup" className="flex justify-center gap-2">
        {avatarMaterials.map((item) => (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-label={item.name}
            aria-checked={(avatar.material ?? "flat") === item.id}
            disabled={disabled}
            onClick={() => onChange({ ...avatar, material: item.id })}
            className={cn("flex min-w-16 flex-col items-center rounded-2xl px-2 py-1 text-xs font-medium hover:bg-muted sm:min-w-20", (avatar.material ?? "flat") === item.id && "bg-muted ring-1 ring-ring")}
          >
            <BotAvatar avatar={{ ...avatar, material: item.id }} size={38} still />
            <span>{item.name}</span>
          </button>
        ))}
      </div>
      <div
        aria-label="Color"
        className="flex flex-wrap justify-center gap-2.5"
        role="radiogroup"
      >
        {avatarColors.map((color) => {
          const selected = color.value === avatar.color;
          return (
            <button
              aria-checked={selected}
              aria-label={color.name}
              className="size-6 rounded-full"
              disabled={disabled}
              key={color.value}
              onClick={() => onChange({ ...avatar, color: color.value })}
              role="radio"
              style={{
                backgroundColor: color.value,
                boxShadow: selected
                  ? `0 0 0 2px var(--background), 0 0 0 4px ${color.value}`
                  : undefined,
              }}
              type="button"
            />
          );
        })}
      </div>
      <div
        aria-label="Shape"
        className="flex flex-wrap justify-center gap-2"
        role="radiogroup"
      >
        {avatarShapes.map((shape) => {
          const selected = shape.id === avatar.shape;
          return (
            <button
              aria-checked={selected}
              aria-label={shape.name}
              className={cn(
                "rounded-xl p-1 hover:bg-muted",
                selected &&
                  "ring-2 ring-ring ring-offset-2 ring-offset-background",
              )}
              disabled={disabled}
              key={shape.id}
              onClick={() => onChange({ ...avatar, shape: shape.id })}
              role="radio"
              type="button"
            >
              <BotAvatar
                avatar={{ shape: shape.id, color: avatar.color }}
                size={34}
                still
              />
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Mounts one live avatar and keeps it in step with the chosen picture.
 * The host is decorative; the control around it carries the name.
 */
function LiveAvatar({
  size,
  className,
  "data-shape": dataShape,
  "data-color": dataColor,
  "data-state": dataState,
  "data-material": dataMaterial,
  definition,
  color,
  followPointer,
  still,
  label,
  material,
  state,
  mood,
  lookAt,
}: AvatarOptions & {
  size: number;
  className?: string;
  "data-shape": string;
  "data-color": string;
  "data-state": AvatarState;
  "data-material": AvatarMaterial;
}) {
  const host = useRef<HTMLDivElement>(null);
  const mounted = useRef<MountedAvatar | null>(null);

  useEffect(() => {
    const element = host.current;
    if (element === null) return;
    // A new picture replaces the mounted one. A state, mood or look updates the
    // one already on screen, so a glance does not restart the blink.
    const avatar = mountAvatar(element, {
      definition,
      color,
      // The built-in listener tracks the entire window. Supply a local target instead.
      followPointer: false,
      still,
      label,
      material,
      state,
      ...(mood !== undefined ? { mood } : {}),
      ...(lookAt !== undefined ? { lookAt } : {}),
    });
    mounted.current = avatar;
    const anchor = element.parentElement;
    const stopTracking = followPointer && !still && anchor
      ? trackPointer(anchor, avatar)
      : undefined;
    return () => {
      stopTracking?.();
      avatar.destroy();
      mounted.current = null;
    };
    // State, mood and lookAt are applied by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [definition, color, followPointer, still, label, material]);

  useEffect(() => {
    mounted.current?.update({
      state,
      ...(mood !== undefined ? { mood } : {}),
      ...(lookAt !== undefined ? { lookAt } : {}),
    });
  }, [state, mood, lookAt]);

  return (
    <div
      className={cn("inline-block shrink-0", className)}
      data-color={dataColor}
      data-state={dataState}
      data-material={dataMaterial}
      data-shape={dataShape}
      style={{ width: size, height: size }}
    >
      <div ref={host} aria-hidden className="pointer-events-none size-full" />
    </div>
  );
}

/** Turn in place. The renderer eases back to idle and limits reduced motion to eye movement. */
function trackPointer(anchor: HTMLElement, avatar: MountedAvatar) {
  function move(event: PointerEvent) {
    if (event.pointerType === "touch") return;
    const box = anchor.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const x = (event.clientX - box.left) / box.width - 0.5;
    const y = (event.clientY - box.top) / box.height - 0.5;
    // Use nearly the full turn at the edge, even for a small sidebar avatar.
    avatar.update({ lookAt: { x: Math.tanh(x * 4), y: Math.tanh(y * 4) } });
  }

  function reset() {
    avatar.update({ lookAt: null });
  }

  anchor.addEventListener("pointermove", move);
  anchor.addEventListener("pointerleave", reset);
  anchor.addEventListener("pointercancel", reset);
  window.addEventListener("blur", reset);
  return () => {
    anchor.removeEventListener("pointermove", move);
    anchor.removeEventListener("pointerleave", reset);
    anchor.removeEventListener("pointercancel", reset);
    window.removeEventListener("blur", reset);
  };
}
