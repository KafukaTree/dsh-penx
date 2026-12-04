// Installed explicitly in a renderer, or in Chrome's isolated world after an action click.
(() => {
  'use strict'
  const textKeys = 'color fontFamily fontSize fontStyle fontWeight lineHeight letterSpacing textAlign textDecorationLine textTransform whiteSpace'.split(' ')
  const styleKeys = [...textKeys, ...('display visibility opacity position zIndex overflowX overflowY backgroundColor backgroundSize backgroundPosition backgroundRepeat objectFit '
    + 'borderTopColor borderRightColor borderBottomColor borderLeftColor borderTopWidth borderRightWidth borderBottomWidth borderLeftWidth '
    + 'borderTopStyle borderRightStyle borderBottomStyle borderLeftStyle borderTopLeftRadius borderTopRightRadius borderBottomRightRadius borderBottomLeftRadius '
    + 'paddingTop paddingRight paddingBottom paddingLeft boxShadow transform filter backdropFilter clipPath mixBlendMode').split(' ')]
  const assetOrigin = 'https://penx-assets.invalid/'
  const maxNodes = 10000
  const maxAssetBytes = 4 * 1024 * 1024
  const maxAssetCharacters = 16 * 1024 * 1024
  const maxAssets = 512
  const paintKeys = new Set(['color', 'backgroundColor', 'borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor'])
  const skipped = new Set(['script', 'style', 'link', 'template', 'noscript', 'meta', 'title', 'head', 'source', 'track', 'datalist'])
  const secretField = /pass(?:word|phrase|code|wd)|(?:api|private|secret)[\s_-]*key|(?:access|auth|refresh)[\s_-]*token|token|secret|credential|one[\s_-]*time|(?:^|[^a-z])(?:otp|pin|cvv|cvc|csc|ssn)(?:$|[^a-z])|verification[\s_-]*code|security[\s_-]*code|credit[\s_-]*card|card[\s_-]*(?:num|exp|code)|cc-|iban|routing[\s_-]*number|bank[\s_-]*account|social[\s_-]*security|密码|密钥|令牌|验证码|银行卡|身份证/iu
  const privateAutofill = /(?:^|\s)(?:username|name|email|tel(?:-[\w-]+)?|(?:given|additional|family)-name|street-address|address-[\w-]+|postal-code|bday(?:-[\w-]+)?)(?:$|\s)/iu
  const recognizedSecret = /-----BEGIN [\w ]*PRIVATE KEY-----|\bBearer\s+[\w.~+/=-]{8,}|\beyJ[\w-]{8,}\.eyJ[\w-]{4,}\.[\w-]+/u
  const supportedInputTypes = new Set('button checkbox color date datetime-local email month number password radio range reset search submit tel text time url week'.split(' '))
  const textInputTypes = new Set(['text', 'search', 'number', 'url'])
  const round = value => Math.round(value * 100) / 100

  function pageUrl() {
    const url = new URL(location.href)
    if (!['http:', 'https:'].includes(url.protocol)) return 'https://renderer.invalid/'
    url.username = url.password = url.search = url.hash = ''
    return url.href.length <= 8192 ? url.href : `${url.origin}/`
  }

  function sensitiveControl(element, css) {
    if (['password', 'hidden', 'file', 'email', 'tel'].includes(element.type) || css.webkitTextSecurity && css.webkitTextSecurity !== 'none') return true
    const autocomplete = element.getAttribute('autocomplete') || ''
    if (privateAutofill.test(autocomplete)) return true
    const hints = ['name', 'id', 'aria-label', 'placeholder', 'autocomplete'].map(name => element.getAttribute(name) || '')
    for (const label of element.labels || []) hints.push(label.innerText || '')
    for (const id of (element.getAttribute('aria-labelledby') || '').split(/\s+/u).slice(0, 8)) {
      if (id) hints.push(element.getRootNode().getElementById?.(id)?.innerText || '')
    }
    return hints.some(hint => secretField.test(hint))
  }

  function frameRect(bounds, dx, dy) {
    return { x: round(bounds.left + dx), y: round(bounds.top + dy), w: round(bounds.width), h: round(bounds.height) }
  }

  function intersection(a, b) {
    const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y)
    return { x, y, w: Math.min(a.x + a.w, b.x + b.w) - x, h: Math.min(a.y + a.h, b.y + b.h) - y }
  }

  function visible(rect, clip) {
    const overlap = intersection(rect, clip)
    return overlap.w > 0 && overlap.h > 0
  }

  // Check the exact text owner, then its shadow hosts and enclosing frames at
  // the same screen point. A descendant (including an overlay) can cover it.
  function hitOwner(element, x, y) {
    while (element) {
      const tree = element.getRootNode()
      if (tree.elementFromPoint?.(x, y) !== element) return false
      if (tree === document) return true
      if (tree.host) element = tree.host
      else {
        element = tree.defaultView.frameElement
        if (!element) return false
        const bounds = element.getBoundingClientRect()
        x += bounds.left + element.clientLeft
        y += bounds.top + element.clientTop
      }
    }
    return false
  }

  function pngPixels(source, width, height) {
    if (!width || !height) throw new Error('Pixels unavailable')
    const scale = Math.min(1, 2048 / Math.max(width, height))
    const surface = document.createElement('canvas')
    surface.width = Math.max(1, Math.round(width * scale))
    surface.height = Math.max(1, Math.round(height * scale))
    const context = surface.getContext('2d')
    context.drawImage(source, 0, 0, surface.width, surface.height)
    const uri = surface.toDataURL('image/png')
    if (!uri.startsWith('data:image/png;base64,')) throw new Error('Pixels unavailable')
    return uri.slice(22)
  }

  // Only decoded DOM pixels, local blob/data URLs, and already-cached same-origin
  // CSS resources are eligible. A cache miss is a placeholder, without a network retry.
  async function localBytes(raw, base, kind) {
    const url = new URL(raw, base)
    const options = { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(2500) }
    if (url.protocol === 'data:') {
      if (raw.length > maxAssetBytes * 2 || !(kind === 'image' ? /^data:image\//iu : /^data:(?:font\/|application\/(?:font-|x-font-|octet-stream))/iu).test(raw)) throw new Error('Unsupported data asset')
    } else if (url.protocol === 'blob:') {
      if (url.origin !== location.origin) throw new Error('External blob')
    } else {
      if (!['http:', 'https:'].includes(url.protocol) || url.origin !== location.origin || url.username || url.password) throw new Error('External resource')
      Object.assign(options, { mode: 'same-origin', cache: 'only-if-cached' })
    }
    const reply = await fetch(url, options)
    if (!reply.ok || Number(reply.headers.get('content-length')) > maxAssetBytes || !reply.body) throw new Error('Asset unavailable')
    const reader = reply.body.getReader(), chunks = []
    let length = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      length += value.length
      if (length > maxAssetBytes) { await reader.cancel(); throw new Error('Asset too large') }
      chunks.push(value)
    }
    return new Blob(chunks, { type: (reply.headers.get('content-type') || '').split(';')[0] })
  }

  async function bitmapPixels(blob) {
    // createImageBitmap decodes raster pixels without executing embedded page content.
    const image = await createImageBitmap(blob)
    try { return pngPixels(image, image.width, image.height) }
    finally { image.close() }
  }

  // Build fresh vector markup from geometry and resolved paint. Arbitrary SVG
  // markup can contain scripts, external resources and nonvisual metadata.
  function simpleSvg(element, rect, warnings, normalizePaint) {
    const ns = 'http://www.w3.org/2000/svg'
    const output = document.implementation.createDocument(ns, 'svg')
    const root = output.documentElement
    root.setAttribute('width', String(rect.w)); root.setAttribute('height', String(rect.h))
    const numeric = /^[\d\s.,+eE%-]+$/u
    const viewport = element.getAttribute('viewBox')
    if (viewport && numeric.test(viewport)) root.setAttribute('viewBox', viewport)
    const geometry = {
      path: ['d'], rect: ['x', 'y', 'width', 'height', 'rx', 'ry'], circle: ['cx', 'cy', 'r'],
      ellipse: ['cx', 'cy', 'rx', 'ry'], line: ['x1', 'y1', 'x2', 'y2'], polygon: ['points'], polyline: ['points'], g: [],
    }
    const gradientGeometry = { linearGradient: ['x1', 'y1', 'x2', 'y2'], radialGradient: ['cx', 'cy', 'r', 'fx', 'fy'] }
    const length = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?:%|px)?$/u
    const solidPaint = /^(?:none|transparent|currentColor|#[0-9a-f]{3,8}|rgba?\([\d\s.,%/+-]+\))$/iu
    const gradients = new Map()
    const defs = output.createElementNS(ns, 'defs')
    let count = 0, chars = 0, shapes = 0, incomplete = false

    function localPaintServer(value, source) {
      const url = /^url\((?:"([^"\\]+)"|'([^'\\]+)'|([^\s()"'\\]+))\)$/u.exec(value)
      if (!url) return
      const name = url[1] ?? url[2] ?? url[3]
      try {
        const documentURL = new URL(source.ownerDocument.URL)
        const reference = new URL(name, documentURL)
        const id = decodeURIComponent(reference.hash.slice(1))
        documentURL.hash = reference.hash = ''
        if (id && reference.href === documentURL.href) return source.getRootNode().getElementById(id)
      } catch { /* Malformed references cannot be represented safely. */ }
    }

    function gradientPaint(source) {
      if (source?.namespaceURI !== ns || !Object.hasOwn(gradientGeometry, source.localName)) return
      if (gradients.has(source)) return gradients.get(source)
      // Linked gradients need inherited geometry and stops. Omit them until those can be reconstructed faithfully.
      if (source.hasAttribute('href') || source.hasAttributeNS('http://www.w3.org/1999/xlink', 'href')) return
      const units = source.getAttribute('gradientUnits'), spread = source.getAttribute('spreadMethod'), fr = source.getAttribute('fr')?.trim()
      const view = source.ownerDocument.defaultView
      if ((units !== null && !['objectBoundingBox', 'userSpaceOnUse'].includes(units)) || (spread !== null && spread !== 'pad') ||
          (fr !== undefined && (!length.test(fr) || parseFloat(fr) !== 0)) || view.getComputedStyle(source).colorInterpolation.toLowerCase() === 'linearrgb') return
      const gradient = output.createElementNS(ns, source.localName)
      if (++count > 400 || chars > 100000) return
      if (units) gradient.setAttribute('gradientUnits', units)
      for (const key of gradientGeometry[source.localName]) {
        const value = source.getAttribute(key)?.trim()
        if (value === undefined) continue
        if (value.length > 64 || !length.test(value)) return
        gradient.setAttribute(key, value)
        chars += value.length
      }
      const authoredTransform = source.getAttribute('gradientTransform')
      if (authoredTransform !== null) {
        if (authoredTransform.length > 1024) return
        const transform = authoredTransform.trim().replace(/\s+/gu, ' ')
        if (!/^(?:(?:matrix|translate|scale|rotate|skewX|skewY)\([\d .,+eE-]+\)[ ,]*)+$/u.test(transform)) return
        gradient.setAttribute('gradientTransform', transform)
        chars += transform.length
      }
      for (const stop of source.children) {
        if (++count > 400 || chars > 100000) return
        if (stop.namespaceURI !== ns || stop.localName !== 'stop') {
          if (stop.namespaceURI === ns && ['title', 'desc', 'metadata'].includes(stop.localName)) continue
          return
        }
        if (stop.children.length) return
        const style = view.getComputedStyle(stop)
        const color = normalizePaint(style.stopColor), opacity = style.stopOpacity
        const offset = stop.offset.baseVal
        if (!solidPaint.test(color) || !/^\d+(?:\.\d+)?$/u.test(opacity) || !Number.isFinite(offset)) return
        const node = output.createElementNS(ns, 'stop')
        node.setAttribute('offset', String(Math.max(0, Math.min(1, offset))))
        node.setAttribute('stop-color', color)
        node.setAttribute('stop-opacity', opacity)
        gradient.appendChild(node)
        chars += color.length + opacity.length
      }
      if (!gradient.firstChild) return
      const id = `gradient-${gradients.size + 1}`
      gradient.setAttribute('id', id)
      defs.appendChild(gradient)
      if (!defs.parentNode) root.prepend(defs)
      const paint = `url(#${id})`
      gradients.set(source, paint)
      return paint
    }

    function append(source, parent, depth, symbol) {
      if (++count > 400 || depth > 24 || chars > 100000) { incomplete = true; return }
      const tag = source.localName
      const use = tag === 'use', group = tag === 'g' || source === symbol
      if (source.namespaceURI !== ns || (!use && !group && !Object.hasOwn(geometry, tag))) {
        if (!['title', 'desc', 'metadata', 'defs'].includes(tag)) incomplete = true
        return
      }
      const view = source.ownerDocument.defaultView
      const style = view.getComputedStyle(source)
      if (style.display === 'none' || style.visibility !== 'visible' || style.opacity === '0') return
      const shape = output.createElementNS(ns, use ? 'svg' : group ? 'g' : tag)
      let target
      if (use) {
        const href = source.getAttribute('href') ?? source.getAttributeNS('http://www.w3.org/1999/xlink', 'href')
        target = href?.startsWith('#') && source.getRootNode().getElementById(href.slice(1))
        if (target?.localName !== 'symbol' || target.namespaceURI !== ns) { incomplete = true; return }
        const box = target.getAttribute('viewBox'), aspect = target.getAttribute('preserveAspectRatio')
        if (box && numeric.test(box)) shape.setAttribute('viewBox', box)
        if (aspect && /^(?:none|x(?:Min|Mid|Max)Y(?:Min|Mid|Max)(?:\s+(?:meet|slice))?)$/u.test(aspect)) shape.setAttribute('preserveAspectRatio', aspect)
        for (const key of ['x', 'y', 'width', 'height']) {
          const computed = style.getPropertyValue(key)
          const length = computed === 'auto' ? source.getAttribute(key) : computed
          if (!length || length === 'auto') continue
          if (!/^[+-]?[\d.]+(?:px|%)?$/u.test(length)) { incomplete = true; return }
          shape.setAttribute(key, length)
        }
      }
      for (const key of geometry[tag] || []) {
        const value = source.getAttribute(key)
        if (!value) continue
        const allowed = key === 'd' ? /^[\dMmZzLlHhVvCcSsQqTtAaEe\s,.+-]+$/u : numeric
        if (value.length > 64000 || !allowed.test(value)) { incomplete = true; return }
        shape.setAttribute(key, value); chars += value.length
      }
      // Symbol descendants inherit paint at the use site, not from the hidden sprite.
      const definitionParent = symbol && view.getComputedStyle(source.parentElement)
      function presentation(key) {
        const value = style.getPropertyValue(key)
        if (!definitionParent || key === 'opacity') return value
        const declared = source.style.getPropertyValue(key) || source.getAttribute(key)
        if (!declared && value === definitionParent.getPropertyValue(key)) return ''
        if (declared?.trim().toLowerCase() === 'currentcolor' && value === style.color) return 'currentColor'
        return value
      }
      for (const key of use || symbol ? ['color', 'fill', 'stroke'] : ['fill', 'stroke']) {
        const paint = normalizePaint(presentation(key))
        if (!paint) continue
        const safe = solidPaint.test(paint) ? paint : key !== 'color' && gradientPaint(localPaintServer(paint, source))
        if (!safe) { incomplete = true; return }
        shape.setAttribute(key, safe)
      }
      for (const key of ['opacity', 'stroke-width', 'stroke-opacity', 'fill-opacity', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-linejoin', 'stroke-linecap', 'fill-rule']) {
        const value = presentation(key)
        if (/^(?:[\d\s,.+eE%-]+(?:px)?|none|miter|bevel|round|butt|square|nonzero|evenodd)$/u.test(value)) shape.setAttribute(key, value)
      }
      const transform = style.transform
      if (transform && transform !== 'none') {
        if (!/^matrix\([\d\s,.+eE-]+\)$/u.test(transform)) { incomplete = true; return }
        shape.setAttribute('transform', transform)
      }
      if ([style.maskImage, style.clipPath, style.filter].some(value => value && value !== 'none')) incomplete = true
      parent.appendChild(shape)
      if (use) append(target, shape, depth + 1, target)
      else if (group) for (const child of source.children) { if (count > 400) break; append(child, shape, depth + 1, symbol) }
      else shapes++
    }
    for (const child of element.children) { if (count > 400) break; append(child, root, 1) }
    if (incomplete || !shapes) warnings.add('Some inline SVG features were unsupported. Only simple geometry and paint were retained.')
    return shapes ? new XMLSerializer().serializeToString(root) : null
  }

  function selectionBounds(target, viewport) {
    const css = getComputedStyle(target)
    if (css.display === 'none' || css.visibility !== 'visible' || css.opacity === '0' || css.contentVisibility === 'hidden' || target.hidden) {
      throw new Error('The selected element is hidden.')
    }
    const rect = frameRect(target.getBoundingClientRect(), 0, 0)
    let bounds = intersection(viewport, rect)
    for (let parent = target.parentElement || target.getRootNode().host; parent; parent = parent.parentElement || parent.getRootNode().host) {
      const css = getComputedStyle(parent)
      if (css.display === 'none' || css.opacity === '0' || css.contentVisibility === 'hidden' || parent.hidden) {
        throw new Error('The selected element is hidden.')
      }
      if ((parent.isContentEditable || parent.getAttribute('role') === 'textbox' || css.webkitTextSecurity && css.webkitTextSecurity !== 'none') && sensitiveControl(parent, css)) {
        throw new Error('The selected element is inside a sensitive field.')
      }
      if (parent === document.body || parent === document.documentElement || css.display === 'contents') continue
      const clipped = intersection(bounds, frameRect(parent.getBoundingClientRect(), 0, 0))
      if (css.overflowX !== 'visible') bounds = { ...bounds, x: clipped.x, w: clipped.w }
      if (css.overflowY !== 'visible') bounds = { ...bounds, y: clipped.y, h: clipped.h }
    }
    if (bounds.w <= 0 || bounds.h <= 0) throw new Error('The selected element has no visible bounds.')
    return { bounds, clipped: round(bounds.w) < rect.w || round(bounds.h) < rect.h }
  }

  function inspectSelection(selector, { scroll = false } = {}) {
    let matches
    try { matches = document.querySelectorAll(selector) }
    catch { return { error: 'invalid' } }
    if (!matches.length) return { error: 'missing' }
    if (matches.length !== 1) return { error: 'ambiguous' }
    const root = matches[0]
    if (!root.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || !root.getBoundingClientRect().width || !root.getBoundingClientRect().height) {
      return { error: 'hidden' }
    }
    if (scroll) root.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' })
    try {
      const { bounds, clipped } = selectionBounds(root, { x: 0, y: 0, w: innerWidth, h: innerHeight })
      // Sample the selected surface after scrolling. A separate modal can cover a box that still has layout bounds.
      if (!scroll && getComputedStyle(root).pointerEvents !== 'none') {
        const fractions = [0.15, 0.5, 0.85]
        const exposed = fractions.some(y => fractions.some(x => root.contains(document.elementFromPoint(bounds.x + x * bounds.w, bounds.y + y * bounds.h))))
        if (!exposed) return { error: 'covered' }
      }
      return { root, bounds: { x: bounds.x, y: bounds.y, width: bounds.w, height: bounds.h }, clipped }
    } catch (error) {
      return { error: error.message.includes('sensitive field') ? 'sensitive' : 'hidden' }
    }
  }

  // Gate evidence is limited to the current screen. Keep it out of the editable snapshot.
  function inspectPage() {
    const headings = [], foregroundText = []
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
    let password = false
    for (let node, visited = 0; visited < 4000 && (node = walker.nextNode()); visited++) {
      if (foregroundText.length >= 26 && headings.length >= 16 && password) break
      const isPassword = node.nodeType === 1 && node.localName === 'input' && node.type === 'password'
      if (node.nodeType !== 3 && !isPassword) continue
      const owner = isPassword ? node : node.parentElement
      if (!owner || skipped.has(owner.localName) || !owner.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
      const value = isPassword ? '' : node.nodeValue.trim().slice(0, 256)
      if (!isPassword && (!value || recognizedSecret.test(value))) continue
      const range = document.createRange()
      range.selectNodeContents(node)
      const bounds = isPassword ? owner.getBoundingClientRect() : range.getBoundingClientRect()
      const x = bounds.left + bounds.width / 2, y = bounds.top + bounds.height / 2
      if (!bounds.width || !bounds.height || !hitOwner(owner, x, y)) continue
      if (isPassword) password = true
      else {
        if (foregroundText.length < 26) foregroundText.push(value)
        if (headings.length < 16 && owner.closest('h1, h2')) headings.push(value)
      }
    }
    return { url: pageUrl(), title: document.title.slice(0, 256), headings, password, foregroundText }
  }

  async function captureSelection(selector, { scroll = true } = {}) {
    const initialPage = inspectPage()
    if (scroll) {
      const initial = inspectSelection(selector, { scroll })
      if (initial.error) return { page: initialPage, error: initial.error }
      // Let lazy content and scroll handlers update once, without sweeping the page.
      await new Promise(resolve => setTimeout(resolve, 120))
    }
    const selection = inspectSelection(selector)
    if (selection.error) return { page: initialPage, error: selection.error }
    const { root, bounds, clipped } = selection
    const envelope = await capture({ root })
    if (clipped) envelope.warnings.push('The selected element extends beyond the visible capture bounds.')
    return { page: initialPage, envelope, region: { bounds, viewport: { width: innerWidth, height: innerHeight } } }
  }

  function capture({ root: target = null, fullPage = false, signal } = {}) {
    signal?.throwIfAborted()
    if (!document.body) throw new Error('Load the capture script in a rendered document.')
    if (target && (fullPage || target.nodeType !== 1 || target.ownerDocument !== document || !target.isConnected)) throw new Error('Choose a connected element in the current document.')
    const viewport = { x: 0, y: 0, w: innerWidth, h: innerHeight }
    let captureBounds = viewport
    const url = pageUrl(), title = document.title.slice(0, 256)
    const warnings = new Set(), images = [], fonts = [], fontFaces = []
    const normalizedPaints = new Map()
    let paintContext
    if (fullPage) {
      const height = Math.max(innerHeight, document.documentElement.scrollHeight)
      captureBounds = { ...viewport, h: Math.min(height, 30000) }
      if (height > captureBounds.h) warnings.add('The full page exceeded the capture height limit and was clipped.')
    }
    if (target) captureBounds = selectionBounds(target, viewport).bounds
    const usedFamilies = new Set(), loadedFamilies = new Set(), documents = new Set([document]), pixelSources = new Map(), tasks = new Map()
    const textSamples = [], pointerTransparentBounds = []
    let hitBudget = 60000
    let nodes = 1, visits = 0, textCharacters = 0, assetCharacters = 0, truncated = false
    const root = { tag: 'body', rect: { ...captureBounds }, style: { overflowX: 'hidden', overflowY: 'hidden', position: 'relative' }, children: [] }
    const scroll = { x: round(scrollX), y: round(scrollY) }
    if (scroll.x || scroll.y) root.scroll = scroll
    const bodyColor = normalizePaint(getComputedStyle(document.body).backgroundColor)
    const htmlColor = normalizePaint(getComputedStyle(document.documentElement).backgroundColor)
    const pageBackground = [bodyColor, htmlColor].find(color => color && !['transparent', 'rgba(0, 0, 0, 0)', '#00000000'].includes(color)) || (matchMedia('(prefers-color-scheme: dark)').matches && getComputedStyle(document.documentElement).colorScheme.includes('dark') ? '#1c1c1c' : '#ffffff')

    function canAdd(depth) {
      if (nodes < maxNodes && depth < 120 && visits < 60000) return true
      truncated = true
      warnings.add('The DOM size or depth limit was reached. Some layers were omitted.')
      return false
    }

    function boundedText(value) {
      const remaining = Math.max(0, 2_000_000 - textCharacters)
      const bounded = value.slice(0, Math.min(16384, remaining))
      textCharacters += bounded.length
      if (bounded.length !== value.length) warnings.add('Long text was truncated.')
      return bounded
    }

    function addAsset(kind, base64, format) {
      if (!base64 || base64.length * 0.75 > maxAssetBytes || assetCharacters + base64.length > maxAssetCharacters || images.length + fonts.length >= maxAssets) throw new Error('Asset limit reached')
      const list = kind === 'image' ? images : fonts
      const name = `${kind}-${list.length + 1}`
      const url = `${assetOrigin}${name}.${format}`
      list.push({ url, base64, contentType: `${kind}/${format}`, ...(kind === 'font' && { name }) })
      assetCharacters += base64.length
      return url
    }

    function queue(key, get, apply, warning) {
      let task = tasks.get(key)
      if (!task) {
        if (tasks.size >= maxAssets) { warnings.add('Some assets exceeded the capture limit.'); return }
        task = { get, apply: [], warning }; tasks.set(key, task)
      }
      task.apply.push(apply)
    }

    function normalizePaint(value) {
      if (!/^(?:oklch|oklab|lch|lab|color|color-mix|hwb)\(/iu.test(value)) return value
      if (!normalizedPaints.has(value)) {
        // Resolve CSS Color 4 through the browser's color management in sRGB.
        if (!paintContext) {
          const sample = document.createElement('canvas')
          sample.width = sample.height = 1
          paintContext = sample.getContext('2d', { willReadFrequently: true })
        }
        if (!paintContext) return value
        paintContext.clearRect(0, 0, 1, 1)
        paintContext.fillStyle = '#00000000'
        paintContext.fillStyle = value
        paintContext.fillRect(0, 0, 1, 1)
        const channels = [...paintContext.getImageData(0, 0, 1, 1).data]
        const hex = channels.slice(0, channels[3] === 255 ? 3 : 4).map(channel => channel.toString(16).padStart(2, '0')).join('')
        normalizedPaints.set(value, '#' + hex)
      }
      return normalizedPaints.get(value)
    }

    function styles(css, keys) {
      const style = {}
      for (const key of keys) {
        const value = css[key]
        if (typeof value === 'string' && value.length <= 1024 && !/(?:url|image-set|image|paint|element|cross-fade)\s*\(|(?:https?|file|data|blob):|\\/iu.test(value)) {
          style[key] = paintKeys.has(key) ? normalizePaint(value) : value
        }
      }
      return style
    }

    function noteFont(style) {
      for (const family of (style.fontFamily || '').split(',')) usedFamilies.add(family.trim().replace(/^["']|["']$/gu, '').toLowerCase())
    }

    function background(css, node, doc) {
      const value = css.backgroundImage
      if (!value || value === 'none' || node.style.backgroundImage) return
      const match = /^url\("([^"\\]+)"\)$/u.exec(value)
      const warning = 'Some CSS background images were unavailable or used unsupported layers.'
      if (!match) { warnings.add(warning); return }
      const src = match[1]
      queue(`image:${src}`, async () => pixelSources.get(src) || addAsset('image', await bitmapPixels(await localBytes(src, doc.baseURI, 'image')), 'png'), result => { node.style.backgroundImage = `url("${result}")` }, warning)
    }

    function media(element, node, tag) {
      node.rasterize = true
      try {
        if (images.length + fonts.length >= maxAssets || assetCharacters >= maxAssetCharacters) throw new Error('Asset limit reached')
        let width = element.width, height = element.height
        if (tag === 'img') { width = element.naturalWidth; height = element.naturalHeight }
        if (tag === 'video') {
          if (element.srcObject || element.mediaKeys) { warnings.add('Live streams and protected video were represented by their bounds.'); return }
          width = element.videoWidth; height = element.videoHeight
        }
        if (tag === 'img' && pixelSources.has(element.currentSrc)) { node.imageSrc = pixelSources.get(element.currentSrc); return }
        node.imageSrc = addAsset('image', pngPixels(element, width, height), 'png')
        if (tag === 'img' && element.currentSrc) pixelSources.set(element.currentSrc, node.imageSrc)
      } catch {
        const warning = 'Some image, canvas or video pixels were unavailable, origin-protected or too large.'
        if (tag === 'video' && element.poster && !element.srcObject && !element.mediaKeys) {
          const poster = element.poster, base = element.ownerDocument.baseURI
          queue(`image:${poster}`, async () => pixelSources.get(poster) || addAsset('image', await bitmapPixels(await localBytes(poster, base, 'image')), 'png'), url => {
            node.imageSrc = url
            warnings.add('A video without a readable frame was represented by its poster.')
          }, warning)
        } else warnings.add(warning)
      }
    }

    function foreground(owner, rects, ctx) {
      if (!owner || !rects.length || pointerTransparentBounds.length > 256) return false
      for (const bounds of rects) {
        const rect = frameRect(bounds, ctx.dx, ctx.dy)
        if (rect.w <= 0 || rect.h <= 0 || rect.x < ctx.clip.x || rect.y < ctx.clip.y ||
          rect.x + rect.w > ctx.clip.x + ctx.clip.w || rect.y + rect.h > ctx.clip.y + ctx.clip.h) return false
        // elementFromPoint skips pointer-events:none paint. Withhold evidence
        // where those bounds overlap the line, even if their paint is transparent.
        if (pointerTransparentBounds.some(box => visible(rect, box))) return false
        const steps = Math.max(1, Math.ceil(rect.w / 6))
        if (steps > hitBudget) { warnings.add('Some text exceeded the foreground hit-test budget.'); return false }
        hitBudget -= steps
        const y = bounds.top + bounds.height / 2
        for (let i = 0; i < steps; i++) {
          if (!hitOwner(owner, bounds.left + bounds.width * (i + 0.5) / steps, y)) return false
        }
      }
      return true
    }

    function recordTextSample(node, owner, bounds, css, ctx) {
      if (fullPage) return
      const invisible = color => color === 'transparent' || /^rgba\([^)]*,\s*0\)$/u.test(color) || /^#[0-9a-f]{6}00$/iu.test(normalizePaint(color))
      node.foreground = false
      if (!invisible(css.webkitTextFillColor || css.color)) textSamples.push({ node, owner, bounds, ctx })
    }

    function addText(textNode, parent, css, ctx) {
      if (!canAdd(ctx.depth) || !(textNode.nodeValue || '').trim()) return
      const range = textNode.ownerDocument.createRange()
      range.selectNodeContents(textNode)
      const fragments = Array.from(range.getClientRects())
      const rect = frameRect(fragments.length === 1 ? fragments[0] : range.getBoundingClientRect(), ctx.dx, ctx.dy)
      if (!visible(rect, ctx.clip)) return
      let text = textNode.nodeValue
      if (recognizedSecret.test(text)) { warnings.add('Text resembling a private key or access token was omitted.'); return }
      if (!/pre|break-spaces/u.test(css.whiteSpace)) text = text.replace(/[\t\n\r ]+/gu, ' ')
      text = boundedText(text)
      if (!text) return
      const style = styles(css, textKeys)
      noteFont(style)
      const node = { tag: '#text', rect, textRect: rect, style, isTextLeaf: true, text, children: [] }
      if (fragments.length === 1) node.textBox = 'range-single-line'
      parent.children.push(node)
      recordTextSample(node, textNode.parentElement || textNode.getRootNode().host, fragments, css, ctx)
      nodes++
    }

    function form(element, node, css) {
      if (element.localName === 'input') node.inputType = element.type
      if (sensitiveControl(element, css)) { warnings.add('Sensitive form fields were omitted.'); return }
      let value
      let contentSource
      if (element.localName === 'select') value = Array.from(element.selectedOptions, option => option.label).join(', ')
      else if (['checkbox', 'radio'].includes(element.type)) {
        if (element.checked || element.indeterminate) value = element.indeterminate ? '−' : element.type === 'radio' ? '●' : '✓'
        node.style.textAlign = 'center'
      } else {
        value = element.value
        if (element.localName === 'textarea' || textInputTypes.has(element.type)) contentSource = value ? 'value' : 'placeholder'
        if (!value) value = element.placeholder
      }
      if (value && recognizedSecret.test(value)) { warnings.add('Sensitive form fields were omitted.'); return }
      if (value) {
        node.text = boundedText(value)
        node.isTextLeaf = true
        noteFont(node.style)
        if (node.text && contentSource && node.control) node.control.contentSource = contentSource
      }
    }

    function control(element, node, css) {
      const tag = element.localName
      if (tag === 'input' && !supportedInputTypes.has(element.type)) return
      const safeText = value => typeof value === 'string' && !recognizedSecret.test(value) ? boundedText(value.trim().slice(0, 256)) : ''
      const result = { element: tag }
      if (tag === 'button' || tag === 'input') result.type = element.type
      if (element.matches(':disabled')) result.disabled = true
      if (['checkbox', 'radio'].includes(element.type)) result.checked = element.checked
      if (!sensitiveControl(element, css)) {
        const inScope = label => {
          for (let candidate = label; candidate; candidate = candidate.getRootNode().host) {
            if (!target || target.contains(candidate)) return true
          }
          return false
        }
        const labelledBy = (element.getAttribute('aria-labelledby') || '').trim().split(/\s+/u).slice(0, 8)
          .map(id => element.getRootNode().getElementById?.(id))
        const associated = Array.from(element.labels || []).slice(0, 8)
        const name = nodes => nodes.filter(inScope).map(label => label.innerText || '').join(' ')
        // An implicit name follows its editable child text in exported HTML.
        const label = safeText(name(labelledBy) || element.getAttribute('aria-label') || name(associated))
        if (label) result.label = label
        const placeholder = safeText(element.placeholder)
        if (placeholder) result.placeholder = placeholder
        if (tag === 'select') {
          // The host supplies action values when mounting the recovered interface.
          // The current selected caption is already retained as editable text.
          const options = Array.from(element.selectedOptions).slice(0, 25).flatMap((option, index) => {
            const label = safeText(option.label)
            return label ? [{ value: String(index), label, selected: true, ...(option.matches(':disabled') && { disabled: true }) }] : []
          })
          if (options.length) result.options = options
          if (element.options.length > options.length) warnings.add('Select menus keep their visible selection. The host can supply the full list of choices.')
        }
      }
      node.control = result
    }

    function walk(element, parent, ctx) {
      if (!canAdd(ctx.depth)) return
      visits++
      const tag = element.localName
      if (skipped.has(tag) || (tag === 'input' && element.type === 'hidden') || ctx.top.has(element) && ctx.topElement !== element) return
      const css = element.ownerDocument.defaultView.getComputedStyle(element)
      if (css.display === 'none' || css.visibility !== 'visible' || css.opacity === '0' || css.contentVisibility === 'hidden' || element.hidden) return
      const editable = element.isContentEditable || element.getAttribute('role') === 'textbox'
      const nativeControl = ['input', 'textarea', 'select'].includes(tag)
      const maskedContent = !nativeControl && (editable || css.webkitTextSecurity && css.webkitTextSecurity !== 'none') && sensitiveControl(element, css)
      const rect = frameRect(element.getBoundingClientRect(), ctx.dx, ctx.dy)
      const inView = visible(rect, ctx.clip)
      let clip = ctx.clip, container = parent
      if (css.display !== 'contents') {
        const clipped = intersection(ctx.clip, rect)
        if (css.overflowX !== 'visible') clip = { ...clip, x: clipped.x, w: clipped.w }
        if (css.overflowY !== 'visible') clip = { ...clip, y: clipped.y, h: clipped.h }
      }
      if (inView) {
        if (css.pointerEvents === 'none' && pointerTransparentBounds.length <= 256) pointerTransparentBounds.push(intersection(rect, ctx.clip))
        const style = styles(css, styleKeys)
        // The body is represented inside the clipped viewport for accurate offsets.
        const node = { tag: tag === 'body' ? 'div' : tag, rect, style, children: [] }
        parent.children.push(node); nodes++
        container = node
        if (maskedContent) { warnings.add('Sensitive form fields were omitted.'); return }
        background(css, node, element.ownerDocument)
        if (css.maskImage && css.maskImage !== 'none') warnings.add('CSS image masks may be missing from their layers.')
        if (!['svg', 'img', 'input', 'canvas', 'video'].includes(tag)) {
          for (const pseudo of ['::before', '::after']) {
            const content = element.ownerDocument.defaultView.getComputedStyle(element, pseudo).content
            if (content !== 'none' && content !== 'normal') { warnings.add('Generated CSS pseudo-elements were omitted.'); break }
          }
        }
        if (element.scrollTop || element.scrollLeft) node.scroll = { x: round(element.scrollLeft), y: round(element.scrollTop) }
        if (nativeControl || tag === 'button' || (tag === 'a' && element.hasAttribute('href'))) control(element, node, css)
        if (nativeControl) {
          form(element, node, css)
          // A range value is available as data, but the browser paints a thumb instead of digits.
          if (node.inputType === 'password' || node.inputType !== 'range' && node.text && element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight) {
            recordTextSample(node, element, [element.getBoundingClientRect()], css, ctx)
          }
          return
        }
        if (tag === 'progress') {
          node.progress = { value: element.position < 0 ? null : element.value, max: element.max }
          if (css.accentColor !== 'auto') node.style.accentColor = css.accentColor
          node.style.direction = css.direction
          node.style.writingMode = css.writingMode
          return
        }
        if (['img', 'canvas', 'video'].includes(tag)) { media(element, node, tag); return }
        if (tag === 'svg') {
          node.rasterize = true
          const markup = simpleSvg(element, rect, warnings, normalizePaint)
          if (markup) node.svgSource = markup
          return
        }
        if (['object', 'embed'].includes(tag)) {
          node.rasterize = true
          warnings.add('Embedded objects without readable pixels were represented by their bounds.')
          return
        }
        if (tag === 'iframe') {
          if (target) { node.rasterize = true; warnings.add('Embedded frames were represented by their bounds in the selected capture.'); return }
          try {
            const doc = element.contentDocument
            if (!doc?.body) throw new Error('Frame unavailable')
            documents.add(doc)
            const dx = rect.x + element.clientLeft, dy = rect.y + element.clientTop
            const bounds = intersection(ctx.clip, { x: dx, y: dy, w: element.clientWidth, h: element.clientHeight })
            walkDocument(doc, node, { dx, dy, clip: bounds, depth: ctx.depth + 1 })
          } catch { node.rasterize = true; warnings.add('A frame with an inaccessible document was represented by its bounds.') }
          return
        }
      }
      if (maskedContent || clip.w <= 0 || clip.h <= 0 || ['svg', 'object', 'embed', 'iframe', 'input', 'textarea', 'select', 'canvas', 'video', 'img'].includes(tag)) return
      const childCtx = { ...ctx, clip, depth: ctx.depth + 1, topElement: null }
      let children = element.shadowRoot?.childNodes || element.childNodes
      if (tag === 'slot') { const assigned = element.assignedNodes({ flatten: true }); if (assigned.length) children = assigned }
      for (const child of children) {
        if (!canAdd(childCtx.depth)) break
        if (tag === 'details' && !element.open && child !== element.querySelector('summary')) continue
        if (child.nodeType === 1) walk(child, container, childCtx)
        else if (child.nodeType === 3) addText(child, container, css, childCtx)
      }
    }

    function walkDocument(doc, parent, ctx) {
      const top = new Set(doc.querySelectorAll(':modal, :popover-open'))
      walk(doc.body, parent, { ...ctx, top, topElement: null })
      for (const element of top) {
        if (!canAdd(ctx.depth)) break
        const backdrop = doc.defaultView.getComputedStyle(element, '::backdrop')
        if (backdrop.display !== 'none' && backdrop.backgroundColor !== 'rgba(0, 0, 0, 0)') {
          parent.children.push({ tag: 'div', rect: ctx.clip, style: { backgroundColor: backdrop.backgroundColor, position: 'absolute', zIndex: '2147483646' }, children: [] }); nodes++
        }
        const before = parent.children.length
        walk(element, parent, { ...ctx, top, topElement: element })
        for (const node of parent.children.slice(before)) { node.style.position = 'absolute'; node.style.zIndex = '2147483647' }
      }
    }

    function queueFonts(doc) {
      const loaded = new Set(Array.from(doc.fonts).filter(face => face.status === 'loaded').map(face => face.family.replace(/^["']|["']$/gu, '').toLowerCase()))
      for (const family of loaded) if (usedFamilies.has(family)) loadedFamilies.add(family)
      const seen = new Set()
      let inspected = 0
      function inspectRules(sheet, base) {
        if (seen.has(sheet)) return
        seen.add(sheet)
        try {
          for (const rule of sheet.cssRules) {
            if (++inspected > 20000) { warnings.add('The stylesheet limit was reached. Some fonts were omitted.'); break }
            if (rule.styleSheet) inspectRules(rule.styleSheet, rule.styleSheet.href || base)
            else if (rule.cssRules) inspectRules(rule, base)
            if (rule.type !== CSSRule.FONT_FACE_RULE) continue
            const family = rule.style.fontFamily.replace(/^["']|["']$/gu, '')
            if (family.length > 128 || !usedFamilies.has(family.toLowerCase()) || !loaded.has(family.toLowerCase())) continue
            const sources = [...rule.style.src.matchAll(/url\(["']?([^"')]+)["']?\)/giu)].slice(0, 4).map(match => new URL(match[1], base).href)
            if (!sources.length) continue
            const weight = rule.style.fontWeight, style = rule.style.fontStyle
            queue(`font:${sources.join(' ')}`, async () => {
              for (const source of sources) {
                try {
                  const bytes = new Uint8Array(await (await localBytes(source, base, 'font')).arrayBuffer())
                  const magic = String.fromCharCode(...bytes.subarray(0, 4))
                  const format = ({ wOF2: 'woff2', wOFF: 'woff', OTTO: 'otf', true: 'ttf', '\x00\x01\x00\x00': 'ttf' })[magic]
                  if (!format || bytes.length < 12) continue
                  let binary = ''
                  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
                  return addAsset('font', btoa(binary), format)
                } catch { /* Try the next declared source. */ }
              }
              throw new Error('Font unavailable')
            }, url => fontFaces.push({ family, src: `url("${url}")`, weight, style }), 'Some web fonts were unavailable from this document or its cache.')
          }
        } catch { warnings.add('Some stylesheet rules could not be read. Their web fonts may be omitted.') }
      }
      for (const sheet of [...doc.styleSheets, ...(doc.adoptedStyleSheets || [])]) inspectRules(sheet, sheet.href || doc.baseURI)
    }

    const context = { dx: 0, dy: 0, clip: captureBounds, depth: 1 }
    if (target) walk(target, root, { ...context, top: new Set(), topElement: null })
    else walkDocument(document, root, context)
    if (pointerTransparentBounds.length > 256) warnings.add('Too many pointer-transparent elements prevented foreground text checks.')
    for (const sample of textSamples) sample.node.foreground = foreground(sample.owner, sample.bounds, sample.ctx)
    for (const doc of documents) queueFonts(doc)
    if (target) {
      const origin = { x: root.rect.x, y: root.rect.y }
      const rebase = node => {
        const move = rect => ({ ...rect, x: round(rect.x - origin.x), y: round(rect.y - origin.y) })
        node.rect = move(node.rect)
        if (node.textRect) node.textRect = move(node.textRect)
        for (const child of node.children) rebase(child)
      }
      rebase(root)
    }
    const snapshot = { url, captureEngine: 'portable-dom',
      ...(fullPage ? { scope: 'full_page', documentHeight: captureBounds.h } : { scope: 'viewport', textVisibility: 'hit-test-v1' }),
      viewport: { w: captureBounds.w, h: fullPage ? viewport.h : captureBounds.h }, scroll, dpr: devicePixelRatio || 1,
      root, pageBackground: target ? 'transparent' : pageBackground, fontFaces, truncated }
    return (async () => {
      // Geometry, form values and playing media were all sampled synchronously above.
      const pending = [...tasks.values()]
      for (let i = 0; i < pending.length; i += 6) {
        signal?.throwIfAborted()
        await Promise.all(pending.slice(i, i + 6).map(async task => {
          try { const result = await task.get(); for (const apply of task.apply) apply(result) }
          catch { warnings.add(task.warning) }
        }))
      }
      signal?.throwIfAborted()
      const embedded = new Set(fontFaces.map(face => face.family.toLowerCase()))
      for (const family of loadedFamilies) if (!embedded.has(family)) warnings.add('Some web fonts were unavailable from this document or its cache.')
      const envelope = { format: 'penx-page-capture', version: 1, url, title, payload: { version: 1, snapshot, images, fonts }, warnings: [...warnings] }
      if (new Blob([JSON.stringify(envelope)]).size > 64 * 1024 * 1024) throw new Error('The current viewport exceeds the capture file size limit.')
      return envelope
    })()
  }

  async function download() {
    const envelope = await capture()
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([JSON.stringify(envelope)], { type: 'application/json' }))
    link.download = `page-${new Date().toISOString().replace(/[:.]/gu, '-')}.penx-capture.json`
    try { link.click() }
    finally { setTimeout(() => URL.revokeObjectURL(link.href), 30000) }
    return link.download
  }

  globalThis.penxPageCapture = Object.freeze({ capture, captureSelection, download })
})()
