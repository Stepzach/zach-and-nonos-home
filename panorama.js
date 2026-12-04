(function () {
  'use strict';

  const TAU = Math.PI * 2;
  const DEG = Math.PI / 180;
  const limit = (number, min, max) => Math.max(min, Math.min(max, number));

  const vertexSource = `
    attribute vec2 position;
    varying vec2 screen;
    void main() {
      screen = position;
      gl_Position = vec4(position, 0.0, 1.0);
    }`;
  const fragmentSource = `
    precision highp float;
    varying vec2 screen;
    uniform sampler2D scene;
    uniform vec4 orientation;
    uniform vec2 aperture;
    void main() {
      vec3 ray = normalize(vec3(screen * aperture, 1.0));
      float rise = ray.y * orientation.w + ray.z * orientation.z;
      float forward = ray.z * orientation.w - ray.y * orientation.z;
      vec2 ground = vec2(
        ray.x * orientation.y + forward * orientation.x,
        forward * orientation.y - ray.x * orientation.x
      );
      float u = fract(0.5 + atan(ground.x, ground.y) / 6.28318530718);
      float v = 0.5 - asin(clamp(rise, -1.0, 1.0)) / 3.14159265359;
      gl_FragColor = texture2D(scene, vec2(u, v));
    }`;

  function makeProgram(gl) {
    const program = gl.createProgram();
    const shaders = [];
    try {
      for (const [kind, source] of [[gl.VERTEX_SHADER, vertexSource], [gl.FRAGMENT_SHADER, fragmentSource]]) {
        const shader = gl.createShader(kind);
        shaders.push(shader);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error('Panorama shader unavailable');
        gl.attachShader(program, shader);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Panorama program unavailable');
      return program;
    } catch (error) {
      gl.deleteProgram(program);
      throw error;
    } finally {
      shaders.forEach(shader => gl.deleteShader(shader));
    }
  }

  // The fallback maps small patches of the source image directly onto screen
  // triangles. It can paint local files without reading their pixels back.
  function paintTriangle(context, image, a, b, c) {
    const w = image.naturalWidth;
    const h = image.naturalHeight;
    const u0 = a.u * w;
    const u1 = b.u * w - Math.round(b.u - a.u) * w;
    const u2 = c.u * w - Math.round(c.u - a.u) * w;
    const v0 = a.v * h, v1 = b.v * h, v2 = c.v * h;
    const du1 = u1 - u0, du2 = u2 - u0, dv1 = v1 - v0, dv2 = v2 - v0;
    const det = du1 * dv2 - du2 * dv1;
    if (Math.abs(det) < 0.00001) return;
    const dx1 = b.x - a.x, dx2 = c.x - a.x, dy1 = b.y - a.y, dy2 = c.y - a.y;
    const m11 = (dx1 * dv2 - dx2 * dv1) / det;
    const m21 = (dx2 * du1 - dx1 * du2) / det;
    const m12 = (dy1 * dv2 - dy2 * dv1) / det;
    const m22 = (dy2 * du1 - dy1 * du2) / det;
    const centerX = (a.x + b.x + c.x) / 3, centerY = (a.y + b.y + c.y) / 3;
    context.save();
    context.beginPath();
    for (const [index, point] of [a, b, c].entries()) {
      const x = point.x - centerX, y = point.y - centerY;
      const overlap = .75 / Math.max(1, Math.hypot(x, y));
      context[index ? 'lineTo' : 'moveTo'](point.x + x * overlap, point.y + y * overlap);
    }
    context.closePath();
    context.clip();
    context.setTransform(m11, m12, m21, m22, a.x - m11 * u0 - m21 * v0, a.y - m12 * u0 - m22 * v0);
    // Source wraps horizontally when the camera crosses the panorama seam.
    context.drawImage(image, 0, 0);
    if (Math.min(u0, u1, u2) < 1) context.drawImage(image, -w, 0);
    if (Math.max(u0, u1, u2) > w - 1) context.drawImage(image, w, 0);
    context.restore();
  }

  class PanoramaView {
    constructor(container) {
      this.container = container;
      this.image = null;
      this.source = '';
      this.version = 0;
      this.yaw = 0;
      this.pitch = 0;
      this.verticalFov = 65;
      this.sinYaw = 0;
      this.cosYaw = 1;
      this.sinPitch = 0;
      this.cosPitch = 1;
      this.tanHalfFov = Math.tan(this.verticalFov * DEG / 2);
      this.width = 0;
      this.height = 0;
      this.canvas = this.createCanvas();
      this.onContextLost = event => {
        event.preventDefault();
        if (this.destroyed) return;
        this.useCanvasFallback();
        this.draw();
      };
      try {
        this.gl = this.canvas.getContext('webgl', {alpha:false, antialias:false, depth:false, stencil:false});
        if (!this.gl) throw new Error('WebGL unavailable');
        this.prepareWebGL();
        this.canvas.addEventListener('webglcontextlost', this.onContextLost);
      } catch {
        this.useCanvasFallback();
      }
      this.handleResize = () => this.resize();
      if ('ResizeObserver' in window) {
        this.resizeObserver = new ResizeObserver(this.handleResize);
        this.resizeObserver.observe(container);
      } else {
        window.addEventListener('resize', this.handleResize);
      }
      this.resize();
    }

    createCanvas() {
      const canvas = document.createElement('canvas');
      canvas.setAttribute('aria-hidden', 'true');
      canvas.style.cssText = 'display:block;width:100%;height:100%;pointer-events:none';
      this.container.appendChild(canvas);
      return canvas;
    }

    prepareWebGL() {
      const gl = this.gl;
      this.program = makeProgram(gl);
      this.buffer = gl.createBuffer();
      this.texture = gl.createTexture();
      gl.useProgram(this.program);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 3,-1, -1,3]), gl.STATIC_DRAW);
      const position = gl.getAttribLocation(this.program, 'position');
      gl.enableVertexAttribArray(position);
      gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.uniform1i(gl.getUniformLocation(this.program, 'scene'), 0);
      this.orientation = gl.getUniformLocation(this.program, 'orientation');
      this.aperture = gl.getUniformLocation(this.program, 'aperture');
    }

    discardWebGL() {
      if (!this.gl) return;
      this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
      if (this.texture) this.gl.deleteTexture(this.texture);
      if (this.buffer) this.gl.deleteBuffer(this.buffer);
      if (this.program) this.gl.deleteProgram(this.program);
      this.gl = null;
    }

    useCanvasFallback() {
      this.discardWebGL();
      this.canvas.remove();
      this.canvas = this.createCanvas();
      this.context = this.canvas.getContext('2d', {alpha:false});
      this.width = 0;
      this.resize();
    }

    get pointScale() { return this.height / (2 * this.tanHalfFov); }

    resize() {
      const width = this.container.clientWidth;
      const height = this.container.clientHeight;
      const pixelRatio = this.gl
        ? Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(3000000 / Math.max(1, width * height)))
        : Math.min(1, 1100 / Math.max(1, width), 850 / Math.max(1, height));
      const bufferWidth = Math.max(1, Math.round(width * pixelRatio));
      const bufferHeight = Math.max(1, Math.round(height * pixelRatio));
      if (this.width === width && this.height === height &&
          this.canvas.width === bufferWidth && this.canvas.height === bufferHeight) return;
      this.width = width;
      this.height = height;
      this.canvas.width = bufferWidth;
      this.canvas.height = bufferHeight;
      if (this.gl) this.gl.viewport(0, 0, bufferWidth, bufferHeight);
      this.draw();
    }

    async setSource(url) {
      if (this.destroyed) return false;
      if (url === this.requested && this.pending) return this.pending;
      // Invalidate an outstanding request even if switching back to the
      // source that is still on screen.
      const version = ++this.version;
      this.requested = url;
      if (url === this.source && this.image) {
        this.pending = null;
        return true;
      }
      const image = new Image();
      const pending = new Promise(resolve => {
        image.onload = () => {
          if (this.destroyed || this.version !== version) return resolve(false);
          if (this.gl) {
            try {
              const gl = this.gl;
              const max = gl.getParameter(gl.MAX_TEXTURE_SIZE);
              let pixels = image;
              if (Math.max(image.naturalWidth, image.naturalHeight) > max) {
                const copy = document.createElement('canvas');
                const ratio = max / Math.max(image.naturalWidth, image.naturalHeight);
                copy.width = Math.max(1, Math.round(image.naturalWidth * ratio));
                copy.height = Math.max(1, Math.round(image.naturalHeight * ratio));
                copy.getContext('2d').drawImage(image, 0, 0, copy.width, copy.height);
                pixels = copy;
              }
              gl.bindTexture(gl.TEXTURE_2D, this.texture);
              gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
              if (gl.getError() !== gl.NO_ERROR) throw new Error('Panorama texture unavailable');
            } catch {
              this.useCanvasFallback();
            }
          }
          this.image = image;
          this.source = url;
          this.draw();
          resolve(true);
        };
        image.onerror = () => resolve(false);
        image.src = url;
      });
      this.pending = pending;
      const success = await pending;
      if (this.version === version) this.pending = null;
      return success;
    }

    setCamera(yaw, pitch, verticalFov = this.verticalFov) {
      yaw = ((yaw % 360) + 360) % 360;
      pitch = limit(pitch, -85, 85);
      verticalFov = limit(verticalFov, 20, 105);
      if (yaw === this.yaw && pitch === this.pitch && verticalFov === this.verticalFov) return;
      this.yaw = yaw;
      this.pitch = pitch;
      this.verticalFov = verticalFov;
      this.sinYaw = Math.sin(yaw * DEG);
      this.cosYaw = Math.cos(yaw * DEG);
      this.sinPitch = Math.sin(pitch * DEG);
      this.cosPitch = Math.cos(pitch * DEG);
      this.tanHalfFov = Math.tan(verticalFov * DEG / 2);
      this.draw();
    }

    project(u, v) {
      const azimuth = (u - .5) * TAU - this.yaw * DEG;
      const elevation = (.5 - v) * Math.PI;
      const horizontal = Math.cos(elevation);
      const rise = Math.sin(elevation);
      const sideways = horizontal * Math.sin(azimuth);
      const forward = horizontal * Math.cos(azimuth);
      const depth = forward * this.cosPitch + rise * this.sinPitch;
      if (depth < .0001) return {x:0, y:0, scale:0, visible:false, depth};
      const scale = this.pointScale / depth;
      const x = this.width * .5 + scale * sideways;
      const y = this.height * .5 - scale * (rise * this.cosPitch - forward * this.sinPitch);
      const visible = x >= 0 && x <= this.width && y >= 0 && y <= this.height && this.height > 0;
      return {x, y, scale, visible, depth};
    }

    texturePoint(x, y, width, height) {
      const localX = (2 * x - width) * this.tanHalfFov / height;
      const localY = (height - 2 * y) * this.tanHalfFov / height;
      const rise = localY * this.cosPitch + this.sinPitch;
      const forward = this.cosPitch - localY * this.sinPitch;
      const angle = Math.atan2(localX, forward) + this.yaw * DEG;
      const u = .5 + angle / TAU;
      const v = .5 - Math.atan2(rise, Math.hypot(localX, forward)) / Math.PI;
      return {x, y, u:u - Math.floor(u), v};
    }

    draw() {
      if (!this.image || !this.width || !this.height || this.destroyed) return;
      if (this.gl) {
        const gl = this.gl;
        gl.uniform4f(this.orientation, this.sinYaw, this.cosYaw, this.sinPitch, this.cosPitch);
        gl.uniform2f(this.aperture, this.tanHalfFov * this.width / this.height, this.tanHalfFov);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        return;
      }
      if (!this.context) return;
      const width = this.canvas.width, height = this.canvas.height;
      const columns = Math.max(6, Math.ceil(width / 68)), rows = Math.max(5, Math.ceil(height / 68));
      let previous;
      for (let row = 0; row <= rows; row++) {
        const points = [];
        for (let col = 0; col <= columns; col++) {
          points.push(this.texturePoint(width * col / columns, height * row / rows, width, height));
          if (!row || !col) continue;
          paintTriangle(this.context, this.image, previous[col-1], previous[col], points[col]);
          paintTriangle(this.context, this.image, previous[col-1], points[col], points[col-1]);
        }
        previous = points;
      }
    }

    destroy() {
      this.destroyed = true;
      this.version++;
      this.resizeObserver?.disconnect();
      window.removeEventListener('resize', this.handleResize);
      this.discardWebGL();
      this.canvas.remove();
      this.image = null;
      this.source = '';
    }
  }

  window.PanoramaView = PanoramaView;
})();
