/* ============================================================
   Back Reset - stretch routine player
   ------------------------------------------------------------
   Steps through the flat segment list from routines.js against an
   absolute `endsAt`, so a busy main thread can never drift the
   clock. Holds the screen wake lock while a routine runs.
   ============================================================ */

const Stretch = (() => {
  const TICK_MS      = 200;
  const BACK_GRACE   = 3;     // seconds into an exercise before "back" restarts it
  const RING_CIRC    = 2 * Math.PI * 52;
  const COUNT_IN     = [3, 2, 1];
  const PHASE_TEXT   = {
    ready: "Get ready",
    timed: "Breathe",
    hold:  "Hold",
    relax: "Relax",
    switch: "Switch",
    rest:  "Rest",
  };

  const $ = (id) => document.getElementById(id);
  const els = {
    pick: $("pickScreen"), play: $("playArea"), done: $("doneScreen"),
    list: $("routineList"),
    plan: $("planNote"),
    exCount: $("exCount"), poseImg: $("poseImg"), pose: $("pose"),
    ring: $("timerRing"), num: $("timerNum"), pill: $("phasePill"),
    name: $("exName"), side: $("exSide"), label: $("exLabel"), tip: $("exTip"),
    fill: $("sessionFill"), next: $("nextLabel"), left: $("sessionLeft"),
    pause: $("pauseBtn"), prev: $("prevBtn"), skip: $("nextBtn"), stop: $("stopBtn"),
    voice: $("voiceBtn"), doneText: $("doneText"), doneCount: $("doneCount"),
    again: $("againBtn"), playInfo: $("playInfoBtn"), info: $("routineOverlay"),
    infoTitle: $("routineTitle"), infoSum: $("routineSum"), infoSteps: $("routineSteps"),
  };

  let selected = Store.get("routine", "release");
  let plan     = null;
  let idx      = 0;
  let endsAt   = 0;
  let remainMs = 0;
  let paused   = false;
  let ticker   = null;
  let lastWhole = null;
  let paceKey  = null;

  els.ring.style.strokeDasharray = RING_CIRC;

  /* ── Today's tally (recorded in History, shown in the Log tab) ─ */
  function bumpTally(id) {
    History.add(id, 1);
    History.save();
    return History.day()[id];
  }

  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

  // Phase 2 routines are faded while you're still in Phase 1 (they still start if tapped).
  const notYet = (r) => r.fromDay >= PHASE_TWO_DAY && Phase.of() === 1;

  // Which phase a routine belongs to, and how far off it is if you're not there yet.
  function phaseTag(r) {
    const phase2 = r.fromDay >= PHASE_TWO_DAY;
    const left = r.fromDay - Targets.dayNumber();
    let hint = "";
    if (phase2 && Phase.of() === 1) {
      hint = left > 0 ? `in ${plural(left, "day")}` : "when you move on";
      hint = ` <span class="day-hint">· ${hint}</span>`;
    }
    return `<span class="routine-phase">Day ${r.fromDay} on · ` +
      `${phase2 ? "Phase 2" : "Phases 1 &amp; 2"}${hint}</span>`;
  }

  function badgeFor(n, target) {
    if (target > 0) {
      const met = n >= target ? " met" : "";
      return `<span class="done-badge${met}">${n} of ${target} today</span>`;
    }
    return n ? `<span class="done-badge">${n}× today</span>` : "";
  }

  /* ── Phase pills (top of the picker) ──────────────────────────
     A pill per phase, side by side: filled for the phase you're in, outlined for the
     other. Tapping one opens its plan below; the other phase's plan holds the switch. */
  const READY_FOR_TWO = "Phase 2 is for once the spasms have stopped, everyday moves " +
    "(getting up, walking, socks on) are mostly comfortable and pain is mostly 3/10 or less.";
  let openPill = null;           // the phase whose pill is open, if any

  // How you got to today's phase, shown inside its pill.
  function phaseStatus() {
    const n = Targets.dayNumber();
    const p = Phase.of();
    if (p === 2 && !Phase.chosen() && n >= PHASE_TWO_DAY) {
      return `Moved to Phase 2 automatically at Day ${PHASE_TWO_DAY}.`;
    }
    if (p === 2) return n < PHASE_TWO_DAY ? "You moved on early." : "You're in Phase 2.";
    if (n < PHASE_TWO_DAY) {
      return `Moves to Phase 2 by itself on Day ${PHASE_TWO_DAY}, in ` +
        `${plural(PHASE_TWO_DAY - n, "day")}.`;
    }
    return "You're staying in Phase 1 until you move on.";
  }

  // Points down while a pill is collapsed; CSS turns it up when the pill is open.
  const CHEVRON = '<svg class="stage-chev" viewBox="0 0 12 12" aria-hidden="true">' +
    '<path d="M2.5 4.5 6 8l3.5-3.5"/></svg>';

  function renderPlan() {
    const now = Phase.of();
    const pills = PHASES.map((p, i) => {
      const here = p.n === now;
      const to = PHASES[i + 1] ? `-${PHASES[i + 1].fromDay - 1}` : " on";
      const cls = `${here ? " here" : ""}${openPill === p.n ? " open" : ""}`;
      return `<button class="stage-pill${cls}"` +
        ` data-phase="${p.n}" aria-expanded="${openPill === p.n}"><b>${p.name}</b>` +
        `<span>Day ${p.fromDay}${to}` +
        `${here ? ' · <em class="stage-here">you are here</em>' : ""}</span>${CHEVRON}</button>`;
    }).join("");
    let body = "";
    if (openPill) {
      const p = PHASES[openPill - 1];
      const here = p.n === now;
      const notes = [p.plan];
      if (here) notes.push(`${phaseStatus()} Each day remembers its phase.`);
      if (p.n === 2) notes.push(READY_FOR_TWO);
      if (!here && p.n === 1) notes.push("Not there yet? Go back - it stays in Phase 1 " +
        "until you move on.");
      const go = here ? "" :
        `<button class="stage-go" data-phase="${p.n}">Switch to Phase ${p.n}</button>`;
      body = `<div class="stage-body${here ? " here" : ""}">` +
        notes.map((t) => `<p>${t}</p>`).join("") + `${go}</div>`;
    }
    els.plan.innerHTML = `<div class="stage-row">${pills}</div>${body}`;
  }

  els.plan.addEventListener("click", (e) => {
    const go = e.target.closest(".stage-go");
    if (go) {
      openPill = null;
      Phase.set(Number(go.dataset.phase));
      return;
    }
    const pill = e.target.closest(".stage-pill");
    if (!pill) return;
    const n = Number(pill.dataset.phase);
    openPill = openPill === n ? null : n;
    renderPlan();
  });

  /* ── What's in a routine (the ? popup) ─────────────────────── */
  let resumeAfterInfo = false;   // the player was paused for the popup, so resume after

  function showInfo(id, opts, nowIdx = -1) {
    const sum = routineSummary(id, opts);
    const big3 = id === "big3" ? ` · ${opts.pyramid} pyramid in Phase ${Phase.of()}` : "";
    els.infoTitle.textContent = sum.routine.name;
    els.infoSum.textContent = `About ${Math.round(sum.total / 60)} min, including time to ` +
      `get into each position${big3}.`;
    els.infoSteps.innerHTML = sum.rows.map((row, i) =>
      `<li class="${i === nowIdx ? "now" : ""}"><img src="${row.img}" alt="">` +
      `<span><span class="step-name"><b>${row.name}</b>${i === nowIdx ? " <em>now</em>" : ""}` +
      `</span><span class="step-detail">${row.detail}</span></span></li>`).join("");
    els.info.classList.add("visible");
    BackNav.open("modal", () => els.info.classList.remove("visible"));
  }

  // While a routine runs, the popup pauses it and closing the popup carries on.
  els.playInfo.addEventListener("click", () => {
    if (!plan) return;
    resumeAfterInfo = !paused;
    if (!paused) togglePause();
    showInfo(plan.routine.id, plan.opts, plan.segments[idx].exIdx);
  });
  new MutationObserver(() => {
    if (els.info.classList.contains("visible") || !resumeAfterInfo) return;
    resumeAfterInfo = false;
    if (plan && paused) togglePause();
  }).observe(els.info, { attributes: true, attributeFilter: ["class"] });

  /* ── Routine picker ────────────────────────────────────────── */
  function renderPicker() {
    renderPlan();
    const today = History.day();
    const targets = Targets.get(Phase.of());
    const opts = big3Options();
    els.list.innerHTML = ROUTINES.map((r) => {
      const mins = Math.round(buildRoutine(r.id, opts).total / 60);
      const badge = badgeFor(today[r.id] || 0, targets[r.id] || 0) || "<span></span>";
      const blurb = typeof r.blurb === "function" ? r.blurb(opts) : r.blurb;
      return `
        <button class="routine${notYet(r) ? " not-yet" : ""}" data-id="${r.id}"
          aria-label="Start ${r.name}">
          <span class="routine-title"><span class="routine-name">${r.name}</span>
            <span class="info-btn" data-info="${r.id}" role="button"
              aria-label="What's in ${r.name}">?</span></span>
          <span class="routine-when">${r.when}</span>
          <span class="routine-blurb">${blurb}</span>
          <span class="routine-foot">${badge}${phaseTag(r)}
            <span class="routine-go">▶ ${mins} min</span></span>
        </button>`;
    }).join("");
  }

  els.list.addEventListener("click", (e) => {
    const info = e.target.closest("[data-info]");
    if (info) { showInfo(info.dataset.info, big3Options()); return; }
    const btn = e.target.closest(".routine");
    if (!btn) return;
    // Tapping a card starts it; every routine opens with time to get into position.
    selected = btn.dataset.id;
    Store.set("routine", selected);
    start();
  });

  /* ── Pose images ───────────────────────────────────────────── */
  const preloaded = {};
  function preload() {
    Object.values(EXERCISES).forEach((e) => {
      if (preloaded[e.img]) return;
      const img = new Image();
      img.src = e.img;
      preloaded[e.img] = img;
    });
  }

  function showPose(src) {
    if (els.poseImg.getAttribute("src") === src) return;
    els.poseImg.src = src;
    els.pose.classList.remove("animate-in");
    void els.pose.offsetWidth;
    els.pose.classList.add("animate-in");
  }

  /* ── Rendering ─────────────────────────────────────────────── */
  function setRing(fraction) {
    els.ring.style.strokeDashoffset = RING_CIRC * (1 - fraction);
  }

  function nextExerciseName() {
    const cur = plan.segments[idx];
    const nxt = plan.segments.find((s, i) => i > idx && s.exIdx !== cur.exIdx);
    return nxt ? `Next: ${EXERCISES[nxt.ex].name}` : "Last one";
  }

  function renderSegment() {
    const s = plan.segments[idx];
    const e = EXERCISES[s.ex];
    showPose(e.img);
    els.exCount.textContent = `${s.exIdx + 1} of ${plan.exCount} · ${plan.routine.name}`;
    els.name.textContent = e.name;
    els.side.textContent = s.side || "";
    els.label.textContent = s.label || "";
    els.tip.textContent = s.kind === "ready" && s.how ? s.how : e.tip;
    els.pill.textContent = PHASE_TEXT[s.kind];
    els.play.dataset.kind = s.kind;
    els.next.textContent = nextExerciseName();
  }

  function renderClock() {
    const s = plan.segments[idx];
    const leftMs = paused ? remainMs : Math.max(0, endsAt - Date.now());
    const left = Math.ceil(leftMs / MS_PER_SEC);
    els.num.textContent = left >= 60 ? fmtClock(left) : String(left);
    els.num.classList.toggle("long", left >= 60);
    setRing(leftMs / (s.secs * MS_PER_SEC));
    const before = plan.segments.slice(0, idx).reduce((sum, x) => sum + x.secs, 0);
    const done = before + (s.secs - leftMs / MS_PER_SEC);
    els.fill.style.width = `${Math.min(100, (done / plan.total) * 100)}%`;
    els.left.textContent = `${fmtClock(plan.total - done)} left`;
    return left;
  }

  /* ── Cues ──────────────────────────────────────────────────── */
  function cueEnter(s) {
    switch (s.kind) {
      case "ready":
        Voice.speak(s.say);
        break;
      case "timed":
        if (!EXERCISES[s.ex].pace) Sound.seq([[880, 0]], 0.22);
        break;
      case "hold":
        Sound.seq([[880, 0]], 0.22);
        Voice.speak("Hold");
        break;
      case "relax":
        Sound.seq([[523, 0]], 0.16);
        Voice.speak("Relax");
        break;
      case "switch":
        Sound.seq([[523, 0]], 0.16);
        Voice.speak(s.say || "Switch");
        break;
      case "rest":
        Sound.seq([[523, 0], [440, 0.2]], 0.16);
        Voice.speak(s.say || "Rest");
        break;
    }
  }

  // Count-in pips for the segments that lead into effort.
  function cueTick(s, left) {
    if (!COUNT_IN.includes(left)) return;
    if (["ready", "rest", "relax", "switch"].includes(s.kind)) {
      Sound.pip(left === 1 ? 740 : 600, 0.13);
    }
  }

  /* ── Pacing ──────────────────────────────────────────────────
     Moving exercises (cat-cow, bridges, roll-downs...) carry a `pace` such as
     [["Arch", 4], ["Round", 4]]: each half gets a soft pip, the word on screen and,
     with voice on, the word spoken - so you move with the rhythm instead of holding. */
  const PACE_FREQS = [660, 520];
  const PACE_VOL   = 0.12;
  const RHYTHM_WORD_VOL = 0.2;   // the in-between words are spoken quietly
  const PACE_TAIL_MS = 1200;   // no new cue this close to the end of the exercise

  function paceAt(pace, t) {
    const cycle = pace.reduce((sum, [, d]) => sum + d, 0);
    const rep = Math.floor(t / cycle);
    let r = t - rep * cycle;
    let i = 0;
    while (i < pace.length - 1 && r >= pace[i][1]) { r -= pace[i][1]; i++; }
    return { rep, i };
  }

  function paceTick() {
    const s = plan.segments[idx];
    const pace = EXERCISES[s.ex].pace;
    if (s.kind !== "timed" || !pace) return;
    const leftMs = Math.max(0, endsAt - Date.now());
    const { rep, i } = paceAt(pace, s.secs - leftMs / MS_PER_SEC);
    const key = `${idx}:${rep}:${i}`;
    if (key === paceKey) return;
    paceKey = key;
    els.pill.textContent = pace[i][0];
    els.label.textContent = (s.label ? `${s.label} · ` : "") + `Rep ${rep + 1}`;
    if (leftMs < PACE_TAIL_MS) return;
    Sound.pip(PACE_FREQS[i % PACE_FREQS.length], PACE_VOL);
    if (Store.get("rhythm", "quiet") === "quiet") Voice.speak(pace[i][0], RHYTHM_WORD_VOL);
  }

  /* ── Engine ────────────────────────────────────────────────── */
  function enter(i, announce = true) {
    idx = i;
    const s = plan.segments[idx];
    endsAt = Date.now() + s.secs * MS_PER_SEC;
    remainMs = s.secs * MS_PER_SEC;
    lastWhole = null;
    paceKey = null;
    renderSegment();
    renderClock();
    if (announce && !paused) {
      cueEnter(s);
      paceTick();
    }
  }

  function tick() {
    if (!plan || paused) return;
    // Step over any segments that ended (a throttled tab can miss several ticks).
    while (Date.now() >= endsAt) {
      if (idx + 1 >= plan.segments.length) { finish(); return; }
      const carry = endsAt;
      enter(idx + 1);
      endsAt = carry + plan.segments[idx].secs * MS_PER_SEC;
    }
    const left = renderClock();
    paceTick();
    if (left !== lastWhole) {
      lastWhole = left;
      cueTick(plan.segments[idx], left);
    }
  }

  function start() {
    Sound.get();   // unlock audio inside the tap
    plan = buildRoutine(selected, big3Options());
    paused = false;
    els.pause.textContent = "Pause";
    els.pick.classList.remove("visible");
    els.done.classList.remove("visible");
    els.play.classList.add("visible");
    enter(0);
    clearInterval(ticker);
    ticker = setInterval(tick, TICK_MS);
    Wake.on("stretch");
    document.dispatchEvent(new CustomEvent("stretch:state", { detail: true }));
    BackNav.open("stretch", onBackGesture);
  }

  // Back gesture: while a routine runs, ask first (a stray swipe shouldn't lose it); from
  // the finish screen, go back to the list.
  function onBackGesture() {
    if (plan && !confirm("Stop this routine?")) {
      BackNav.open("stretch", onBackGesture);
      return;
    }
    if (plan) { teardown(); plan = null; }
    showPicker();
  }

  function togglePause() {
    if (!plan) return;
    if (paused) {
      paused = false;
      endsAt = Date.now() + remainMs;
      els.pause.textContent = "Pause";
    } else {
      remainMs = Math.max(0, endsAt - Date.now());
      paused = true;
      els.pause.textContent = "Resume";
      Voice.stop();
    }
  }

  function firstOfExercise(exIdx) {
    return plan.segments.findIndex((s) => s.exIdx === exIdx);
  }

  function skip() {
    if (!plan) return;
    const cur = plan.segments[idx].exIdx;
    const nxt = plan.segments.findIndex((s) => s.exIdx > cur);
    if (nxt < 0) { finish(); return; }
    enter(nxt);
  }

  function back() {
    if (!plan) return;
    const cur = plan.segments[idx].exIdx;
    const first = firstOfExercise(cur);
    const elapsed = plan.segments[idx].secs - (endsAt - Date.now()) / MS_PER_SEC;
    const restart = idx !== first || elapsed > BACK_GRACE || cur === 0;
    enter(restart ? first : firstOfExercise(cur - 1));
  }

  function teardown() {
    clearInterval(ticker);
    ticker = null;
    Voice.stop();
    Wake.off("stretch");
    els.play.classList.remove("visible");
    document.dispatchEvent(new CustomEvent("stretch:state", { detail: false }));
  }

  function finish() {
    const name = plan.routine.name;
    const id = plan.routine.id;
    const n = bumpTally(id);
    teardown();
    plan = null;
    els.doneText.textContent = `${name} complete. Getting up: brace lightly, roll onto ` +
      "your side as one piece, push up to hands and knees, then half-kneel and stand.";
    const target = Targets.get(Phase.of())[id] || 0;
    const day = `Day ${Targets.dayNumber()}`;
    els.doneCount.textContent = target > 0 ?
      `${day}: ${n} of ${target}${n >= target ? " - target met" : ""}.` :
      `${day}: ${n}× so far.`;
    els.done.classList.add("visible");
    Sound.seq([[523, 0], [659, 0.18], [784, 0.36]], 0.18);
    Voice.speak(`${name} complete. Nicely done.`);
  }

  function stop() {
    teardown();
    plan = null;
    showPicker();
    BackNav.closed("stretch");
  }

  function doneToPicker() {
    showPicker();
    BackNav.closed("stretch");
  }

  function showPicker() {
    els.done.classList.remove("visible");
    els.play.classList.remove("visible");
    els.pick.classList.add("visible");
    renderPicker();
  }

  function renderVoice() {
    els.voice.classList.toggle("muted", !Voice.isOn());
  }

  els.pause.addEventListener("click", togglePause);
  els.skip.addEventListener("click", skip);
  els.prev.addEventListener("click", back);
  els.stop.addEventListener("click", stop);
  els.again.addEventListener("click", doneToPicker);
  els.voice.addEventListener("click", () => { Voice.toggle(); renderVoice(); });

  // Catch up straight away when the page comes back (screen was off, app switch).
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") tick();
  });

  document.addEventListener("day:changed", renderPicker);
  document.addEventListener("phase:changed", renderPicker);
  renderPicker();
  renderVoice();
  preload();

  return { renderPicker, isActive: () => !!plan };
})();
