// Live 3D preview of the backlit hand shot: a real 3D model you can turn, lit by the Blender render itself.
//
// Skin cannot be lit convincingly in real time (soft shadows, light inside the skin, the ring's shadow and glow on the finger), so the
// hand's light is not computed here. Cycles baked it onto the hand's whole surface once for every 2.5 degrees of turn (hand_bake_web.py, 144 angles):
// assets/light/l###.jpg (all angles, half size, held in one texture array and cross-faded while turning) and h###.jpg (full size,
// fetched for the angle the hand comes to rest on; it always rests on a baked angle). View 0 is the approved still.
// The ring is polished metal, which has to answer to the exact viewing direction, so it IS live: every frame it mirrors the studio
// (assets/env_ring.f16, a panorama of the scene's dome and backdrop) with the baked hand drawn into it, seen from the ring.
// The model and the panorama come from hand_export_web.py. The film curve is the render's.
//
// The arm must never be seen to end. Three things guarantee it:
//   1. the picture's bottom edge sits above the place where the model was cut (FRAME.bottom), whatever the window shape;
//   2. the exported arm carries on 40 cm below that cut, so tilting or zooming cannot bring an end into view;
//   3. tilt is limited and zoom only goes inward.
import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';

const Q=new URLSearchParams(location.search),qn=(k,d)=>Q.has(k)?parseFloat(Q.get(k)):d;       // ?name=value overrides, for checking
const stage=document.getElementById('stage'),canvas=document.getElementById('view'),bar=document.getElementById('bar'),
      hint=document.getElementById('hint'),replay=document.getElementById('replay'),err=document.getElementById('err');
const h2t=p=>new THREE.Vector3(p[0],p[2],-p[1]);       // Blender hand space (x right, y away, z up) -> three.js (x right, y up, z toward viewer)

// ---- the render's film curve: 1 - exp(-bright * x), then sRGB
THREE.ShaderChunk.tonemapping_pars_fragment=THREE.ShaderChunk.tonemapping_pars_fragment.replace(
  'vec3 CustomToneMapping( vec3 color ) { return color; }','vec3 CustomToneMapping( vec3 color ) { return vec3( 1.0 ) - exp( - toneMappingExposure * color ); }');

const renderer=new THREE.WebGLRenderer({canvas,antialias:true,powerPreference:'high-performance',preserveDrawingBuffer:Q.has('shot')});
renderer.setClearColor(0xffffff,1);renderer.outputColorSpace=THREE.SRGBColorSpace;renderer.toneMapping=THREE.CustomToneMapping;
const gl=renderer.getContext();
const scene=new THREE.Scene(),camera=new THREE.PerspectiveCamera(10,1,.2,3);
const pivot=new THREE.Group(),model=new THREE.Group();pivot.add(model);scene.add(pivot);

const P={detail:qn('detail',.6),envRing:qn('envring',1),cube:qn('cube',1024),bias:qn('bias',.25),tiltMax:THREE.MathUtils.degToRad(qn('tilt',18)),zoomMax:qn('zoom',2.6),dir:qn('dir',1),cubeEvery:qn('cubeevery',0)};
let S,FRAME,ringC,LIGHT,STEP=Math.PI/36,AV='1';      // AV: asset version, so a browser never mixes an old model with new light

// ---- skin: the baked light, nothing else. Two neighbouring angles cross-faded; the full-size bake of the resting angle fades in over them.
const HU={uLight:{value:null},uHi:{value:null},uAlbedo:{value:null},uA:{value:0},uB:{value:0},uMix:{value:0},uHiMix:{value:0},uDetail:{value:P.detail},uMax:{value:4},
          uClipR:{value:0},uCube:{value:0},uRingC:{value:new THREE.Vector3()},uAlbedoSize:{value:2048}};
const handMat=new THREE.ShaderMaterial({uniforms:HU,side:THREE.FrontSide,      // front faces only: the ring's mirror pass looks out from inside the finger and must see only skin that faces it
 
  vertexShader:`varying vec2 vUv;varying vec3 vM;
void main(){vUv=uv;vM=position;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}`,
  fragmentShader:`precision highp sampler2DArray;
uniform sampler2DArray uLight;uniform sampler2D uHi;uniform sampler2D uAlbedo;
uniform float uA,uB,uMix,uHiMix,uDetail,uMax,uClipR,uCube,uAlbedoSize;uniform vec3 uRingC;
varying vec2 vUv;varying vec3 vM;
vec3 dec(vec3 e){return uMax*e*e*e;}                         // stored as the cube root of radiance / uMax
void main(){
  float dC=distance(vM,uRingC);
  if(dC<uClipR)discard;                                      // the ring's own view of the hand starts outside the band (see mirror pass)
  vec3 L=mix(dec(texture(uLight,vec3(vUv,uA)).rgb),dec(texture(uLight,vec3(vUv,uB)).rgb),uMix);
  if(uDetail>0.0&&uHiMix<1.0){                               // the half-size light is magnified close up: put back the skin's finest detail from its colour map
    vec2 dx=dFdx(vUv*uAlbedoSize),dy=dFdy(vUv*uAlbedoSize);float lod=max(0.0,0.5*log2(max(dot(dx,dx),dot(dy,dy))));
    vec3 a0=textureLod(uAlbedo,vUv,lod).rgb,a1=textureLod(uAlbedo,vUv,max(lod,1.0)).rgb;
    L*=mix(vec3(1.0),clamp(a0/max(a1,vec3(0.02)),0.7,1.4),uDetail);
  }
  if(uHiMix>0.0)L=mix(L,dec(texture(uHi,vUv).rgb),uHiMix);
  gl_FragColor=vec4(L,uCube>0.5?dC:1.0);                     // mirror pass: alpha carries the distance from the ring's centre
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`});

// ---- ring: a mirror of gold. It looks up the live picture of its surroundings (a cube map drawn from the ring's centre each frame,
// with every pixel's distance from that centre). The reflected ray is walked outward in small steps until it passes behind something the
// cube map shows (a finger a few millimetres away, the palm): that is what the gold mirrors there. A ray that meets nothing mirrors the
// studio panorama directly. (An earlier, cheaper look-up guessed the hit from the stored distance alone; where a finger's outline cut
// across the reflection the guess flipped from pixel to pixel and drew vertical streaks on the band.)
const GU={uEnv:{value:null},uPano:{value:null},uGold:{value:new THREE.Color()},uC:{value:new THREE.Vector3()},uBias:{value:P.bias},uGain:{value:P.envRing},uThick:{value:qn('thick',.004)}};
const goldMat=new THREE.ShaderMaterial({uniforms:GU,
  vertexShader:`varying vec3 vN;varying vec3 vW;
void main(){vN=normalize(mat3(modelMatrix)*normal);vec4 w=modelMatrix*vec4(position,1.0);vW=w.xyz;gl_Position=projectionMatrix*viewMatrix*w;}`,
  fragmentShader:`uniform samplerCube uEnv;uniform sampler2D uPano;uniform vec3 uGold;uniform vec3 uC;uniform float uBias,uGain,uThick;
varying vec3 vN;varying vec3 vW;
vec3 pano(vec3 d){return texture2D(uPano,vec2(atan(d.z,d.x)*0.15915494+0.5,asin(clamp(d.y,-1.0,1.0))*0.31830989+0.5)).rgb;}
void main(){
  vec3 N=normalize(vN),V=normalize(cameraPosition-vW),R=reflect(-V,N),Qp=vW-uC;
  float s=exp2(uBias);vec3 gx=dFdx(R)*s,gy=dFdy(R)*s;      // filter width from the smooth reflected ray
  const int STEPS=30;float prevT=0.0,tEnd=0.25;bool hit=false;vec3 dh=R;
  for(int i=0;i<STEPS;i++){
    float u=float(i+1)/float(STEPS),tt=tEnd*u*u;vec3 Pm=Qp+tt*R;                    // steps of 0.3 mm beside the band, growing to 17 mm at the wrist
    float back=length(Pm)-textureLod(uEnv,Pm,0.0).a;
    if(back>0.0&&back<max(uThick,1.6*(tt-prevT))){                                  // just passed behind a surface: find where
      float a=prevT,b=tt;
      for(int j=0;j<5;j++){float m=0.5*(a+b);vec3 Q2=Qp+m*R;if(length(Q2)>textureLod(uEnv,Q2,0.0).a)b=m;else a=m;}
      dh=normalize(Qp+b*R);hit=true;break;
    }
    prevT=tt;
  }
  vec3 env;
  if(hit)env=textureGrad(uEnv,dh,gx,gy).rgb;
  else env=pano(R);                                                              // nothing of the hand in the way: the studio itself
  env*=uGain;
  float f=pow(1.0-clamp(dot(N,V),0.0,1.0),5.0);
  gl_FragColor=vec4((uGold+(vec3(1.0)-uGold)*f)*env,1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`});
let cubeRT,cubeCam,envTex,ringMeshes=[];

const bitmap=async url=>{const r=await fetch(url);if(!r.ok)throw new Error(url+' '+r.status);return createImageBitmap(await r.blob(),{colorSpaceConversion:'none',premultiplyAlpha:'none'})};
const prog=f=>{bar.style.width=(100*f).toFixed(1)+'%'};

async function load(){
  S=await (await fetch('assets/scene.json',{cache:'no-store'})).json();LIGHT=await (await fetch('assets/light/index.json',{cache:'no-store'})).json();AV=(S.version||'1')+'-'+LIGHT.done.length;ringC=h2t(S.ring_centre);
  // The light comes as 144 angles (2.5 degrees apart, so a slow turn does not step). All of them at half size are about 600 MB of
  // graphics memory, so phones, tablets and low-memory machines take every other angle (?angles=72 or 144 forces either).
  const NF=LIGHT.yaws,low=(navigator.deviceMemory&&navigator.deviceMemory<=4)||navigator.maxTouchPoints>1||/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)||gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS)<NF;
  const stride=Q.has('angles')?Math.max(1,Math.round(NF/qn('angles',NF))):(NF>72&&NF%2===0&&low?2:1);
  LIGHT.file=i=>i*stride;LIGHT.done=LIGHT.done.filter(i=>i%stride===0).map(i=>i/stride);LIGHT.yaws=NF/stride;
  const N=LIGHT.yaws;STEP=2*Math.PI/N;HU.uMax.value=LIGHT.max;
  if(!LIGHT.done.length)throw new Error('no baked light in assets/light');
  const gltfP=new Promise((res,rej)=>new GLTFLoader().load('assets/hand_ring.glb?v='+AV,res,e=>{if(e.total)prog(.5*e.loaded/e.total)},rej));
  const envP=fetch('assets/env_ring.f16?v='+AV).then(r=>r.arrayBuffer());
  const albP=bitmap('assets/skin_color.jpg?v='+AV);
  const [gltf,envBuf,alb]=await Promise.all([gltfP,envP,albP]);prog(.55);

  const meshes=[];gltf.scene.updateMatrixWorld(true);gltf.scene.traverse(o=>{if(o.isMesh)meshes.push(o)});
  let rMax=0;
  for(const o of meshes){
    o.geometry.applyMatrix4(o.matrixWorld);o.position.set(0,0,0);o.quaternion.identity();o.scale.set(1,1,1);
    if(o.name.startsWith('hand'))o.material=handMat;
    else{o.material=goldMat;ringMeshes.push(o);const p=o.geometry.attributes.position,v=new THREE.Vector3();for(let i=0;i<p.count;i+=3)rMax=Math.max(rMax,v.fromBufferAttribute(p,i).distanceTo(ringC))}
    model.add(o);
  }
  model.position.copy(ringC).negate();pivot.position.copy(ringC);       // everything turns about the ring
  renderer.toneMappingExposure=S.bright;HU.uRingC.value.copy(ringC);HU.clipR=qn('clip',.0123);      // the mirror pass leaves out anything nearer the ring's centre than the band's outer face (12.47 mm). Skin that touches the band from outside (the next finger) stays in, so the gold mirrors it right up to the contact
  GU.uGold.value.setRGB(S.gold[0],S.gold[1],S.gold[2],THREE.LinearSRGBColorSpace);

  const at=new THREE.Texture(alb);at.flipY=false;at.colorSpace=THREE.SRGBColorSpace;at.generateMipmaps=true;at.minFilter=THREE.LinearMipmapLinearFilter;at.needsUpdate=true;
  HU.uAlbedo.value=at;HU.uAlbedoSize.value=alb.width;

  // the studio the ring mirrors (dome + white backdrop as a mirror sees it), and the live cube picture taken from the ring's centre
  const [pw,ph]=S.pano;envTex=new THREE.DataTexture(new Uint16Array(envBuf),pw,ph,THREE.RGBAFormat,THREE.HalfFloatType);
  envTex.mapping=THREE.EquirectangularReflectionMapping;envTex.colorSpace=THREE.LinearSRGBColorSpace;envTex.minFilter=envTex.magFilter=THREE.LinearFilter;envTex.wrapS=THREE.RepeatWrapping;envTex.needsUpdate=true;GU.uPano.value=envTex;
  cubeRT=new THREE.WebGLCubeRenderTarget(P.cube,{type:THREE.HalfFloatType,format:THREE.RGBAFormat,generateMipmaps:true,minFilter:THREE.LinearMipmapLinearFilter,magFilter:THREE.LinearFilter});
  cubeCam=new THREE.CubeCamera(.002,10,cubeRT);scene.add(cubeCam);GU.uEnv.value=cubeRT.texture;

  // the baked light: every angle, half size, in one texture array (filled straight from the decoded pictures)
  const lf=i=>'assets/light/l'+String(LIGHT.file(i)).padStart(3,'0')+'.jpg?v='+AV;
  const first=await bitmap(lf(LIGHT.done[0])),W=first.width,H=first.height;
  const arr=new THREE.DataArrayTexture(null,W,H,N);arr.format=THREE.RGBAFormat;arr.type=THREE.UnsignedByteType;arr.minFilter=arr.magFilter=THREE.LinearFilter;
  arr.generateMipmaps=false;arr.source.dataReady=false;arr.needsUpdate=true;renderer.initTexture(arr);HU.uLight.value=arr;
  const wt=renderer.properties.get(arr).__webglTexture;
  const put=(layer,bmp)=>{gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D_ARRAY,wt);gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL,gl.NONE);gl.texSubImage3D(gl.TEXTURE_2D_ARRAY,0,0,0,layer,W,H,1,gl.RGBA,gl.UNSIGNED_BYTE,bmp)};
  const cd=(a,b)=>{const d=Math.abs(a-b)%N;return Math.min(d,N-d)};
  const near=set=>i=>set.reduce((m,j)=>cd(i,j)<cd(i,m)?j:m,set[0]);
  const nearest=near(LIGHT.done);      // while only some angles are baked, the others borrow the nearest
  // With more than 72 angles the even ones are loaded first and lent to their neighbours, so the hand appears after half the download;
  // the odd ones follow in the background and take their places as they arrive.
  const one=N>72?LIGHT.done.filter(i=>i%2===0):LIGHT.done,two=LIGHT.done.filter(i=>!one.includes(i)),near1=near(one);
  const users=new Map();for(let i=0;i<N;i++){const j=near1(i);(users.get(j)||users.set(j,[]).get(j)).push(i)}
  let got=0;const todo=[...users.keys()];
  await Promise.all(Array.from({length:6},async()=>{
    for(;;){const j=todo.shift();if(j===undefined)return;const bmp=j===LIGHT.done[0]?first:await bitmap(lf(j));
      for(const i of users.get(j))put(i,bmp);bmp.close();prog(.55+.45*(++got/users.size))}}));
  LIGHT.rest=(async()=>{const q=[...two];
    await Promise.all(Array.from({length:4},async()=>{
      for(;;){const j=q.shift();if(j===undefined)return;let bmp;try{bmp=await bitmap(lf(j))}catch(e){console.warn(e);continue}
        put(j,bmp);for(let i=0;i<N;i++)if(!LIGHT.done.includes(i)&&nearest(i)===j)put(i,bmp);bmp.close();renderer.resetState();touch()}}));
    LIGHT.complete=true})();
  renderer.resetState();LIGHT.nearest=nearest;

  // ---- the picture: bottom edge fixed above the model's cut, wide enough for the hand to turn in
  const c=S.camera,dRing=c.dist+S.ring_centre[1],fpx=c.lens/c.sensor,fullH=dRing/fpx/c.aspect;      // height seen at the ring in the approved still
  const bottom0=c.tz-fullH/2;FRAME={d:dRing,bottom:bottom0+.10*fullH,height:.90*fullH,width:.16};      // width: the hand sweeps 71 mm either side of the ring as it turns
  if(FRAME.bottom-S.arm_end_z<.02)throw new Error('picture edge too close to the end of the arm');
  window.__viewer={THREE,P,S,FRAME,LIGHT,HU,GU,scene,camera,renderer,pivot,cubeRT,redraw:()=>{dirty=true;draw()},set:(y,p,z)=>{cancelAnimationFrame(raf);yaw=y;pitch=p;zoom=z||1;frame();rest()},state:()=>({yaw,pitch,zoom,rise,hi:HU.uHiMix.value})};
  window.addEventListener('resize',fit);fit();await hiFor(0);bar.style.opacity=0;ready=true;intro();
}

// ---- the full-size light of the angle the hand rests on
const hiCache=new Map();let hiWant=-1,hiRaf=0;
async function hiFor(i){
  if(!LIGHT.done.includes(i))i=LIGHT.nearest(i);
  if(hiCache.has(i))return hiCache.get(i);
  const bmp=await bitmap('assets/light/h'+String(LIGHT.file(i)).padStart(3,'0')+'.jpg?v='+AV),t=new THREE.Texture(bmp);
  t.flipY=false;t.generateMipmaps=true;t.minFilter=THREE.LinearMipmapLinearFilter;t.magFilter=THREE.LinearFilter;t.anisotropy=8;t.needsUpdate=true;renderer.initTexture(t);bmp.close();
  hiCache.set(i,t);if(hiCache.size>4){const k=[...hiCache.keys()].find(k=>k!==i&&k!==hiWant);hiCache.get(k).dispose();hiCache.delete(k)}
  return t;
}
const layerOf=y=>{const N=LIGHT.yaws,f=((P.dir*y/STEP)%N+N)%N;return f};
function soften(){hiWant=-1;cancelAnimationFrame(hiRaf);HU.uHiMix.value=0}            // moving: back to the cross-faded set
function rest(){                                                                       // at rest on a baked angle: bring in its full-size light
  const f=layerOf(yaw),i=Math.round(f)%LIGHT.yaws;if(Math.abs(f-Math.round(f))>1e-3){soften();touch();return}
  if(hiWant===i){touch();return}
  soften();hiWant=i;touch();
  hiFor(i).then(t=>{if(hiWant!==i)return;HU.uHi.value=t;const t0=performance.now();
    (function fade(now){if(hiWant!==i)return;HU.uHiMix.value=Math.min(1,(now-t0)/160);touch();if(HU.uHiMix.value<1)hiRaf=requestAnimationFrame(fade)})(t0)});
}

// ---- view state
let ready=false,yaw=0,pitch=0,zoom=1,rise=1,visH=.18,raf=0,busy=false,touched=false,dirty=true;
function fit(){
  const W=stage.clientWidth,H=stage.clientHeight;renderer.setPixelRatio(Math.min(window.devicePixelRatio||1,2));renderer.setSize(W,H,false);camera.aspect=W/H;frame();
}
function frame(){
  if(!FRAME)return;
  const h1=Math.max(FRAME.height,FRAME.width/camera.aspect);visH=h1/zoom;
  // zooming closes in on the ring; the bottom edge only ever moves up from FRAME.bottom
  const t=(zoom-1)/(P.zoomMax-1),cy0=FRAME.bottom+h1/2,cy=Math.max(cy0+(ringC.y-cy0)*t,FRAME.bottom+visH/2);
  camera.fov=2*THREE.MathUtils.radToDeg(Math.atan(visH/2/FRAME.d));camera.position.set(ringC.x,cy,ringC.z+FRAME.d);
  camera.rotation.set(0,0,0);camera.updateProjectionMatrix();dirty=true;draw();
}
let nDraw=0;
function draw(){
  if(!ready||!dirty)return;dirty=false;
  pivot.rotation.set(pitch,yaw,0,'XYZ');pivot.position.set(ringC.x,ringC.y-rise*1.15*Math.max(FRAME.height,FRAME.width/camera.aspect),ringC.z);
  const f=layerOf(yaw),a=Math.floor(f)%LIGHT.yaws;HU.uA.value=a;HU.uB.value=(a+1)%LIGHT.yaws;HU.uMix.value=f-Math.floor(f);
  // mirror pass: what the ring sees from its centre (the studio panorama behind the baked hand, the hand cut away inside the band)
  cubeCam.position.copy(pivot.position);GU.uC.value.copy(pivot.position);
  // (the pass draws the hand six times, so while the hand is moving it is refreshed every other frame; at rest it is always fresh)
  if(HU.uHiMix.value>0||hiWant>=0||(nDraw++&1)===0||P.cubeEvery){
    for(const m of ringMeshes)m.visible=false;scene.background=envTex;HU.uClipR.value=HU.clipR;HU.uCube.value=1;
    cubeCam.update(renderer,scene);
    for(const m of ringMeshes)m.visible=true;scene.background=null;HU.uClipR.value=0;HU.uCube.value=0;
  }else requestAnimationFrame(touch);      // a skipped refresh is always made up on the next frame, so the mirror never stays behind
  renderer.setRenderTarget(null);renderer.render(scene,camera);
}
const touch=()=>{dirty=true;draw()};

// ---- intro: the hand rises in from below while turning into the hero view; one decelerating move, no bounce
const INTRO_MS=2600,INTRO_TURN=-1.9,reduce=window.matchMedia&&matchMedia('(prefers-reduced-motion: reduce)').matches;
const ease=t=>1-Math.pow(1-t,4);
function intro(){
  cancelAnimationFrame(raf);busy=true;vel=0;zoom=1;rise=1;frame();hint.classList.remove('on');replay.classList.remove('on');
  soften();
  if(reduce||Q.has('still')){rise=0;yaw=qn('yaw',0)*Math.PI/180;pitch=qn('pitch',0)*Math.PI/180;zoom=qn('z',1);frame();rest();done();return}
  const t0=performance.now();
  (function step(now){const t=Math.min(1,(now-t0)/INTRO_MS),e=ease(t);rise=1-e;yaw=INTRO_TURN*(1-e);pitch=0;touch();if(t<1)raf=requestAnimationFrame(step);else{yaw=0;rest();done()}})(t0);
}
function done(){busy=false;if(!touched)hint.classList.add('on');replay.classList.add('on')}

// ---- swivel: drag turns the hand under the pointer (left/right freely, up/down within a limit). On release it coasts to a stop on the
// nearest baked angle, where the full-size light takes over: one decelerating move, no bounce.
let vel=0,lastT=0;const ptr=new Map();let pinch0=0,zoom0=1;
const perPx=()=>Math.PI*2/(Math.max(stage.clientHeight*.95,320)*1.5);
function glide(target,tau){
  cancelAnimationFrame(raf);soften();let t1=performance.now();
  (function go(now){const dt=Math.min(50,now-t1);t1=now;yaw=target+(yaw-target)*Math.exp(-dt/tau);
    if(Math.abs(yaw-target)<1e-3){yaw=target;rest();return}touch();raf=requestAnimationFrame(go)})(t1);
}
const settle=v=>{const tau=260,end=yaw+THREE.MathUtils.clamp(v,-.008,.008)*tau;glide(Math.round(end/STEP)*STEP,Math.abs(v)>1e-4?tau:110)};
stage.addEventListener('pointerdown',e=>{
  if(busy||!ready||e.target===replay)return;
  stage.setPointerCapture(e.pointerId);ptr.set(e.pointerId,{x:e.clientX,y:e.clientY});cancelAnimationFrame(raf);vel=0;lastT=performance.now();stage.classList.add('drag');
  if(ptr.size===2){const [a,b]=[...ptr.values()];pinch0=Math.hypot(a.x-b.x,a.y-b.y);zoom0=zoom}
  if(!touched){touched=true;hint.classList.remove('on')}
});
stage.addEventListener('pointermove',e=>{
  const p=ptr.get(e.pointerId);if(!p)return;
  const dx=e.clientX-p.x,dy=e.clientY-p.y;p.x=e.clientX;p.y=e.clientY;
  if(ptr.size===2){const [a,b]=[...ptr.values()];zoom=THREE.MathUtils.clamp(zoom0*Math.hypot(a.x-b.x,a.y-b.y)/Math.max(pinch0,1),1,P.zoomMax);frame();return}
  const now=performance.now(),dt=Math.max(8,now-lastT),k=perPx()/Math.sqrt(zoom),d=dx*k;lastT=now;
  if(d!==0)soften();
  yaw+=d;vel=.6*vel+.4*d/dt;pitch=THREE.MathUtils.clamp(pitch+dy*k*.6,-P.tiltMax,P.tiltMax);touch();
});
function release(e){
  if(!ptr.delete(e.pointerId)||ptr.size)return;stage.classList.remove('drag');
  if(performance.now()-lastT>80||reduce)vel=0;
  if(reduce){yaw=Math.round(yaw/STEP)*STEP;rest()}else settle(vel);
}
stage.addEventListener('pointerup',release);stage.addEventListener('pointercancel',release);
stage.addEventListener('wheel',e=>{e.preventDefault();if(busy||!ready)return;zoom=THREE.MathUtils.clamp(zoom*Math.exp(-e.deltaY*.0015),1,P.zoomMax);frame()},{passive:false});
window.addEventListener('keydown',e=>{
  if(busy||!ready)return;const near=Math.round(yaw/STEP)*STEP,s=Math.PI/72,k15=Math.max(1,Math.round(Math.PI/12/STEP))*STEP;      // arrow keys: 15 degrees a press
  if(e.key==='ArrowRight')glide(near+k15,140);else if(e.key==='ArrowLeft')glide(near-k15,140);
  else if(e.key==='ArrowUp'){pitch=Math.max(-P.tiltMax,pitch-s);touch()}else if(e.key==='ArrowDown'){pitch=Math.min(P.tiltMax,pitch+s);touch()}else return;
  e.preventDefault();
});
replay.addEventListener('click',()=>{if(ready)intro()});
load().catch(e=>{err.textContent='Could not start the 3D preview: '+(e&&e.message||e);console.error(e)});
