/**
 * The live view of one window in the Computer panel (computerView.ts runs it): the picture fills the
 * panel; one control row below it says who is in control and holds the one take/give-back button,
 * or says why the computer allows viewing only. Clicks, scrolling and typing on the picture reach
 * the window only while this browser holds control.
 */
import { ArrowLeftIcon, MousePointerClickIcon } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type WheelEvent } from "react";

import { Button } from "~/components/ui/button";

import { ComputerViewController, keyAction, pictureFraction, type InputAction, type ViewSnapshot } from "./computerView.ts";

/** Pointer moves are sent at most this often while control is on (about 30 a second). */
const MOVE_EVERY_MS = 33;

const STATUS: Readonly<Record<ViewSnapshot["phase"], string>> = {
  opening: "Opening…",
  connecting: "Connecting…",
  live: "Live",
  failed: "Couldn’t connect",
  ended: "Ended",
};

export function ComputerViewer(props: { readonly sourceId: string; readonly title: string; readonly onBack: () => void }) {
  const [controller] = useState(() => new ComputerViewController(props.sourceId));
  const [view, setView] = useState<ViewSnapshot>(controller.snapshot);
  const video = useRef<HTMLVideoElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const lastMove = useRef(0);
  const buttons = useRef(new Set<string>());

  useEffect(() => {
    const unsubscribe = controller.subscribe(setView);
    void controller.start();
    // Leaving the panel ends the view on the computer, as closing it on the phone does.
    const leave = () => void controller.close();
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      unsubscribe();
      void controller.close();
    };
  }, [controller]);

  useEffect(() => {
    if (video.current !== null && view.stream !== undefined && video.current.srcObject !== view.stream) {
      video.current.srcObject = view.stream;
    }
  }, [view.stream]);

  const controlling = view.control === "on";
  useEffect(() => {
    if (controlling) surface.current?.focus();
  }, [controlling]);

  const at = (event: { clientX: number; clientY: number }) =>
    video.current === null ? undefined : pictureFraction(video.current, event.clientX, event.clientY);
  const button = (event: PointerEvent): "left" | "middle" | "right" => (event.button === 2 ? "right" : event.button === 1 ? "middle" : "left");
  const send = (actions: ReadonlyArray<InputAction>) => controller.send(actions);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!controlling) return;
    const point = at(event);
    if (point === undefined) return;
    event.preventDefault();
    surface.current?.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    const which = button(event);
    buttons.current.add(which);
    send([
      { type: "pointer", ...point, phase: "move" },
      { type: "pointer", ...point, phase: "down", button: which },
    ]);
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const which = button(event);
    if (!controlling || !buttons.current.delete(which)) return;
    const point = at(event);
    // Released over the letterbox: the press ends where the pointer last was on the picture.
    send([point === undefined ? { type: "pointer", x: 0.5, y: 0.5, phase: "up", button: which } : { type: "pointer", ...point, phase: "up", button: which }]);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!controlling || event.timeStamp - lastMove.current < MOVE_EVERY_MS) return;
    const point = at(event);
    if (point === undefined) return;
    lastMove.current = event.timeStamp;
    send([{ type: "pointer", ...point, phase: "move" }]);
  };
  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (!controlling) return;
    const clamp = (value: number) => Math.max(-4096, Math.min(4096, value));
    send([{ type: "scroll", deltaX: clamp(event.deltaX), deltaY: clamp(event.deltaY) }]);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!controlling || event.nativeEvent.isComposing) return;
    const action = keyAction(event);
    if (action === undefined) return;
    event.preventDefault();
    send([action]);
  };

  const controlLine = controlling
    ? "You’re in control. Clicks and typing go to the window."
    : view.control === "asking"
      ? "Asking the computer for control…"
      : view.phase !== "live"
        ? undefined
        : !view.controlAvailable
          ? `View only. ${view.controlReason ?? "The computer allows viewing only."}`
          : view.controlReason ?? "View only. Take control to click and type in the window.";

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="computer-viewer" data-phase={view.phase} data-control={view.control}>
      <div className="flex items-center gap-2 px-2 py-2">
        <Button aria-label="Back to windows" size="icon-xs" variant="ghost" onClick={props.onBack}>
          <ArrowLeftIcon className="size-3.5" />
        </Button>
        <h2 className="min-w-0 flex-1 truncate font-medium text-sm">{props.title}</h2>
        <span className="shrink-0 text-muted-foreground text-xs" data-testid="computer-view-status">
          {STATUS[view.phase]}
        </span>
      </div>
      <div
        ref={surface}
        tabIndex={controlling ? 0 : -1}
        // While in control the picture is an application: keys go to the window, and T3's
        // type-to-focus (composerFocusRedirect.ts) leaves `[role="application"]` alone.
        role={controlling ? "application" : undefined}
        aria-label={controlling ? `${props.title}, you’re in control` : props.title}
        data-testid="computer-picture"
        className={`relative mx-2 flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-(--control-radius) bg-black outline-none ${
          controlling ? "ring-2 ring-primary" : ""
        }`}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerMove={onPointerMove}
        onWheel={onWheel}
        onKeyDown={onKeyDown}
        onContextMenu={(event) => controlling && event.preventDefault()}
      >
        <video
          ref={video}
          autoPlay
          muted
          playsInline
          className="size-full object-contain"
          onPlaying={() => controller.markLive()}
        />
        {view.phase !== "live" ? (
          <p className="absolute inset-x-4 text-center text-sm text-white/80" data-testid="computer-view-notice">
            {view.phase === "failed" || view.phase === "ended" ? view.reason : "Connecting to the window…"}
          </p>
        ) : null}
      </div>
      <div className="flex min-h-10 items-center gap-2 px-3 py-2">
        <p className="min-w-0 flex-1 text-muted-foreground text-xs" data-testid="computer-control-line">
          {controlLine}
        </p>
        {view.phase === "live" && (view.controlAvailable || controlling) ? (
          <Button
            size="xs"
            variant={controlling ? "outline" : "default"}
            disabled={view.control === "asking"}
            onClick={() => void (controlling ? controller.releaseControl() : controller.takeControl())}
            data-testid="computer-control-button"
          >
            <MousePointerClickIcon className="size-3.5" />
            {controlling ? "Give back control" : "Take control"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
