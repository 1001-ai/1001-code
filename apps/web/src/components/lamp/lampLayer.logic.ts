/** The feature's working name, in the one place the interface reads it from. */
export const LAMP_NAME = "Voice agent";
/** The name after a verb, as in "Toggle voice agent". A proper name would stay as written. */
export const LAMP_NAME_IN_SENTENCE = LAMP_NAME.toLowerCase();

export interface LampLayerState {
  /** The thread whose title bar shows the button; the shortcut and the palette act on it. */
  readonly target: string | null;
  /** The thread whose chat the layer covers. */
  readonly openIn: string | null;
}

export const LAMP_LAYER_CLOSED: LampLayerState = { target: null, openIn: null };

export function isLampLayerOpenIn(state: LampLayerState, threadKey: string | null): boolean {
  return state.openIn !== null && state.openIn === threadKey;
}

/** The shortcut and the palette have something to act on: a thread on screen, or an open layer. */
export function canToggleLampLayer(state: LampLayerState): boolean {
  return state.target !== null || state.openIn !== null;
}

/** A thread's button came on screen. A layer left open over another thread closes. */
export function lampThreadShown(state: LampLayerState, threadKey: string): LampLayerState {
  return { target: threadKey, openIn: state.openIn === threadKey ? threadKey : null };
}

/**
 * A thread's button left the screen. Its layer stays as it was: the button also leaves when
 * the right panel opens or closes and the controls are drawn somewhere else.
 */
export function lampThreadHidden(state: LampLayerState, threadKey: string): LampLayerState {
  return state.target === threadKey ? { ...state, target: null } : state;
}

/** A maximized panel covers the thread's chat: its layer closes, and nothing opens one. */
export function lampThreadCovered(state: LampLayerState, threadKey: string): LampLayerState {
  const target = state.target === threadKey ? null : state.target;
  // A layer left open over a thread that is no longer on screen closes too, as when a thread is shown.
  return { target, openIn: state.openIn !== null && state.openIn === target ? target : null };
}

/** A prompt was sent from a thread's prompt box: the layer over that thread closes. */
export function lampPromptSent(state: LampLayerState, threadKey: string): LampLayerState {
  return state.openIn === threadKey ? { ...state, openIn: null } : state;
}

export function lampLayerToggled(state: LampLayerState): LampLayerState {
  if (state.openIn !== null) return { ...state, openIn: null };
  return state.target === null ? state : { ...state, openIn: state.target };
}

export function lampLayerClosed(state: LampLayerState): LampLayerState {
  return state.openIn === null ? state : { ...state, openIn: null };
}

/**
 * Find reads and scrolls the list the layer covers, so the two never share a thread: whichever
 * opens second closes the other. This is the find that an opening layer closes, and the find
 * whose opening closes the layer.
 */
export function lampLayerSharesThreadWithFind(
  state: LampLayerState,
  findThreadKey: string | null,
): boolean {
  return isLampLayerOpenIn(state, findThreadKey);
}

/**
 * The layer has the keyboard while it is open, unless a text field has focus or a popup is open.
 * It keeps it while it leaves: it is still on screen and focused, so a held Space must not type.
 */
export function lampHoldsKeyboard(where: {
  readonly open: boolean;
  readonly leaving: boolean;
  readonly inEditable: boolean;
  readonly popupOpen: boolean;
}): boolean {
  return (where.open || where.leaving) && !where.inEditable && !where.popupOpen;
}

/** Space on its own, held to talk. A repeat is the same key, so a held Space types nothing. */
export function isLampTalkKey(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "isComposing" | "keyCode">,
): boolean {
  if (event.isComposing || event.keyCode === 229) return false;
  return event.key === " " && !event.metaKey && !event.ctrlKey && !event.altKey;
}

/**
 * Runs `done` once: when the animations have settled, or after `durationMs`, whichever comes
 * first. A tab that is not painted (in the background, or behind another window) never finishes
 * an animation, so the timer is what lets the layer leave there. Returns a cancel.
 */
export function afterLampMotion(
  animations: ReadonlyArray<{ readonly finished: Promise<unknown> }>,
  durationMs: number,
  done: () => void,
): () => void {
  let pending = true;
  const finish = () => {
    if (!pending) return;
    pending = false;
    clearTimeout(timer);
    done();
  };
  const timer = setTimeout(finish, durationMs);
  void Promise.allSettled(animations.map((animation) => animation.finished)).then(finish);
  return () => {
    pending = false;
    clearTimeout(timer);
  };
}

/** What covering a chat needs of its layers. An `HTMLElement` is one. */
interface LampCoveredLayer {
  hasAttribute(name: string): boolean;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  animate(
    keyframes: Keyframe[],
    options: KeyframeAnimationOptions,
  ): { readonly cancel: () => void };
}

/**
 * Puts a chat's layers under a glass layer: none can be used, and one stacked above the glass,
 * such as the timeline minimap, fades out, since it would stay sharp on top of it. A layer that
 * is inert already is someone else's to give back. Returns the way back, as the glass clears.
 */
export function coverLampSiblings<Layer extends LampCoveredLayer>(
  siblings: ReadonlyArray<Layer>,
  isAboveGlass: (sibling: Layer) => boolean,
  timing: { readonly duration: number; readonly easing: string },
): () => void {
  const covered = siblings
    .filter((sibling) => !sibling.hasAttribute("inert"))
    .map((sibling) => {
      sibling.setAttribute("inert", "");
      const hidden = isAboveGlass(sibling)
        ? sibling.animate([{}, { opacity: 0 }], { ...timing, fill: "forwards" })
        : null;
      return { sibling, hidden };
    });
  return () => {
    for (const { sibling, hidden } of covered) {
      if (hidden) {
        hidden.cancel();
        // An empty keyframe is the layer's own CSS opacity, so hover-only chrome returns hidden.
        sibling.animate([{ opacity: 0 }, {}], timing);
      }
      sibling.removeAttribute("inert");
    }
  };
}

/**
 * Adds classes to elements the layer does not own, and returns the way back. It takes back only
 * the classes it added: React writes `className` only when it changes, so a class the element
 * had already, such as `pointer-events-none`, would stay lost.
 */
export function addLampClasses(
  elements: ReadonlyArray<{
    readonly classList: Pick<DOMTokenList, "add" | "contains" | "remove">;
  }>,
  classes: ReadonlyArray<string>,
): () => void {
  const added = elements.map((element) => {
    const missing = classes.filter((name) => !element.classList.contains(name));
    element.classList.add(...missing);
    return { element, missing };
  });
  return () => {
    for (const { element, missing } of added) element.classList.remove(...missing);
  };
}

/** `coverLampSiblings` for the element a glass layer is drawn in: every child but the layer's own. */
export function coverLampChat(
  chat: Element,
  own: ReadonlyArray<Element>,
  glassZIndex: number,
  timing: { readonly duration: number; readonly easing: string },
): () => void {
  return coverLampSiblings(
    [...chat.children].filter(
      (child): child is HTMLElement => child instanceof HTMLElement && !own.includes(child),
    ),
    (child) => Number.parseInt(getComputedStyle(child).zIndex, 10) > glassZIndex,
    timing,
  );
}
