/**
 * Mobile WebView (iOS WKWebView / Android Chrome WebView) viewport height sync
 * and bulletproof scroll-lock utility for the Scroll-to-3D explore mode.
 */

export function initDynamicViewportHeight(): () => void {
  const syncHeight = () => {
    const height = window.visualViewport?.height ?? window.innerHeight;
    document.documentElement.style.setProperty("--app-height", `${Math.round(height)}px`);
  };

  syncHeight();
  window.addEventListener("resize", syncHeight, { passive: true });
  window.addEventListener("orientationchange", syncHeight, { passive: true });
  window.visualViewport?.addEventListener("resize", syncHeight, { passive: true });

  return () => {
    window.removeEventListener("resize", syncHeight);
    window.removeEventListener("orientationchange", syncHeight);
    window.visualViewport?.removeEventListener("resize", syncHeight);
  };
}

export interface ScrollLockController {
  isLocked(): boolean;
  lock(): void;
  unlock(): void;
  dispose(): void;
}

export function createScrollLock(targetEl: HTMLElement): ScrollLockController {
  let locked = false;
  let savedY = 0;

  const preventTouchMove = (e: TouchEvent) => {
    if (locked) {
      e.preventDefault();
    }
  };

  const lock = () => {
    if (locked) return;
    locked = true;
    savedY = window.scrollY || document.documentElement.scrollTop || 0;

    document.documentElement.classList.add("is-scroll-locked");
    document.body.style.position = "fixed";
    document.body.style.top = `-${savedY}px`;
    document.body.style.left = "0";
    document.body.style.right = "0";
    document.body.style.width = "100%";
    document.body.style.overflow = "hidden";

    targetEl.style.pointerEvents = "auto";
    targetEl.style.touchAction = "none";
    targetEl.addEventListener("touchmove", preventTouchMove, { passive: false });
  };

  const unlock = () => {
    if (!locked) return;
    locked = false;

    targetEl.removeEventListener("touchmove", preventTouchMove);
    targetEl.style.pointerEvents = "none";
    targetEl.style.touchAction = "pan-y";

    document.documentElement.classList.remove("is-scroll-locked");
    document.body.style.position = "";
    document.body.style.top = "";
    document.body.style.left = "";
    document.body.style.right = "";
    document.body.style.width = "";
    document.body.style.overflow = "";

    window.scrollTo({ top: savedY, left: 0, behavior: "instant" as ScrollBehavior });
  };

  const dispose = () => {
    unlock();
  };

  return {
    isLocked: () => locked,
    lock,
    unlock,
    dispose,
  };
}
