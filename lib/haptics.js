// Haptics: the small taps a phone gives under the finger, as native messengers do.
//
// What a web app may use (2026):
// - Android (Chrome and installed apps): the Vibration API, any time. haptic() uses it.
// - iPhone: Safari has no Vibration API. Since iOS 18 a native switch (<input type="checkbox" switch>) ticks the
//   Taptic Engine when it is toggled, and since iOS 26.5 only when a finger's own tap lands on it (a script
//   toggling it no longer ticks). So on an iPhone a tap on a button can tick, through an invisible switch laid
//   over it (tapFeedback), but a double tap, a long press or a swipe cannot: none of those is a tap on a switch.
import { h } from './dom.js';

const PATTERNS = { light: 8, medium: 14, select: 5 };

/** Whether this is an iPhone or iPad browser (an iPad says "Macintosh" but has touch points). */
export function isIos(nav = globalThis.navigator) {
  if (!nav) return false;
  return /iP(hone|ad|od)/.test(nav.userAgent || '') || (/Macintosh/.test(nav.userAgent || '') && nav.maxTouchPoints > 1);
}

/** A short buzz where the device allows one (Android); nothing elsewhere. Never throws. */
export function haptic(kind = 'light', nav = globalThis.navigator) {
  try {
    if (nav && typeof nav.vibrate === 'function') nav.vibrate(PATTERNS[kind] || PATTERNS.light);
  } catch {
    // a browser that refuses (no user gesture yet, or turned off): silence is fine
  }
}

/**
 * A tap on `btn` is felt, on every phone that can: on Android a short buzz; on an iPhone a tick, through an
 * invisible native switch laid over the button (it takes the finger's tap; the click then reaches the button as
 * before). On a computer or a tablet without a motor nothing changes: the button's own press look is the feedback.
 * Returns btn.
 */
export function tapFeedback(btn, kind = 'select', nav = globalThis.navigator, { iosTick = true } = {}) {
  if (!btn) return btn;
  // (iosTick false: a wide row in a scrolling list, a file picker or the clipboard behind it; a tap there must
  // keep working exactly as Safari's own, so no switch is laid over it: an iPhone gives no tick for it)
  if (!isIos(nav) || !iosTick) {
    btn.addEventListener('click', () => haptic(kind, nav));
    return btn;
  }
  const sw = h('input', { type: 'checkbox', class: 'tick-switch', tabindex: '-1', 'aria-hidden': 'true' });
  // the attribute itself: Safari reads the attribute, and a reflected property can be dropped
  sw.setAttribute('switch', '');
  btn.classList.add('has-tick');
  btn.appendChild(sw);
  return btn;
}
