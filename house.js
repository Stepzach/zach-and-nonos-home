(() => {
  'use strict';
  const el = id => document.getElementById(id);
  const clamp = (value,min,max) => Math.max(min,Math.min(max,value));
  const smooth = value => { const t=clamp(value,0,1); return t*t*(3-2*t); };
  const asset = path => window.HOME_ASSETS?.[path] || path;
  const rooms = window.HOME_COLLECTIONS;
  const scene=el('scene'), exterior=el('exterior'), plane=el('facade-plane');
  const inside=el('inside'), memories=el('memories'), controls=el('room-controls');
  const lightbox=el('lightbox'), fullPhoto=el('full-photo');
  const picker=el('room-picker'), toggle=el('room-toggle'), roomList=el('room-list');
  const locations=[el('room-name').textContent,...rooms.map(room=>room.title)];
  let displayedLocation=-2;
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const view=new window.PanoramaView(el('panorama'));
  // Match the camera to the wide-angle calibration of the room textures.
  const calibrated=(coordinate,curve)=>coordinate-curve*Math.sin(2*Math.PI*(coordinate-.5));
  const cameras=rooms.map(room=>({
    yaw:(calibrated(.5+window.HOUSE_HANGINGS[room.id].facing/360,.058)-.5)*360, pitch:-2
  }));
  let size, stride=1, position=0, selected=-1, loaded=-1, token=0, frames=[];
  let rendering=0, travelling=0, settleTimer=0, velocityFrame=0;
  let previousScroll=window.scrollY, movingDown=true, pointer=null, blockClickUntil=0;
  let currentPhoto=0, viewingRoom=0;
  let inHouse=false, changingRoom=false;

  function makeLayout(room) {
    const {facing,phase}=window.HOUSE_HANGINGS[room.id];
    const centre=calibrated(.5+facing/360,.058);
    const count=room.photos.length;
    const interval=2*Math.PI/count;

    return room.photos.map((photo,index)=>{
      const angle=index*interval;
      const wobble=index===0?0:.075*Math.sin(index*2.4+phase);
      const bearing=centre+(index+wobble)/count;
      let lane=[0,1,-1][index%3];
      if(index===count-1 && lane===0) lane=1;
      const elevation=lane*(16+2*Math.sin(3*angle+phase))+
        4*Math.sin(2*angle+phase)+1.6*Math.sin(index*1.7);
      const radius=1.10-.22*Math.cos(index*2.4+phase);
      const aspect=photo.width/photo.height;
      // Allow breathing room between neighbouring portraits and wide prints.
      const widthLimit=2*radius*Math.tan(Math.min(.44,interval*1.1)/2);
      const height=Math.min(.35+.023*Math.sin(index*1.3+phase),widthLimit/aspect);
      return {u:bearing,v:.5-elevation/180,radius,height,aspect,roll:4*Math.sin(index*2.1+phase-.65)};
    });
  }

  function makeFrame(photo,index,placement) {
    const button=document.createElement('button');
    button.type='button';
    button.className='memory';
    button.style.height=200/placement.aspect+'px';
    button.style.zIndex=String(Math.round(100/placement.radius));
    button.style.animationDuration=(5.8+(index%7)*.44)+'s';
    button.style.animationDelay=-(index*1.37)+'s';
    button.setAttribute('aria-label','Open photograph. '+photo.alt);
    button.tabIndex=-1;
    const image=document.createElement('img');
    image.src=asset(photo.thumb || photo.src);
    image.alt='';
    image.draggable=false;
    image.decoding='async';
    button.append(image);
    button.addEventListener('click',()=>{
      if(performance.now()>=blockClickUntil) openPhoto(index);
    });
    return {button,...placement};
  }

  function hangRoom(index) {
    const room=rooms[index];
    const layout=makeLayout(room);
    frames=room.photos.map((photo,i)=>makeFrame(photo,i,layout[i%layout.length]));
    memories.replaceChildren(...frames.map(frame=>frame.button));
    memories.setAttribute('aria-label',room.title+' photographs');
  }

  async function loadRoom(index) {
    const version=++token;
    selected=index;
    stopCoasting();
    pointer=null;
    inside.classList.remove('dragging');
    const room=rooms[index];
    const ok=await view.setSource(asset('art/pano-'+room.id+'.webp'));
    if(version!==token) return;
    if(!ok) {
      el('arrival').textContent='The room image could not load.';
      if(loaded>=0) selected=loaded;
      return false;
    }
    loaded=index;
    hangRoom(index);
    requestPaint();
    if(index<rooms.length-1) {
      // Let the browser decode the current room first, then warm the next one.
      const next=new Image();
      next.decoding='async';
      next.src=asset('art/pano-'+rooms[index+1].id+'.webp');
    }
    return true;
  }

  function projectFrames() {
    const centreX=size.width/2,centreY=size.height/2;
    for(const frame of frames) {
      const point=view.project(frame.u,frame.v);
      // A short camera offset gives nearer photographs a little more parallax.
      // Their surfaces face the visitor so the image stays true to its aspect.
      const depth=point.depth-.075/frame.radius;
      let visible=false;
      if(depth>.10) {
        const parallax=point.depth/depth;
        const x=centreX+(point.x-centreX)*parallax;
        const y=centreY+(point.y-centreY)*parallax;
        const height=point.scale*parallax*frame.height/frame.radius;
        const width=height*frame.aspect;
        const padding=8+.04*Math.max(width,height);
        visible=x+width/2+padding>0 && x-width/2-padding<size.width &&
          y+height/2+padding>0 && y-height/2-padding<size.height;
        if(visible) {
          frame.button.style.transform='translate3d('+x+'px,'+y+'px,0) '+
            'translate(-50%,-50%) rotate('+frame.roll+'deg) scale('+width/200+')';
        }
      }
      frame.button.style.visibility=visible?'visible':'hidden';
      frame.button.style.animationPlayState=visible?'running':'paused';
      frame.button.tabIndex=visible?0:-1;
    }
  }

  function measure() {
    const oldStride=stride;
    stride=document.querySelector('#walk i').getBoundingClientRect().height || window.innerHeight;
    const width=scene.clientWidth,height=scene.clientHeight;
    const artWidth=Math.max(width,height*1.5),artHeight=artWidth/1.5;
    const left=(width-artWidth)*(width<height?.42:.50);
    // Keep the doorway in shot even on a phone held in landscape.
    const top=Math.min((height-artHeight)*.18,height*.84-artHeight*.7509);
    size={width,height,artWidth,artHeight,doorX:left+artWidth*.4478,doorY:top+artHeight*.7509};
    Object.assign(plane.style,{left:left+'px',top:top+'px',width:artWidth+'px',height:artHeight+'px'});
    if(oldStride>1 && Math.abs(oldStride-stride)>2) {
      const stop=inHouse?1:clamp(window.scrollY/oldStride,0,1);
      window.scrollTo(0,stop*stride);
    }
    view.resize();
    requestPaint();
  }

  function paintExterior(progress) {
    const open=smooth((progress-.065)/.46);
    const approach=smooth((progress-.025)/.92);
    const maxZoom=Math.max(size.width/(size.artWidth*.0444),size.height/(size.artHeight*.1317))*1.18;
    const zoom=reduced.matches?1:Math.exp(Math.log(maxZoom)*approach);
    const centre=reduced.matches?0:smooth(progress/.69);
    const dx=(size.width/2-size.doorX)*centre;
    const dy=(size.height/2-size.doorY)*centre;
    plane.style.transform='translate3d('+dx+'px,'+dy+'px,0) scale('+zoom+')';
    plane.style.willChange=progress>.005&&progress<.98?'transform':'auto';
    const visible=1-smooth((progress-.035)/.22);
    el('door-target').inert=visible<.12;
    el('door-leaf').style.transform='rotateY('+(-100*open)+'deg)';
    el('door-leaf').style.filter='brightness('+(1-.32*open)+')';
    exterior.style.opacity=reduced.matches?1-smooth((progress-.15)/.66):1-smooth((progress-.82)/.15);
    exterior.querySelector('.sky-shade').style.opacity=visible;
  }

  function paint() {
    rendering=0;
    if(!size) return;
    // Scroll owns only the approach to the front door. Once the threshold is
    // crossed, the active room is independent of the document's scroll offset.
    position=inHouse?1:clamp(window.scrollY/stride,0,1);
    if(!inHouse && position>=.995) {
      inHouse=true;
      position=1;
      document.documentElement.classList.add('in-house');
      clearTimeout(settleTimer);
      closePicker(false);
    }
    if(selected<0) loadRoom(0);
    const wasOutside=!exterior.hidden;
    exterior.hidden=inHouse;
    exterior.inert=inHouse;
    if(!inHouse) paintExterior(position);
    else if(wasOutside) plane.style.willChange='auto';

    const loading=loaded!==selected && position>.65;
    const canExplore=inHouse && !loading && !changingRoom;
    inside.inert=!canExplore || !roomList.hidden;
    controls.inert=changingRoom;
    updateHeader();
    el('transition-shade').style.opacity=changingRoom || loading?'1':'0';
    if(loaded>=0 && position>.005) {
      const camera=cameras[loaded];
      const approach=reduced.matches?0:Math.min(0,position-1);
      const fov=size.width<size.height?99:83;
      view.setCamera(camera.yaw+approach*7,camera.pitch,fov+approach*4);
      projectFrames();
    }
  }

  function requestPaint() {
    if(!rendering) rendering=requestAnimationFrame(paint);
  }
  function stopTravel() {
    cancelAnimationFrame(travelling);
    travelling=0;
    clearTimeout(settleTimer);
  }
  function walkToDoorway(enter) {
    if(inHouse || changingRoom || lightbox.open) return;
    stopTravel();
    const from=window.scrollY, destination=enter?stride:0;
    if(reduced.matches || Math.abs(destination-from)<2) {
      window.scrollTo(0,destination);
      requestPaint();
      return;
    }
    const start=performance.now();
    const duration=enter?1320:700;
    function step(now) {
      const t=clamp((now-start)/duration,0,1);
      window.scrollTo(0,from+(destination-from)*smooth(t));
      if(t<1) travelling=requestAnimationFrame(step);
      else {travelling=0;requestPaint();}
    }
    travelling=requestAnimationFrame(step);
  }

  function currentLocation() {
    return inHouse && loaded>=0?loaded:-1;
  }

  function updateHeader() {
    const index=currentLocation();
    if(index===displayedLocation) return;
    displayedLocation=index;
    el('room-name').textContent=locations[index+1];
    for(const [offset,button] of Array.from(roomList.children).entries()) {
      button.setAttribute('aria-current',offset===index+1?'location':'false');
    }
    const previous=locations[(index+locations.length)%locations.length];
    const next=locations[(index+2)%locations.length];
    for(const [id,title] of [['back-room',previous],['next-room',next]]) {
      el(id).setAttribute('aria-label','Go to '+title);
      el(id).title=title;
    }
  }

  function closePicker(restoreFocus) {
    if(roomList.hidden) return;
    roomList.hidden=true;
    toggle.setAttribute('aria-expanded','false');
    document.documentElement.classList.remove('choosing-room');
    if(restoreFocus) toggle.focus({preventScroll:true});
    requestPaint();
  }

  function openPicker() {
    if(changingRoom || lightbox.open) return;
    stopTravel();
    stopCoasting();
    pointer=null;
    inside.classList.remove('dragging');
    roomList.hidden=false;
    toggle.setAttribute('aria-expanded','true');
    document.documentElement.classList.add('choosing-room');
    inside.inert=true;
    roomList.children[currentLocation()+1].focus({preventScroll:true});
  }

  async function changeRoom(index, viaMenu=false) {
    if(changingRoom || lightbox.open) return;
    const focusedControl=controls.contains(document.activeElement)?document.activeElement:null;
    const destination=index>=rooms.length?-1:index;
    const toEntrance=destination<0;
    closePicker(viaMenu);
    if(destination===currentLocation()) {
      if(toEntrance && position>0) walkToDoorway(false);
      return;
    }
    if(!inHouse && destination===0 && !viaMenu) {
      walkToDoorway(true);
      return;
    }
    stopTravel();
    stopCoasting();
    pointer=null;
    inside.classList.remove('dragging');
    changingRoom=true;
    inside.inert=true;
    controls.inert=true;
    requestPaint();
    if(!reduced.matches) await new Promise(resolve=>setTimeout(resolve,180));
    if(toEntrance) {
      inHouse=false;
      document.documentElement.classList.remove('in-house');
      window.scrollTo(0,0);
      previousScroll=0;
      movingDown=true;
      position=0;
      if(selected!==0) await loadRoom(0);
    } else if(loaded===destination || await loadRoom(destination)) {
      inHouse=true;
      position=1;
      document.documentElement.classList.add('in-house');
      window.scrollTo(0,stride);
    }
    changingRoom=false;
    paint();
    if(viaMenu) toggle.focus({preventScroll:true});
    else if(focusedControl) focusedControl.focus({preventScroll:true});
  }

  function goRelative(direction) {
    const next=(currentLocation()+1+direction+locations.length)%locations.length;
    changeRoom(next-1);
  }

  function onScroll() {
    clearTimeout(settleTimer);
    if(inHouse || changingRoom || lightbox.open || !roomList.hidden) return;
    const now=window.scrollY;
    if(now!==previousScroll) movingDown=now>previousScroll;
    previousScroll=now;
    requestPaint();
    if(travelling) return;
    settleTimer=setTimeout(()=>{
      if(inHouse || changingRoom || travelling || lightbox.open || !roomList.hidden) return;
      const progress=clamp(window.scrollY/stride,0,1);
      if(progress>.10 && progress<.995) walkToDoorway(movingDown);
    },310);
  }

  function stopCoasting() {
    cancelAnimationFrame(velocityFrame);
    velocityFrame=0;
  }
  function coast(speed) {
    if(reduced.matches || Math.abs(speed)<.025) return;
    const camera=cameras[loaded];
    let last=performance.now();
    function tick(now) {
      const dt=Math.min(40,now-last);
      last=now;
      speed*=Math.exp(-dt/115);
      camera.yaw+=speed*dt;
      requestPaint();
      if(Math.abs(speed)>.006) velocityFrame=requestAnimationFrame(tick);
      else velocityFrame=0;
    }
    velocityFrame=requestAnimationFrame(tick);
  }
  inside.addEventListener('pointerdown',event=>{
    if(inside.inert||lightbox.open||!event.isPrimary||event.button!==0) return;
    stopTravel();
    stopCoasting();
    pointer={id:event.pointerId,x:event.clientX,y:event.clientY,lastX:event.clientX,
      time:performance.now(),startYaw:cameras[loaded].yaw,startPitch:cameras[loaded].pitch,drag:false,speed:0};
  });
  window.addEventListener('pointermove',event=>{
    if(!pointer||event.pointerId!==pointer.id||inside.inert) return;
    const dx=event.clientX-pointer.x,dy=event.clientY-pointer.y;
    if(!pointer.drag) {
      if(Math.hypot(dx,dy)<6) return;
      pointer.drag=true;
      inside.setPointerCapture?.(event.pointerId);
      inside.classList.add('dragging');
    }
    const gain=clamp(115/Math.min(size.width,size.height),.105,.31);
    const now=performance.now();
    const camera=cameras[loaded];
    camera.yaw=pointer.startYaw-dx*gain;
    camera.pitch=clamp(pointer.startPitch+dy*gain,-42,42);
    const speed=-(event.clientX-pointer.lastX)*gain/Math.max(8,now-pointer.time);
    pointer.speed=.32*pointer.speed+.68*clamp(speed,-.46,.46);
    pointer.lastX=event.clientX;
    pointer.time=now;
    requestPaint();
  },{passive:true});
  function endDrag(event,cancelled) {
    if(!pointer||event.pointerId!==pointer.id) return;
    if(pointer.drag) {
      blockClickUntil=performance.now()+210;
      if(!cancelled && performance.now()-pointer.time<80) coast(pointer.speed);
    }
    pointer=null;
    inside.classList.remove('dragging');
  }
  window.addEventListener('pointerup',e=>endDrag(e,false));
  window.addEventListener('pointercancel',e=>endDrag(e,true));
  inside.addEventListener('wheel',event=>{
    if(inside.inert || event.ctrlKey) return;
    event.preventDefault();
    if(!event.deltaX || Math.abs(event.deltaX)<Math.abs(event.deltaY)*1.3) return;
    stopCoasting();
    const amount=event.deltaMode===1?16:event.deltaMode===2?size.width:1;
    cameras[loaded].yaw+=event.deltaX*amount*.12;
    requestPaint();
  },{passive:false});

  function displayPhoto(index) {
    const room=rooms[viewingRoom];
    currentPhoto=(index+room.photos.length)%room.photos.length;
    const photo=room.photos[currentPhoto];
    fullPhoto.alt=photo.alt;
    fullPhoto.src=asset(photo.src);
    el('photo-count').textContent='Photograph '+(currentPhoto+1)+' of '+room.photos.length;
  }
  function openPhoto(index) {
    if(inside.inert||loaded<0||lightbox.open) return;
    stopTravel();
    stopCoasting();
    viewingRoom=loaded;
    displayPhoto(index);
    lightbox.showModal();
    document.documentElement.classList.add('photo-open');
    el('close-photo').focus({preventScroll:true});
  }
  lightbox.addEventListener('close',()=>{
    document.documentElement.classList.remove('photo-open');
    requestPaint();
  });
  el('close-photo').addEventListener('click',()=>lightbox.close());
  el('photo-prev').addEventListener('click',()=>displayPhoto(currentPhoto-1));
  el('photo-next').addEventListener('click',()=>displayPhoto(currentPhoto+1));
  el('photo-stage').addEventListener('click',event=>{if(event.target===el('photo-stage')) lightbox.close();});
  let swipe=null;
  lightbox.addEventListener('touchstart',e=>{swipe=e.touches.length===1?[e.touches[0].clientX,e.touches[0].clientY]:null;},{passive:true});
  lightbox.addEventListener('touchend',e=>{
    if(!swipe || e.touches.length) return;
    const dx=e.changedTouches[0].clientX-swipe[0],dy=e.changedTouches[0].clientY-swipe[1];
    swipe=null;
    if(Math.abs(dx)>45 && Math.abs(dx)>1.4*Math.abs(dy)) displayPhoto(currentPhoto+(dx<0?1:-1));
  },{passive:true});
  lightbox.addEventListener('touchcancel',()=>{swipe=null;},{passive:true});

  locations.forEach((name,offset)=>{
    const option=document.createElement('button');
    option.type='button';
    option.textContent=name;
    option.addEventListener('click',()=>changeRoom(offset-1,true));
    roomList.append(option);
  });
  toggle.addEventListener('click',()=>roomList.hidden?openPicker():closePicker(true));
  document.addEventListener('pointerdown',event=>{
    if(!roomList.hidden && !picker.contains(event.target)) closePicker(false);
  },true);
  document.addEventListener('focusin',event=>{
    if(!roomList.hidden && !picker.contains(event.target)) closePicker(false);
  });
  el('door-target').addEventListener('click',()=>walkToDoorway(true));
  el('back-room').addEventListener('click',()=>goRelative(-1));
  el('next-room').addEventListener('click',()=>goRelative(1));
  window.addEventListener('keydown',event=>{
    if(event.ctrlKey||event.metaKey||event.altKey) return;
    if(lightbox.open) {
      if(event.key==='ArrowLeft'||event.key==='ArrowRight') {
        event.preventDefault();
        displayPhoto(currentPhoto+(event.key==='ArrowLeft'?-1:1));
      }
      return;
    }
    if(!roomList.hidden) {
      if(event.key==='Escape') {
        event.preventDefault();
        closePicker(true);
      } else if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)) {
        event.preventDefault();
        const options=Array.from(roomList.children);
        const active=options.indexOf(document.activeElement);
        let next=event.key==='Home'?0:options.length-1;
        if(event.key==='ArrowUp' || event.key==='ArrowDown')
          next=(active+(event.key==='ArrowUp'?-1:1)+options.length)%options.length;
        options[next].focus();
      }
      return;
    }
    if(event.key==='ArrowDown' || event.key==='ArrowUp') {
      event.preventDefault();
      if(event.repeat || changingRoom) return;
      goRelative(event.key==='ArrowDown'?1:-1);
    } else if(inHouse && ['PageDown','PageUp','Home','End'].includes(event.key)) {
      event.preventDefault();
    } else if(!inside.inert && ['ArrowLeft','ArrowRight'].includes(event.key)) {
      event.preventDefault();
      cameras[loaded].yaw+=event.key==='ArrowLeft'?-8:8;
      requestPaint();
    }
  });
  window.addEventListener('scroll',onScroll,{passive:true});
  window.addEventListener('wheel',stopTravel,{passive:true,capture:true});
  window.addEventListener('touchstart',stopTravel,{passive:true,capture:true});
  window.addEventListener('resize',measure);
  reduced.addEventListener?.('change',requestPaint);
  measure();
})();
