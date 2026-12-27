// The home page's moving parts: the lamp's smoke, the demo tabs, the request box and the walk through the panel.
// Everything is readable without it.
const still = matchMedia('(prefers-reduced-motion: reduce)');
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

// ── Smoke: strands that follow a curve from the lamp's spout. One small shader, drawn only while it is on screen.
const FRAG = `precision highp float;uniform vec2 r;uniform float t;uniform vec2 p[4];
float h(vec2 q){return fract(sin(dot(q,vec2(127.1,311.7)))*43758.5453);}
float n(vec2 q){vec2 i=floor(q),f=fract(q);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}
float fb(vec2 q){float a=.5,s=0.;for(int i=0;i<4;i++){s+=a*n(q);q=mat2(1.6,1.2,-1.2,1.6)*q;a*=.5;}return s;}
vec2 bz(float s){float k=1.-s;return k*k*k*p[0]+3.*k*k*s*p[1]+3.*k*s*s*p[2]+s*s*s*p[3];}
void main(){vec2 u=vec2(gl_FragCoord.x,r.y-gl_FragCoord.y)/r.y;
vec2 w=vec2(fb(u*2.6+vec2(0,t*.12)),fb(u*2.6+vec2(7.3,-t*.1)))-.47;
float reach=clamp(distance(u,p[0])*1.5,0.,1.);u+=w*.3*reach;
float near=9.,sum=0.,s=0.;vec2 a=p[0];
for(int i=1;i<=30;i++){float e=float(i)/30.;vec2 b=bz(e),ab=b-a;float k=clamp(dot(u-a,ab)/dot(ab,ab),0.,1.);float m=(float(i)-1.+k)/30.;
float y=length(u-a-ab*k)/mix(.012,.19,pow(m,.8));near=min(near,y);float c=exp(-y*y*2.2)+1e-6;sum+=c;s+=c*m;a=b;}
s/=sum;float x=near;float body=exp(-x*x*2.2);
vec2 g=u*4.+w*2.6+vec2(t*.05,t*.2);float q=fb(g);float line=pow(1.-abs(2.*q-1.),2.4);
float fine=pow(1.-abs(2.*fb(g*2.1+vec2(11.,t*.12))-1.),3.);
float al=body*(.1+.5*line+.22*fine)*smoothstep(0.,.03,s)*(1.-smoothstep(.62,1.,s));
al+=exp(-x*x*9.)*.55*(1.-smoothstep(.0,.35,s));
vec3 c=mix(vec3(.74,.93,1.),vec3(.86,.66,1.),smoothstep(0.,.3,s));c=mix(c,vec3(1.,.62,.83),smoothstep(.3,.65,s+w.x*.5));c=mix(c,vec3(1.,.8,.42),smoothstep(.6,.95,s+w.y*.5));
al=clamp(al,0.,.92);gl_FragColor=vec4(c*al,al);}`;

function smoke(canvas, curve) {
  const gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: false, powerPreference: 'low-power' });
  if (!gl) return;
  const program = gl.createProgram();
  for (const [kind, source] of [[gl.VERTEX_SHADER, 'attribute vec2 a;void main(){gl_Position=vec4(a,0,1);}'], [gl.FRAGMENT_SHADER, FRAG]]) {
    const shader = gl.createShader(kind);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.bindAttribLocation(program, 0, 'a');
  gl.vertexAttribPointer(gl.getAttribLocation(program, 'a'), 2, gl.FLOAT, false, 0, 0);
  const at = name => gl.getUniformLocation(program, name);
  const [r, t, p] = [at('r'), at('t'), at('p')];

  let visible = false, frame = 0, last = 0;
  const place = () => {
    const box = canvas.getBoundingClientRect();
    // Soft by nature: half the pixels are enough, and a phone keeps its battery.
    const scale = Math.min(0.6, 900 / box.width);
    canvas.width = Math.round(box.width * scale);
    canvas.height = Math.round(box.height * scale);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(r, canvas.width, canvas.height);
    gl.uniform2fv(p, curve(box).flatMap(([x, y]) => [x / box.height, y / box.height]));
  };
  const draw = now => {
    gl.uniform1f(t, 20 + now / 1000);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  const loop = now => {
    frame = visible && !still.matches ? requestAnimationFrame(loop) : 0;
    if (now - last < 30) return;
    last = now;
    draw(now);
  };
  const again = () => { place(); draw(last); };
  new ResizeObserver(again).observe(canvas);
  addEventListener('load', again);
  new IntersectionObserver(([e]) => {
    visible = e.isIntersecting;
    if (visible && !frame) frame = requestAnimationFrame(loop);
  }).observe(canvas);
}

const spout = (lamp, box) => {
  const l = lamp.getBoundingClientRect();
  return [l.left - box.left + l.width * 0.938, l.top - box.top + l.height * 0.29];
};
$$('canvas.smoke').forEach(canvas => {
  const section = canvas.parentElement;
  const lamp = $('.lamp', section);
  smoke(canvas, box => {
    const [x, y] = spout(lamp, box);
    const W = box.width;
    if (section.classList.contains('close')) return [[x, y], [x + W * 0.1, y - 140], [x - W * 0.3, y - 120], [x - W * 0.16, -80]];
    if (W < 960) return [[x, y], [x + 70, y - 70], [x - W * 0.75, y - 40], [x - W * 0.25, y - 210]];
    return [[x, y], [x + W * 0.13, y - 190], [x - W * 0.34, y - 130], [x - W * 0.1, -90]];
  });
});

// ── Demos
const video = $('#demo video');
const tabs = $$('#demo [role=tab]');
const play = $('#demo .play');
const LABELS = {
  compare: video.getAttribute('aria-label'),
  form: 'WebGenie fills in a table booking: name, four guests, Friday, 19:00 and a note about a high chair. It does not press Request table',
  filter: 'WebGenie sets the Remote and Part-time filters on a list of design jobs and answers with the three that match',
};
let paused = still.matches;
const sync = () => {
  play.classList.toggle('is-paused', video.paused);
  play.setAttribute('aria-label', video.paused ? 'Play the demo' : 'Pause the demo');
};
const show = tab => {
  const { demo } = tab.dataset;
  tabs.forEach(b => { const on = b === tab; b.setAttribute('aria-selected', on); b.tabIndex = on ? 0 : -1; });
  $('#screen').setAttribute('aria-labelledby', tab.id);
  video.poster = `assets/demo-${demo}.jpg`;
  video.setAttribute('aria-label', LABELS[demo]);
  $$('source', video).forEach(s => (s.src = `assets/demo-${demo}.${s.type.split('/')[1]}`));
  video.load();
  if (!paused) video.play().catch(() => {});
};
tabs.forEach((tab, i) => {
  tab.addEventListener('click', () => show(tab));
  tab.addEventListener('keydown', e => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    const next = tabs[(i + step + tabs.length) % tabs.length];
    next.focus();
    show(next);
  });
});
// The answer stays up for a moment, then the next demo starts.
video.addEventListener('ended', () => setTimeout(() => { if (!paused && video.ended) show(tabs[(tabs.findIndex(t => t.ariaSelected === 'true') + 1) % tabs.length]); }, 1600));
['play', 'pause'].forEach(e => video.addEventListener(e, sync));
play.addEventListener('click', () => { paused = !video.paused; if (paused) video.pause(); else video.play().catch(() => {}); });
new IntersectionObserver(([e]) => { if (e.isIntersecting && !paused) video.play().catch(() => {}); else video.pause(); }, { threshold: 0.2 }).observe(video);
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
