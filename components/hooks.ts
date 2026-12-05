"use client";

import { useEffect, useRef, useState } from "react";

const pollCache = new Map<string, { at: number; data: unknown }>();
const pollInflight = new Map<string, Promise<unknown>>();

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** False during SSR + hydration, true after mount — gate second-precision
 *  output on this so server and client markup can't disagree. */
export function useMounted(): boolean {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted;
}

export function useNow(ms = 1000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

/** Poll a JSON endpoint; refetches on an interval and when the tab wakes. */
export function usePoll<T>(url: string | null, ms: number, deps: unknown[] = []): T | null {
  const [data, setData] = useState<T | null>(null);
  useEffect(() => {
    let dead = false;
    if (!url) {
      setData(null);
      return () => {
        dead = true;
      };
    }
    const key = `${url}|${JSON.stringify(deps)}`;
    const cached = pollCache.get(key);
    if (cached) setData(cached.data as T);

    const go = () => {
      const fresh = pollCache.get(key);
      if (fresh && Date.now() - fresh.at < Math.min(ms, 15_000)) {
        if (!dead) setData(fresh.data as T);
        return;
      }
      const existing = pollInflight.get(key);
      const req =
        existing ??
        fetch(url)
          .then(async (r) => {
            const text = await r.text();
            let body: unknown = null;
            try {
              body = text ? JSON.parse(text) : null;
            } catch {
              body = null;
            }
            if (!r.ok) {
              if (isRecord(body) && typeof body.reason === "string") return body;
              if (isRecord(body) && typeof body.error === "string")
                return { ...body, configured: false, reason: body.error };
              return { configured: false, reason: `request failed (${r.status})` };
            }
            return body;
          })
          .then((d) => {
            pollCache.set(key, { at: Date.now(), data: d });
            return d;
          })
          .finally(() => pollInflight.delete(key));
      pollInflight.set(key, req);
      req
        .then((d) => {
          if (!dead) setData(d as T);
        })
        .catch(() => {});
    };
    const initial = setTimeout(go, cached ? 1200 : 250);
    const id = setInterval(go, ms);
    const onVis = () => document.visibilityState === "visible" && go();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      dead = true;
      clearTimeout(initial);
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, ms, ...deps]);
  return data;
}

/** Keep the screen awake — this thing lives on an always-on display. */
export function useWakeLock() {
  useEffect(() => {
    type WakeLockSentinel = { release(): Promise<void> };
    let lock: WakeLockSentinel | null = null;
    const nav = navigator as Navigator & {
      wakeLock?: { request(type: "screen"): Promise<WakeLockSentinel> };
    };
    const acquire = () => {
      nav.wakeLock
        ?.request("screen")
        .then((l) => (lock = l))
        .catch(() => {});
    };
    acquire();
    const onVis = () => document.visibilityState === "visible" && acquire();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      lock?.release().catch(() => {});
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);
}

// Safari before 16.4 only has the webkit-prefixed Fullscreen API, and iPhone
// Safari has no element fullscreen at all (only <video> can go fullscreen),
// so every touchpoint goes through these guarded helpers.
type FullscreenDoc = Document & {
  webkitFullscreenElement?: Element | null;
  webkitFullscreenEnabled?: boolean;
  webkitExitFullscreen?: () => Promise<void> | void;
};
type FullscreenEl = HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void };

/** Run a maybe-promise browser call, swallowing sync throws and rejections. */
function quietly(call: () => Promise<unknown> | void | undefined) {
  try {
    void Promise.resolve(call()).catch(() => {});
  } catch {
    /* unsupported / not allowed — nothing to do */
  }
}

function fullscreenElement(): Element | null {
  const doc = document as FullscreenDoc;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

/** Full screen for one element. Uses the Fullscreen API where the browser
 *  has it (desktop, Android, iPad); otherwise, with `fallback`, an in-page
 *  "immersive" mode the caller renders as a fixed full-viewport layer (an
 *  `.immersive` class) — that's how iPhone Safari gets it. Escape, the
 *  toggle, or `exit()` leave either mode. `supported` is false until mount
 *  so server and client markup agree. */
export function useFullscreen(target: () => HTMLElement | null, { fallback = true } = {}) {
  const [native, setNative] = useState<boolean | null>(null);
  const [nativeActive, setNativeActive] = useState(false);
  const [immersive, setImmersive] = useState(false);
  const targetRef = useRef(target);
  targetRef.current = target;

  useEffect(() => {
    const doc = document as FullscreenDoc;
    const el = document.documentElement as FullscreenEl;
    const canRequest = typeof el.requestFullscreen === "function" || typeof el.webkitRequestFullscreen === "function";
    setNative(canRequest && Boolean(doc.fullscreenEnabled || doc.webkitFullscreenEnabled));
    const onChange = () => setNativeActive(fullscreenElement() === targetRef.current());
    document.addEventListener("fullscreenchange", onChange);
    document.addEventListener("webkitfullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      document.removeEventListener("webkitfullscreenchange", onChange);
    };
  }, []);

  useEffect(() => {
    if (!immersive) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setImmersive(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [immersive]);

  function exit() {
    setImmersive(false);
    if (fullscreenElement() !== targetRef.current()) return;
    const doc = document as FullscreenDoc;
    quietly(() => (doc.exitFullscreen ? doc.exitFullscreen() : doc.webkitExitFullscreen?.()));
  }

  function toggle() {
    const el = targetRef.current() as FullscreenEl | null;
    if (!el) return;
    if (nativeActive || immersive) return exit();
    if (native) {
      quietly(() =>
        el.requestFullscreen ? el.requestFullscreen({ navigationUI: "hide" }) : el.webkitRequestFullscreen?.()
      );
    } else if (fallback) {
      setImmersive(true);
    } else {
      return;
    }
    // re-request the wake lock inside the gesture — some browsers (iOS)
    // only grant it from one
    const nav = navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<unknown> } };
    quietly(() => nav.wakeLock?.request("screen"));
  }

  return {
    supported: native === true || (native === false && fallback),
    active: nativeActive || immersive,
    immersive,
    toggle,
    exit,
  };
}

/** Wheel and trackpad scrolling as whole steps (a page at a time): deltas
 *  add up to a threshold, then one step, and the rest of that gesture —
 *  trackpad inertia, a spun wheel — is swallowed until the wheel goes quiet.
 *  When `canStep` says no (already at the end), the event is left to bubble
 *  so an outer pager can take it; once a gesture has stepped it stays ours.
 *  `axis: "x"` only answers sideways scrolling. */
export function useWheelStep({
  axis,
  canStep,
  onStep,
}: {
  axis: "x" | "both";
  canStep: (dir: 1 | -1) => boolean;
  onStep: (dir: 1 | -1) => void;
}) {
  const gesture = useRef<{ acc: number; spent: boolean; timer: ReturnType<typeof setTimeout> | null }>({
    acc: 0,
    spent: false,
    timer: null,
  });
  return (e: React.WheelEvent) => {
    const g = gesture.current;
    const sideways = Math.abs(e.deltaX) > Math.abs(e.deltaY);
    if (axis === "x" && !sideways && !g.spent) return;
    // line/page delta modes (some mice, firefox) → roughly pixels
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const d = (sideways ? e.deltaX : e.deltaY) * scale;
    if (!d) return;
    const dir = d > 0 ? 1 : -1;
    if (!g.spent && !canStep(dir)) return;
    e.stopPropagation();
    if (g.timer) clearTimeout(g.timer);
    g.timer = setTimeout(() => {
      g.acc = 0;
      g.spent = false;
    }, 160);
    if (g.spent) return;
    g.acc += d;
    if (Math.abs(g.acc) >= 40) {
      g.spent = true;
      g.acc = 0;
      onStep(dir);
    }
  };
}
