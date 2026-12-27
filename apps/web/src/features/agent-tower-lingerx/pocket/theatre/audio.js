// All pitched material is sliced from the original local stereo track, without repitching.
import { bells, stroke, plucks, jam, turns } from "./score.js";
const { performance, document, AudioContext, setTimeout, clearTimeout } =
  globalThis;
/** @param {ArrayBuffer} wav
 * @param {(reason: import('./transport').Notice) => void} failed
 * @returns {import('./transport').Sound}
 */
export function voiceBox(wav, failed) {
  const list = [
    ...bells,
    ...stroke,
    ...plucks,
    ...jam,
    9.8225,
    9.945,
    10.175,
    10.2625,
  ];
  const points = list.map(turns);
  // Bundled RIFF PCM with a 44-byte header, 576000 stereo frames.
  if (wav.byteLength !== 44 + 12 * 48000 * 4)
    throw Error("Invalid Pocket Ensemble audio");
  const data = new Int16Array(wav, 44);
  let ctx,
    bus,
    score,
    click,
    active,
    muted = false,
    lastKey = -1,
    last = -1,
    next = 0,
    past = new Map();
  // Each connection owns its resume, clock and callbacks. Observers may
  // revoke audio, but never start it. Only an input handler can do that.
  let watch,
    attempt = 0,
    ready = false,
    blocked = false;
  function disarm() {
    clearTimeout(watch);
    watch = null;
    attempt++;
  }
  function close() {
    change?.();
    disarm();
    const old = ctx;
    if (!old) return;
    ctx = null;
    ready = false;
    old.onstatechange = null;
    bus?.disconnect();
    for (const v of [...solos, ...(active ? [active] : [])]) {
      v.src.onended = null;
      v.src.disconnect();
      try {
        v.src.stop();
      } catch {
        /* Unstarted source. */
      }
    }
    solos.clear();
    tail = anchor = active = bus = score = click = null;
    block = last = -1;
    next = 0;
    past.clear();
    if (old.state !== "closed") old.close().catch(() => {});
  }
  function fail(kind) {
    if (blocked) return;
    blocked = true;
    // The player samples the old clock once before revoking the graph.
    failed(kind);
    close();
  }
  function watchClock() {
    if (watch != null) return;
    const own = ctx,
      token = attempt;
    let position = ctx.currentTime,
      changed = performance.now();
    const inspect = () => {
      if (token !== attempt || own !== ctx) return;
      watch = null;
      if (document.hidden) return fail("hidden");
      if (own.state === "running" && own.currentTime > position) {
        ready = true;
        position = own.currentTime;
        changed = performance.now();
        if (!active && !solos.size) return;
      } else if (performance.now() - changed > (ready ? 860 : 1450)) {
        return fail(own.state === "running" ? "clock" : "permission");
      }
      watch = setTimeout(inspect, 125);
    };
    watch = setTimeout(inspect, 125);
  }
  function observe(own) {
    own.onstatechange = () => {
      if (ctx !== own || change) return;
      anchor = null;
      if (own.state === "running") return;
      if (tail) tail.wall = null;
      if (
        (active || solos.size || watch != null) &&
        (ready || own.state === "closed" || own.state === "interrupted")
      )
        fail("interrupted");
      ready = false;
    };
  }
  function wake() {
    if (document.hidden || muted) return;
    if (ctx?.state === "closed" || ctx?.state === "interrupted") close();
    blocked = false;
    if (!ctx) {
      ctx = new AudioContext({ latencyHint: "interactive" });
      observe(ctx);
      bus = ctx.createGain();
      bus.gain.value = muted ? 0 : 1;
      bus.connect(ctx.destination);
      score = ctx.createBuffer(2, data.length / 2, 48000);
      for (let ch = 0; ch < 2; ch++) {
        let out = score.getChannelData(ch);
        for (let i = 0; i < out.length; i++) out[i] = data[2 * i + ch] / 32768;
      }
      // Unpitched pawl contact. A short seeded impact excites two damped mechanical modes.
      click = ctx.createBuffer(1, 2352, 48000);
      let buf = click.getChannelData(0),
        seed = 8974;
      for (let i = 0; i < buf.length; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const t = i / 48000,
          bounce = Math.max(0, t - 0.012);
        const strike = (s, n) =>
          Math.min(s * 7800, 1) *
          ((n * 0.79 + Math.sin(13649 * s) * 0.38) * Math.exp(-1050 * s) +
            0.4 * Math.sin(5450 * s) * Math.exp(-290 * s));
        buf[i] =
          0.108 *
          (strike(t, seed / 2147483648 - 1) +
            0.28 * strike(bounce, seed / 2147483648 - 1));
      }
    }
    watchClock();
    if (ctx.state === "running") {
      if (ctx.currentTime > 0) ready = true;
      return;
    }
    const own = ctx,
      token = attempt;
    // A denied gesture or a pending resume must not queue a later surprise.
    const pending = ctx.resume();
    pending.catch((e) => {
      if (ctx === own && token === attempt)
        fail(e.name === "NotAllowedError" ? "permission" : "interrupted");
    });
    return pending;
  }
  // Solo voices share the original samples and envelope, but their timing belongs
  // to the input events. The audio clock can be stationary during the first resume.
  const solos = new Set();
  let tail = null,
    anchor = null;
  function cut(note, end) {
    if (!note || note.end <= end) return;
    note.gate.gain.setValueAtTime(1, end - 0.007);
    note.gate.gain.linearRampToValueAtTime(0, end);
    note.src.stop(end);
    note.end = end;
  }
  function cancelSolos() {
    tail = anchor = null;
    for (const v of solos) {
      const now = ctx.currentTime;
      if (v.at >= now || ctx.state !== "running") {
        v.gate.disconnect();
        v.src.stop();
        v.src.onended();
      } else if (v.end > now) {
        next = Math.max(next, now + 0.008);
        const g = v.gate.gain;
        g.cancelScheduledValues(now);
        g.setValueAtTime(g.value, now);
        g.linearRampToValueAtTime(0, now + 0.007);
        v.src.stop(now + 0.008);
        v.end = now + 0.008;
      }
    }
  }
  function hush(keepSolos = false) {
    if (change) {
      close();
      return;
    }
    if (!keepSolos) {
      disarm();
      cancelSolos();
    }
    if (!active) return;
    let { src, vol } = active,
      at = ctx.currentTime;
    active = null;
    if (ctx.state !== "running") {
      vol.disconnect();
      src.stop();
      return;
    }
    if (vol.gain.cancelAndHoldAtTime) vol.gain.cancelAndHoldAtTime(at);
    else {
      let prev = vol.gain.value;
      vol.gain.cancelScheduledValues(at);
      vol.gain.setValueAtTime(prev, at);
    }
    vol.gain.linearRampToValueAtTime(0, at + 0.007);
    src.stop(at + 0.008);
    next = at + 0.008;
  }
  function sound(buffer, from, dur, level, attack, fade, solo) {
    if (!solo) hush();
    const src = ctx.createBufferSource(),
      vol = ctx.createGain();
    const at = solo?.at ?? Math.max(ctx.currentTime, next),
      end = at + dur;
    src.buffer = buffer;
    src.connect(vol);
    vol.gain.value = 0;
    vol.gain.setValueAtTime(0, at);
    vol.gain.linearRampToValueAtTime(level, at + Math.min(attack, dur * 0.2));
    vol.gain.setValueAtTime(level, Math.max(at + dur * 0.4, end - fade));
    vol.gain.linearRampToValueAtTime(0, end);
    if (solo) {
      const gate = ctx.createGain();
      vol.connect(gate);
      gate.connect(bus);
      tail = Object.assign(solo, { gate, src, end });
      solos.add(solo);
      src.onended = () => {
        src.onended = null;
        src.disconnect();
        vol.disconnect();
        gate.disconnect();
        solos.delete(solo);
        if (tail === solo) {
          tail = null;
          anchor =
            ctx.state === "running"
              ? { clock: ctx.currentTime, wall: performance.now() }
              : null;
        }
      };
    } else {
      vol.connect(bus);
      active = {
        src,
        vol,
        auto: buffer === score && level === 1 && attack === 0.006,
      };
      src.onended = () => {
        src.disconnect();
        vol.disconnect();
        if (active?.src === src) active = null;
      };
    }
    src.start(at, from, dur);
    watchClock();
    return at;
  }
  function run(t) {
    return sound(score, t, 12 - t, 1, 0.006, 0.009) - t;
  }
  // Only one replacement context can be pending at a time. The old one
  // stays authoritative until both renderers have crossed the splice.
  let change = null;
  function exchange(origin, done, unavailable) {
    if (change) return true;
    if (!active?.auto || ctx?.state !== "running" || muted || document.hidden)
      return false;
    const old = ctx,
      prior = active,
      first = old.currentTime,
      began = performance.now();
    let fresh,
      output,
      src,
      vol,
      timer,
      plan,
      invalid = false;
    const samples = [];
    function discard() {
      clearTimeout(timer);
      if (src) {
        src.onended = null;
        src.disconnect();
        try {
          src.stop();
        } catch {
          /* Unstarted source. */
        }
      }
      output?.disconnect();
      if (fresh && fresh.state !== "closed") fresh.close().catch(() => {});
      change = null;
    }
    function abort() {
      if (change !== discard) return;
      discard();
      if (document.hidden) return fail("hidden");
      if (
        old.state !== "running" ||
        invalid ||
        (old.currentTime <= first && performance.now() - began > 350)
      )
        return fail("interrupted");
      if (plan) {
        // Roll back an interrupted replacement without resetting the old score.
        const g = prior.vol.gain,
          at = old.currentTime;
        const hold = Math.max(0, Math.min(1, (plan.off - at) / plan.fade));
        g.cancelScheduledValues(at);
        g.setValueAtTime(hold, at);
        g.linearRampToValueAtTime(1, at + 0.005);
        g.setValueAtTime(1, Math.max(at + 0.005, origin + 11.991));
        g.linearRampToValueAtTime(0, Math.max(at + 0.006, origin + 12));
      }
      watchClock();
      unavailable();
    }
    function take() {
      change = null;
      const keepScore = score,
        keepClick = click;
      close();
      ctx = fresh;
      bus = output;
      score = keepScore;
      click = keepClick;
      observe(ctx);
      ready = true;
      blocked = false;
      active = { src, vol, auto: true };
      src.onended = () => {
        src.disconnect();
        vol.disconnect();
        if (active?.src === src) active = null;
      };

      watchClock();
      done(plan.origin);
    }
    function poll() {
      if (change !== discard) return;
      if (document.hidden) return fail("hidden");
      const age = performance.now() - began,
        a = old.currentTime,
        b = fresh.currentTime;
      if (fresh.state === "closed" || fresh.state === "interrupted")
        return abort();
      if (plan) {
        if (fresh.state !== "running") return abort();
        if (
          b >= plan.end &&
          (a >= plan.off + 0.018 ||
            invalid ||
            old.state !== "running" ||
            age > plan.limit)
        )
          return take();
        if (age > plan.limit) return abort();
      } else if (age > 1050) return abort();
      else if (fresh.state === "running" && b > 0.012) {
        const pos = a - origin;
        if (old.state !== "running" || (age > 145 && a === first)) {
          // No advancing reference. Silence the stale route before using the
          // saved position. Never invent elapsed time for a stopped clock.
          invalid = true;
          if (pos >= 11.995) return fail("interrupted");
          plan = { offset: Math.max(0, pos), at: b + 0.012, fade: 0.006 };
          bus.disconnect();
          arm();
          return take();
        }
        if (pos > 11.9) {
          discard();
          watchClock();
          return;
        }
        if (a > first && b !== samples.at(-1)?.b) {
          samples.push(clockPair(old, fresh, a, b));
          if (samples.length > 7) samples.shift();
          const alignment = commonTime(samples, old, fresh, age);
          if (alignment) {
            const { delta, exact } = alignment;
            // Pick a low-energy point in the next phrase, leaving both render
            // queues ample lead. Round the offset once, on the 48 kHz PCM grid.
            const fade = exact ? 0.008 : 0.003;
            const offset = quietPoint(
              data,
              Math.max(pos, b - origin - delta) + 0.026,
              fade,
            );
            if (offset > 11.98) return abort();
            const off = origin + offset + (exact ? fade : 0);
            plan = { offset, off, fade, at: origin + offset + delta };
            arm();
            const gain = prior.vol.gain;
            gain.cancelScheduledValues(off - fade);
            gain.setValueAtTime(1, off - fade);
            gain.linearRampToValueAtTime(0, off);
          }
        }
      }
      timer = setTimeout(check, 6);
    }
    function arm() {
      const { at, offset, fade } = plan;
      const end = at + 12 - offset;
      plan.origin = at - offset;
      plan.end = at + fade + 0.018;
      plan.limit = performance.now() - began + 320;
      vol = fresh.createGain();
      src = fresh.createBufferSource();
      src.buffer = score;
      src.connect(vol);
      vol.connect(output);
      const g = vol.gain;
      // A scheduled start can round a fraction of a sample ahead of its
      // first automation event. Never let that frame through at unity.
      g.value = 0;
      g.setValueAtTime(0, at);
      g.linearRampToValueAtTime(1, at + fade);
      g.setValueAtTime(1, Math.max(at + fade, end - 0.009));
      g.linearRampToValueAtTime(0, end);
      src.start(at, offset, 12 - offset);
    }
    function check() {
      try {
        poll();
      } catch {
        abort();
      }
    }
    disarm();
    change = discard;
    try {
      // Construct and request resume inside the actual input handler.
      fresh = new AudioContext({ latencyHint: "interactive" });
      output = fresh.createGain();
      output.connect(fresh.destination);
      if (fresh.state !== "running") fresh.resume().catch(abort);
      check();
    } catch {
      abort();
    }
    return true;
  }
  function tick(kind, key = -1) {
    if (
      document.hidden ||
      muted ||
      !ctx ||
      (ctx.currentTime - last < 0.062 &&
        (key < 0 || kind === "back" || lastKey >= 0))
    )
      return;
    const now = ctx.currentTime,
      dir = kind === "back" ? "b" : "f";
    if (now - (past.get(dir + key) ?? -1) < 0.14) return;
    if ((kind === "grab" || kind === "detent") && active && !active.auto)
      return;
    last = now;
    past.set(dir + key, now);
    lastKey = key;
    if (key < 0 || kind === "back") {
      sound(
        click,
        0,
        click.duration,
        kind === "grab" ? 0.83 : kind === "back" ? 0.6 : 0.37,
        0.00033,
        0.006,
      );
      return;
    }
    note(key);
  }
  function solo(key, stamp) {
    if (
      document.hidden ||
      muted ||
      (tail && tail.key === key && stamp - tail.stamp < 140)
    )
      return;
    wake();
    // Reserve real audio start times even while suspended. No timer or delayed
    // callback can launch another note after reset, blur, mute or playback.
    let clock = ctx.currentTime;
    // A newly running renderer may still expose zero in a late key handler.
    // A genuinely suspended context has no wall-clock reference.
    const wall = ctx.state === "running" ? performance.now() : null;
    // A busy main thread can receive several delayed events with one stale
    // currentTime while the renderer is already past the proposed second onset.
    // Bound this correction to one short, uninterrupted running phrase.
    if (wall !== null && tail?.wall != null) {
      const elapsed = (wall - tail.wall) / 1000;
      if (
        elapsed < 0.36 &&
        (clock > 0 || wall - stamp > 12) &&
        clock - tail.clock < elapsed - 0.012
      )
        clock = tail.clock + elapsed;
    }
    // After a quiet gap the first read can itself be old. Use the last
    // natural ending only while the same audio clock is known to be running.
    if (wall !== null && anchor && wall - anchor.wall < 10000) {
      const lag = anchor.clock + (wall - anchor.wall) / 1000 - clock;
      if (lag > 0.012 && lag < 0.09) clock += lag;
    }
    anchor = null;
    const at = Math.max(
      clock + 0.006,
      next,
      tail ? tail.at + Math.max(0.032, (stamp - tail.stamp) / 1000) : 0,
    );
    cut(tail, at - 0.001);
    const voice = { key, stamp, at, clock, wall };

    note(key, voice);
  }
  function note(key, voice) {
    const t = list[key],
      length = Math.min(
        (list[key + 1] ?? 11) - t - 0.007,
        key < 3 ? 0.47 : key === 8 ? 0.48 : key < 7 ? 0.21 : 0.34,
      );
    // Undo just the C introduction gain for isolated gestures. The full
    // ensemble and native playback both use the approved C samples as-is.
    const level =
      key < 3
        ? 2.607
        : key < 7
          ? 0.725
          : key === 8
            ? 1.48
            : key >= 18
              ? 1.28
              : 0.81;
    sound(
      score,
      t - 0.007,
      length,
      level,
      0.002,
      Math.min(0.122, length * 0.4),
      voice,
    );
  }
  // Emit crossings over an unwrapped arc. A retrace unlocks a note after a short physical excursion.
  let block = -1;
  function cross(p, q) {
    if (p === q || !ctx || muted || document.hidden || ctx.state === "closed")
      return;
    const dir = q > p ? 1 : -1;
    const lo = Math.min(p, q),
      hi = Math.max(p, q),
      near = 1e-7;
    function crossed(x) {
      return dir > 0
        ? x > lo + near && x <= hi + near
        : x >= lo - near && x < hi - near;
    }
    if (block >= 0 && Math.abs(p - points[block]) > 0.036) block = -1;
    for (let i = 0; i < points.length; i++) {
      let j = dir > 0 ? i : points.length - 1 - i;
      const x = points[j];
      if (crossed(x) || crossed(x - 12) || crossed(x + 12)) {
        if (dir > 0) {
          if (block !== j) tick("forward", j);
          block = j;
        } else tick("back", j);
        return;
      }
    }
    if (
      dir < 0 &&
      Math.floor(p * 6) !== Math.floor(q * 6) &&
      ctx.currentTime - last > 0.094
    )
      tick("back");
    if (
      dir > 0 &&
      Math.floor(p * 4) !== Math.floor(q * 4) &&
      ctx.currentTime - last > 0.19
    )
      tick("detent");
  }
  return {
    wake,
    run,
    exchange,
    close,
    cross,
    hush,
    tick,
    solo,
    cancelSolos,
    reset() {
      block = -1;
      last = -1;
      past.clear();
      hush();
    },
    mute(v) {
      muted = v;
      if (bus) {
        let t = ctx.currentTime,
          g = bus.gain;
        g.cancelScheduledValues(t);
        if (active) {
          g.setValueAtTime(g.value, t);
          g.linearRampToValueAtTime(v ? 0 : 1, t + 0.007);
        } else g.value = v ? 0 : 1;
        if (v && !active?.auto) hush();
      }
    },
    now: () => ctx?.currentTime || 0,
  };
}

// Both timestamps must refer to frames already sent to the device. The
// first few callbacks often report zero even though currentTime advances.
function clockPair(old, fresh, a, b) {
  const raw = b - a;
  let stamp = null;
  try {
    const x = old.getOutputTimestamp?.(),
      y = fresh.getOutputTimestamp?.(),
      now = performance.now();
    const valid = (v, t) =>
      v?.contextTime > 0 &&
      v.contextTime <= t + 0.002 &&
      t - v.contextTime < 0.4 &&
      v.performanceTime > 0 &&
      Math.abs(now - v.performanceTime) < 200;
    if (valid(x, a) && valid(y, b)) {
      const offset =
        y.contextTime -
        x.contextTime +
        (x.performanceTime - y.performanceTime) / 1000;
      if (Math.abs(raw - offset) < 0.1) stamp = offset;
    }
  } catch {
    /* Timestamps are optional. Fall back to the latency model. */
  }
  return { raw, stamp, b };
}
function commonTime(samples, old, fresh, elapsed) {
  if (samples.length < 4) return;
  const median = (values) =>
    values.slice().sort((a, b) => a - b)[values.length >> 1];
  const raw = median(samples.map((p) => p.raw));
  const times = samples.filter((p) => p.stamp !== null).map((p) => p.stamp);
  const stamp = median(times);
  const near = (values, v, eps) =>
    values.filter((x) => Math.abs(x - v) < eps).length;
  const locked =
    near(
      samples.map((p) => p.raw),
      raw,
      0.00003,
    ) >= 3;
  if (near(times, stamp, 0.00025) >= 3) {
    // Matching device render quanta are more precise than rounded wall
    // timestamps. Interpolate linearly only for the same in-phase signal.
    if (
      locked &&
      Math.abs(raw - stamp) < 0.00025 &&
      old.sampleRate === fresh.sampleRate
    )
      return { delta: raw, exact: true };
    return { delta: stamp, exact: false };
  }
  if (samples.length < 7 && elapsed < 165) return;
  const lag = (c) => (c.baseLatency || 0) + (c.outputLatency || 0);
  const delta = raw + lag(old) - lag(fresh);
  // Missing/quantized output timestamps prevent a phase guarantee. Use
  // adjacent fades with no scheduled overlap instead of mixing two phases.
  return { delta: times.length >= 3 ? stamp : delta, exact: false };
}
function quietPoint(pcm, after, fade) {
  const first = Math.ceil(after * 48000),
    guard = Math.round(fade * 48000);
  let best = Infinity,
    at = first;
  for (let i = first; i <= first + 1536; i += 24) {
    let power = 0;
    for (let j = i - guard; j < i + guard; j += 4)
      power += pcm[2 * j] ** 2 + pcm[2 * j + 1] ** 2;
    if (power < best) {
      at = i;
      best = power;
    }
  }
  return at / 48000;
}
