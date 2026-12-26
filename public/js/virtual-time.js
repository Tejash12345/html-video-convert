/**
 * Runs inside the page before any of its scripts. Replaces the clock, timers and
 * animation frames with ones that only move when window.__advanceTime__(ms) is called.
 */
module.exports = function installVirtualTime() {
  const RealDate = Date;
  const epoch = RealDate.now();
  let currentTime = 0;
  let nextId = 0;
  const timers = new Map();
  const rafCallbacks = new Map();

  window.performance.now = () => currentTime;
  window.Date = class Date extends RealDate {
    constructor(...args) {
      if (args.length) super(...args);
      else super(epoch + currentTime);
    }
    static now() {
      return epoch + currentTime;
    }
  };

  window.requestAnimationFrame = (callback) => {
    rafCallbacks.set(++nextId, callback);
    return nextId;
  };
  window.cancelAnimationFrame = (id) => rafCallbacks.delete(id);

  const addTimer = (type) => (callback, delay, ...args) => {
    // At least 1 ms: a zero-delay interval would otherwise never let the clock move on.
    const wait = Math.max(1, Number(delay) || 0);
    timers.set(++nextId, { type, callback, args, delay: wait, triggerTime: currentTime + wait });
    return nextId;
  };
  const clearTimer = (id) => timers.delete(id);
  window.setTimeout = addTimer('timeout');
  window.setInterval = addTimer('interval');
  window.clearTimeout = clearTimer;
  window.clearInterval = clearTimer;

  const run = (callback, ...args) => {
    try {
      if (typeof callback === 'function') callback(...args);
    } catch (err) {
      console.error(err);
    }
  };

  // CSS animations, transitions and element.animate(): remember when each one appeared and
  // seek it relative to that. The animation's own delay, duration and easing stay untouched.
  const animations = new WeakMap();
  const seekAnimations = () => {
    for (const animation of document.getAnimations()) {
      try {
        let state = animations.get(animation);
        if (!state) {
          if (animation.playState !== 'running') continue; // paused by the page itself
          state = { start: currentTime, done: false };
          animations.set(animation, state);
          animation.pause();
        }
        if (state.done) continue;
        const time = (currentTime - state.start) * Math.abs(animation.playbackRate || 1);
        const end = animation.effect ? animation.effect.getComputedTiming().endTime : Infinity;
        if (time >= end) {
          state.done = true;
          animation.finish(); // fires animationend / transitionend
        } else {
          animation.currentTime = animation.playbackRate < 0 ? end - time : time;
        }
      } catch {
        // Scroll-driven and other animations that cannot be seeked
      }
    }
  };

  window.__advanceTime__ = (ms) => {
    const targetTime = currentTime + ms;
    for (;;) {
      let id = null;
      let next = null;
      for (const [timerId, timer] of timers) {
        if (timer.triggerTime <= targetTime && (!next || timer.triggerTime < next.triggerTime)) {
          id = timerId;
          next = timer;
        }
      }
      if (!next) break;
      currentTime = next.triggerTime;
      if (next.type === 'interval') next.triggerTime += next.delay;
      else timers.delete(id);
      run(next.callback, ...next.args);
    }
    currentTime = targetTime;

    const callbacks = [...rafCallbacks.values()];
    rafCallbacks.clear();
    for (const callback of callbacks) run(callback, currentTime);

    seekAnimations();
  };
};
