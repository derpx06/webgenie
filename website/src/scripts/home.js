// The home page's moving parts. Everything is readable without them.
import book from '../../public/assets/demos.json';
import { createSmoke } from './smoke.js';

const still = matchMedia('(prefers-reduced-motion: reduce)');
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

// ── Smoke
const smokes = new Map();
for (const canvas of $$('canvas.smoke')) {
  const section = canvas.parentElement;
  const lamp = $('.lamp', section);
  const pane = $('.screen', section);
  const inside = el => {
    const [a, b] = [canvas.getBoundingClientRect(), el.getBoundingClientRect()];
    return { left: b.left - a.left, right: b.right - a.left, top: b.top - a.top, bottom: b.bottom - a.top, width: b.width, height: b.height };
  };
  const smoke = createSmoke(canvas, {
    still,
    source: () => { const l = inside(lamp); return [l.left + l.width * 0.945, l.top + l.height * 0.275]; },
    glass: pane ? () => inside(pane) : undefined,
  });
  smokes.set(section, smoke);
  const at = e => { const box = canvas.getBoundingClientRect(); return [e.clientX - box.left, e.clientY - box.top]; };
  section.addEventListener('pointermove', e => smoke.move(...at(e), e.movementX, e.movementY), { passive: true });
  section.addEventListener('pointerdown', e => smoke.puff(...at(e)), { passive: true });

  // Rub the lamp: back and forth over it, or press it.
  const button = lamp.closest('button');
  const hint = $('.rub', section);
  let rubbed = 0;
  const glow = power => {
    smoke.rub(power);
    rubbed += power;
    lamp.classList.add('rubbed');
    clearTimeout(lamp.calm);
    lamp.calm = setTimeout(() => lamp.classList.remove('rubbed'), 500);
    if (hint && rubbed > 1) $('span', hint).textContent = 'Your wish?';
  };
  button.addEventListener('pointermove', e => glow(Math.min(0.12, Math.hypot(e.movementX, e.movementY) / 500)), { passive: true });
  button.addEventListener('click', () => glow(1.2));
}

// ── Demos: recordings, with the address bar and the smoke following what WebGenie did in them.
const stage = $('#demo');
const video = $('video', stage);
const tabs = $$('[role=tab]', stage);
const play = $('.play', stage);
const address = $('.address span', stage);
let paused = still.matches;
let current = tabs[0].dataset.demo;
let cue = 0;

const goTo = url => {
  const { host, pathname, search } = new URL(url);
  address.innerHTML = '';
  address.append(Object.assign(document.createElement('b'), { textContent: host }), decodeURIComponent(pathname === '/' ? '' : pathname) + search);
};
// A phone shows a slice of the recording: the panel at first, then the part being clicked, then the panel's answer.
let pan = 1;
const slice = () => {
  const box = video.getBoundingClientRect();
  const scale = Math.max(box.width / video.width, box.height / video.height);
  return { box, scale, spare: video.width * scale - box.width };
};
const panTo = to => { pan = Math.min(1, Math.max(0, to)); video.style.objectPosition = `${pan * 100}% 0`; };
/** Where a point of the recording is, once the slice has moved there. */
const onPage = ({ x, y }) => {
  const { box, scale, spare } = slice();
  if (spare > 1) panTo((x * video.width * scale - box.width / 2) / spare);
  const base = $('.smoke', stage.closest('section')).getBoundingClientRect();
  return [box.left - pan * Math.max(0, spare) + x * video.width * scale - base.left, box.top + y * video.height * scale - base.top];
};
const LEAD = 0.5;
const follow = () => {
  const { cues, seconds } = book[current];
  for (; cue < cues.length; cue++) {
    const next = cues[cue];
    if (next.url ? next.t > video.currentTime : next.t - LEAD > video.currentTime) break;
    if (next.url) goTo(next.url);
    else smokes.get(stage.closest('section')).streak(...onPage(next));
  }
  $('[aria-selected=true]', stage).style.setProperty('--done', Math.min(1, video.currentTime / seconds));
  if (pan < 1 && video.currentTime > seconds - 3.6) panTo(1);
  if (!video.paused) requestAnimationFrame(follow);
};
const sync = () => {
  play.classList.toggle('is-paused', video.paused);
  play.setAttribute('aria-label', video.paused ? 'Play the recording' : 'Pause the recording');
};
const show = tab => {
  current = tab.dataset.demo;
  cue = 0;
  panTo(1);
  for (const b of tabs) {
    const on = b === tab;
    b.setAttribute('aria-selected', on);
    b.tabIndex = on ? 0 : -1;
    b.style.removeProperty('--done');
  }
  // Sideways only: a tab changing by itself must never move the page.
  tab.parentElement.scrollTo({ left: tab.offsetLeft - 12, behavior: still.matches ? 'auto' : 'smooth' });
  $('.screen', stage).setAttribute('aria-labelledby', tab.id);
  video.poster = `/assets/demo-${current}.jpg`;
  video.setAttribute('aria-label', tab.dataset.about);
  for (const s of $$('source', video)) s.src = `/assets/demo-${current}.${s.type.split('/')[1]}`;
  video.load();
  goTo(book[current].cues[0].url);
  if (!paused) video.play().catch(() => {});
};
tabs.forEach((tab, i) => {
  tab.addEventListener('click', () => show(tab));
  tab.addEventListener('keydown', e => {
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const next = tabs[(to + tabs.length) % tabs.length];
    next.focus({ preventScroll: true });
    show(next);
  });
});
// The answer stays up for a moment, then the next recording starts.
video.addEventListener('ended', () => {
  const ended = current;
  setTimeout(() => { if (!paused && video.ended && current === ended) show(tabs[(tabs.findIndex(t => t.dataset.demo === current) + 1) % tabs.length]); }, 2200);
});
video.addEventListener('play', () => { if (video.currentTime < 0.3) { cue = 0; panTo(1); } requestAnimationFrame(follow); sync(); });
video.addEventListener('pause', sync);
play.addEventListener('click', () => {
  paused = !video.paused;
  if (paused) video.pause();
  else video.play().catch(() => {});
});
new IntersectionObserver(([e]) => {
  if (!e.isIntersecting) video.pause();
  else if (!paused && !video.ended) video.play().catch(() => {});
}, { threshold: 0.15 }).observe(video);
sync();

// ── The request box
const typed = $('.typed span');
const wishes = $$('.wishes button');
let typing = 0, chosen = false;
const wish = button => {
  clearInterval(typing);
  wishes.forEach(b => b.setAttribute('aria-pressed', b === button));
  const words = button.dataset.wish;
  if (still.matches) return void (typed.textContent = words);
  let i = 0;
  typing = setInterval(() => {
    typed.textContent = words.slice(0, ++i);
    if (i < words.length) return;
    clearInterval(typing);
    if (!chosen) typing = setTimeout(() => wish(wishes[(wishes.indexOf(button) + 1) % wishes.length]), 2600);
  }, 32);
};
wishes.forEach(b => b.addEventListener('click', () => { chosen = true; clearTimeout(typing); wish(b); }));
new IntersectionObserver(([e], o) => { if (e.isIntersecting) { o.disconnect(); wish(wishes[0]); } }, { threshold: 0.4 }).observe($('.composer'));

// ── The walk: on a wide window the pictures share one board, and the step nearest the middle shows its own.
const walk = $('.walk');
const board = $('.board');
const steps = $$('.step');
const pictures = steps.map(s => $('picture', s));
const wide = matchMedia('(min-width: 961px)');
const lay = () => {
  walk.classList.toggle('live', wide.matches);
  pictures.forEach((p, i) => (wide.matches ? board : steps[i]).append(p));
};
const turn = i => [steps, pictures].forEach(list => list.forEach((el, k) => el.classList.toggle('on', k === i)));
wide.addEventListener('change', lay);
lay();
turn(0);
const middle = new IntersectionObserver(es => es.forEach(e => e.isIntersecting && turn(steps.indexOf(e.target))), { rootMargin: '-50% 0px -50% 0px' });
steps.forEach(s => middle.observe(s));
