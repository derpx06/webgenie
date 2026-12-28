// The lamp's smoke: a small fluid simulation (WebGL 2). It pours from the spout, the pointer pushes it, a click bursts in it,
// and streak() sends some to a point, which is how it follows WebGenie's own clicks in the demo.
// Lengths are in canvas heights, y up. The smoke texture holds density, density × age and density × gold.
const VERT = `#version 300 es
in vec2 a;out vec2 u;void main(){u=a*.5+.5;gl_Position=vec4(a,0,1);}`;
const HEAD = `#version 300 es
precision highp float;in vec2 u;out vec4 o;uniform float ratio;uniform vec2 px;`;
const SHADERS = {
  splat: `uniform sampler2D x;uniform vec2 at;uniform vec3 add;uniform float size;
void main(){vec2 d=(u-at)*vec2(ratio,1);o=vec4(texture(x,u).xyz+add*exp(-dot(d,d)/(size*size)),1);}`,
  advect: `uniform sampler2D v,x;uniform float dt,fade,age;
void main(){vec3 c=texture(x,u-dt*texture(v,u).xy/vec2(ratio,1)).xyz*exp(-fade*dt);c.y+=c.x*dt*age;o=vec4(c,1);}`,
  curl: `uniform sampler2D v;
void main(){o=vec4(.5*(texture(v,u+vec2(px.x,0)).y-texture(v,u-vec2(px.x,0)).y-texture(v,u+vec2(0,px.y)).x+texture(v,u-vec2(0,px.y)).x),0,0,1);}`,
  force: `uniform sampler2D v,c,s;uniform float dt,t;
void main(){float w=texture(c,u).x;vec2 g=vec2(abs(texture(c,u+vec2(px.x,0)).x)-abs(texture(c,u-vec2(px.x,0)).x),abs(texture(c,u+vec2(0,px.y)).x)-abs(texture(c,u-vec2(0,px.y)).x));
g/=length(g)+1e-4;vec2 f=vec2(g.y,-g.x)*w*9.;float d=min(texture(s,u).x,1.5);
vec2 q=vec2(u.x*ratio,u.y);f+=d*vec2(-.13+.26*sin(q.y*11.-t*.9)*cos(q.x*7.+t*.5),.36+.1*sin(q.x*13.+t*.7));
o=vec4(texture(v,u).xy+f*dt,0,1);}`,
  divergence: `uniform sampler2D v;
void main(){o=vec4(.5*(texture(v,u+vec2(px.x,0)).x-texture(v,u-vec2(px.x,0)).x+texture(v,u+vec2(0,px.y)).y-texture(v,u-vec2(0,px.y)).y),0,0,1);}`,
  pressure: `uniform sampler2D p,d;
void main(){o=vec4(.25*(texture(p,u+vec2(px.x,0)).x+texture(p,u-vec2(px.x,0)).x+texture(p,u+vec2(0,px.y)).x+texture(p,u-vec2(0,px.y)).x-texture(d,u).x),0,0,1);}`,
  settle: `uniform sampler2D v,p;
void main(){o=vec4(texture(v,u).xy-.5*vec2(texture(p,u+vec2(px.x,0)).x-texture(p,u-vec2(px.x,0)).x,texture(p,u+vec2(0,px.y)).x-texture(p,u-vec2(0,px.y)).x),0,1);}`,
  // Lit from the upper left. Over the window's white pages the smoke turns violet and thin, so they stay readable.
  show: `uniform sampler2D s;uniform vec4 glass;
void main(){vec3 c=texture(s,u).xyz;float d=c.x,e=c.y/(d+1e-3),w=clamp(c.z/(d+1e-3),0.,1.);
float lit=clamp(.5+2.2*(texture(s,u+px*vec2(2,-2)).x-texture(s,u+px*vec2(-2,2)).x),0.,1.);
vec3 k=mix(vec3(.72,.93,1.),vec3(.8,.62,1.),smoothstep(0.,.55,e));k=mix(k,vec3(1.,.56,.82),smoothstep(.5,1.5,e));k=mix(k,vec3(1.,.74,.45),smoothstep(1.5,3.2,e));k=mix(k,vec3(1.,.8,.36),w);
k*=.72+.46*lit;float a=(1.-exp(-1.5*d))*.82;
vec2 i=smoothstep(glass.xy-.004,glass.xy+.004,u)*(1.-smoothstep(glass.zw-.004,glass.zw+.004,u));float in_=i.x*i.y;
k=mix(k,mix(vec3(.42,.16,.86),vec3(.86,.5,.1),w*.7)*(.8+.4*lit),in_);a*=mix(1.,.62,in_);o=vec4(min(k,1.)*a,a);}`,
};

export function createSmoke(canvas, { source, glass = () => null, still }) {
  const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, powerPreference: 'low-power' });
  const idle = { move() {}, puff() {}, streak() {}, rub() {} };
  if (!gl || !gl.getExtension('EXT_color_buffer_float')) return idle;

  const programs = {};
  for (const [name, body] of Object.entries(SHADERS)) {
    const program = gl.createProgram();
    for (const [kind, code] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, HEAD + body]]) {
      const shader = gl.createShader(kind);
      gl.shaderSource(shader, code);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.bindAttribLocation(program, 0, 'a');
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return idle;
    const at = {};
    for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) {
      const { name: uniform, type } = gl.getActiveUniform(program, i);
      at[uniform] = { place: gl.getUniformLocation(program, uniform), type };
    }
    programs[name] = { program, at };
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  const field = (w, h) => {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    const buffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, buffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    return { texture, buffer, w, h };
  };
  const pair = (w, h) => ({ now: field(w, h), next: field(w, h), swap() { [this.now, this.next] = [this.next, this.now]; } });
  const free = f => (f.now ? [f.now, f.next] : [f]).forEach(({ texture, buffer }) => { gl.deleteTexture(texture); gl.deleteFramebuffer(buffer); });

  let W = 1, H = 1, ratio = 1, sharp = 1;
  let speed, smoke, press, curl, div;
  const draw = (name, to, given) => {
    const { program, at } = programs[name];
    gl.useProgram(program);
    gl.bindFramebuffer(gl.FRAMEBUFFER, to?.buffer ?? null);
    gl.viewport(0, 0, to?.w ?? canvas.width, to?.h ?? canvas.height);
    let unit = 0;
    for (const [key, value] of Object.entries({ ratio, ...given })) {
      const slot = at[key];
      if (!slot) continue;
      if (slot.type === gl.SAMPLER_2D) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, value.texture);
        gl.uniform1i(slot.place, unit++);
      } else if (typeof value === 'number') gl.uniform1f(slot.place, value);
      else gl[`uniform${value.length}fv`](slot.place, value);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  const run = (name, target, given) => { draw(name, target.next, given); target.swap(); };

  const size = () => {
    const box = canvas.getBoundingClientRect();
    if (!box.width || (speed && Math.abs(box.width - W) < 2 && Math.abs(box.height - H) < H * 0.03)) return false;
    [W, H] = [box.width, box.height];
    ratio = W / H;
    const scale = Math.min(0.75, 1300 / Math.max(W, H)) * sharp;
    canvas.width = Math.round(W * scale);
    canvas.height = Math.round(H * scale);
    if (speed) [speed, smoke, press, curl, div].forEach(free);
    const cells = (across, most) => { const k = Math.min(1 / across, most / Math.max(W, H)); return [Math.round(W * k), Math.round(H * k)]; };
    speed = pair(...cells(7, 230));
    press = pair(speed.now.w, speed.now.h);
    curl = field(speed.now.w, speed.now.h);
    div = field(speed.now.w, speed.now.h);
    smoke = pair(...cells(2 / sharp, 760 * sharp));
    return true;
  };

  /** Smoke and speed at a point given in CSS pixels, y down. */
  const add = (x, y, radius, [dx, dy], amount = 0, gold = 0) => {
    const at = [x / W, 1 - y / H];
    if (dx || dy) run('splat', speed, { x: speed.now, at, size: Math.max(radius, 10) / H, add: [dx / H, -dy / H, 0] });
    if (amount) run('splat', smoke, { x: smoke.now, at, size: radius / H, add: [amount, 0, amount * gold] });
  };

  let clock = 0, heat = 0;
  const flights = [];
  const later = [];
  const pour = dt => {
    const [x, y] = source();
    const k = W < 700 ? 0.6 : 1;
    const force = 1 + heat * 1.6;
    // Three threads that wind around each other, so the smoke has strands from the start.
    for (let i = 0; i < 3; i++) {
      const phase = clock * (2.1 + i * 0.7) + i * 2.1;
      add(x + Math.sin(phase) * 4 * k, y - 3, (8.5 + heat * 6) * k, [(Math.sin(phase * 0.8) * 420 - 160) * dt * 8 * k, -1000 * force * k * dt * 2.4], (8 + heat * 9) * dt * (0.75 + 0.25 * Math.sin(phase * 1.7)), heat * 0.25);
    }
    heat *= Math.exp(-dt * 1.1);
  };
  const fly = dt => {
    for (const f of [...flights]) {
      const [sx, sy] = f.from;
      const [mx, my] = [(sx + f.x) / 2 + (sy - f.y) * 0.22, Math.min(sy, f.y) - 60];
      const from = f.k;
      f.k = Math.min(1, f.k + dt / 0.55);
      // Close enough together that the trail is one ribbon, however fast it flies.
      const parts = Math.max(1, Math.ceil(((f.k - from) * Math.hypot(f.x - sx, f.y - sy) * 1.6) / 12));
      for (let i = 1; i <= parts; i++) {
        const q = from + ((f.k - from) * i) / parts;
        const e = q * q * (3 - 2 * q);
        const [x, y] = [(1 - e) ** 2 * sx + 2 * e * (1 - e) * mx + e * e * f.x, (1 - e) ** 2 * sy + 2 * e * (1 - e) * my + e * e * f.y];
        // It thins out behind itself, and only a little of the air moves with it.
        add(x, y, 9 + 5 * e, [(x - f.px) * 1.5, (y - f.py) * 1.5], 0.2 + 0.14 * e, 0.2);
        [f.px, f.py] = [x, y];
      }
      if (f.k < 1) continue;
      flights.splice(flights.indexOf(f), 1);
      puff(f.x, f.y, 0.8);
    }
  };
  const puff = (x, y, power = 1) => {
    // Outward on every side: a ring, not a jet.
    for (let i = 0; i < 7; i++) {
      const angle = (i / 7) * Math.PI * 2;
      add(x + Math.cos(angle) * 15, y + Math.sin(angle) * 15, 15, [Math.cos(angle) * 330 * power, Math.sin(angle) * 330 * power], 0.34 * power, 0.8);
    }
  };

  const step = dt => {
    clock += dt;
    pour(dt);
    fly(dt);
    while (later.length) later.shift()();
    const grid = [1 / speed.now.w, 1 / speed.now.h];
    draw('curl', curl, { v: speed.now, px: grid });
    run('force', speed, { v: speed.now, c: curl, s: smoke.now, px: grid, dt, t: clock });
    draw('divergence', div, { v: speed.now, px: grid });
    for (let i = 0; i < 16; i++) run('pressure', press, { p: press.now, d: div, px: grid });
    run('settle', speed, { v: speed.now, p: press.now, px: grid });
    run('advect', speed, { v: speed.now, x: speed.now, dt, fade: 0.9, age: 0 });
    run('advect', smoke, { v: speed.now, x: smoke.now, dt, fade: 0.36, age: 1 });
  };
  const show = () => {
    const g = glass();
    draw('show', null, { s: smoke.now, px: [1 / smoke.now.w, 1 / smoke.now.h], glass: g ? [g.left / W, 1 - g.bottom / H, g.right / W, 1 - g.top / H] : [2, 2, 3, 3] });
  };

  let visible = false, frame = 0, last = 0, slow = 0;
  const loop = now => {
    frame = visible && !still.matches && !document.hidden ? requestAnimationFrame(loop) : 0;
    const gap = now - last;
    last = now;
    size();
    step(Math.min(1 / 30, Math.max(1 / 120, gap / 1000)));
    show();
    // A weak machine gets a softer picture first, and then a still one.
    slow = gap > 42 && gap < 1000 ? slow + 1 : Math.max(0, slow - 0.5);
    if (slow > 45) {
      slow = 0;
      if (sharp === 1) { sharp = 0.55; W = 0; } else { cancelAnimationFrame(frame); frame = 0; visible = null; }
    }
  };
  const wake = () => { if (visible && !frame && !still.matches) { last = performance.now(); frame = requestAnimationFrame(loop); } };
  const settle = () => { size(); for (let i = 0; i < 110; i++) step(1 / 30); show(); };
  const start = () => {
    if (still.matches) { settle(); new ResizeObserver(() => still.matches && size() && settle()).observe(canvas); }
    new IntersectionObserver(([e]) => { if (visible !== null) { visible = e.isIntersecting; wake(); } }).observe(canvas);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
    still.addEventListener('change', wake);
  };
  if (document.readyState === 'complete') start(); else addEventListener('load', start, { once: true });

  const live = action => (...given) => { if (frame) later.push(() => action(...given)); };
  return {
    move: live((x, y, dx, dy) => add(x, y, 34, [Math.max(-90, Math.min(90, dx)) * 7, Math.max(-90, Math.min(90, dy)) * 7], 0.05)),
    puff: live(puff),
    streak: live((x, y) => { const from = source(); flights.push({ x, y, from, k: 0, px: from[0], py: from[1] }); }),
    rub: live(power => { heat = Math.min(1.6, heat + power); }),
  };
}
